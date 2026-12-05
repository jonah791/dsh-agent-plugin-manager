/**
 * update-orchestrator.ts — 把「检查报告」编排成「可执行的升级批次」。
 *
 * 为什么单独一层：这一层是**决策与执行的分界**——
 * - 纯函数 `plansFromReport` / `resolveTargets` 决定「谁该升、升到哪」，可离线单测；
 * - `applyUpdates` 只负责把已决定的目标交给执行层，**不做策略判断**（策略在 auto-update.ts）。
 *
 * 一条硬判据：**计划里展示的 spec 是脱敏的，写回必须用 profile 现读的真实 spec**。
 * 两者不可混用——用脱敏串写回会把 URL userinfo/token 抹掉，等于悄悄改了安装来源。
 */
import { decideAuto, planUpgrade, rewriteSpec, type AutoPolicy, type UpgradePlan } from './auto-update.ts'
import type { UpdateReport } from './update-io.ts'
import {
  applyBatch, readDependencySpec, type ApplyIO, type BatchResult,
} from './update-apply.ts'

/**
 * 从一次更新检查的报告生成升级计划（纯函数）。
 *
 * @param report - `runUpdateCheck` 的产出（row.spec 已脱敏）。
 * @returns 每个已装第三方插件一条计划（含不可升级形态，**不丢行**）。
 */
export function plansFromReport(report: UpdateReport): UpgradePlan[] {
  return report.rows.map((row) => planUpgrade({
    name: row.name,
    profiles: row.profiles,
    local: row.local,
    latest: row.latest,
    verdict: row.verdict,
    spec: row.spec,
    note: row.note,
  }))
}

/** 一个「这个 profile 上真的可以动手」的目标（真实 spec 已校验）。 */
export interface ResolvedTarget {
  plan: UpgradePlan
  /** 写回用的真实声明（未脱敏）。 */
  toSpec: string
  /** 升级前真实声明（审计用）。 */
  fromSpec: string
}

/** 一次目标解析的结果：可执行目标 + 被跳过的原因（**跳过必须显形**）。 */
export interface ResolveResult {
  targets: ResolvedTarget[]
  skipped: Array<{ name: string; reason: string }>
}

/**
 * 把计划解析成「这个 profile 上可执行的升级」。
 *
 * 判据顺序：① 该 profile 的 package.json 真有这个依赖（否则它没装在这里）；
 * ② 用**真实 spec** 重算改写（脱敏串不可写回）；③ 改写不出 ⇒ 跳过并给理由。
 *
 * @param input.plans - 计划列表。
 * @param input.profileDir - 目标 profile 目录。
 * @returns 可执行目标 + 跳过清单。
 */
export function resolveTargets(input: {
  plans: readonly UpgradePlan[]
  profileDir: string
}): ResolveResult {
  const targets: ResolvedTarget[] = []
  const skipped: Array<{ name: string; reason: string }> = []
  for (const plan of input.plans) {
    if (plan.klass !== 'auto-safe' && plan.klass !== 'needs-review') {
      skipped.push({ name: plan.name, reason: `分类 ${plan.klass}：${plan.reason}` })
      continue
    }
    const realSpec = readDependencySpec(input.profileDir, plan.name)
    if (realSpec === null) {
      skipped.push({ name: plan.name, reason: '该 profile 的依赖里没有它（可能只装在别的 profile）' })
      continue
    }
    if (plan.latest === null) {
      skipped.push({ name: plan.name, reason: '上游版本未知' })
      continue
    }
    const rewrite = rewriteSpec(realSpec, plan.latest)
    if (rewrite.next === null) {
      skipped.push({ name: plan.name, reason: rewrite.note ?? '真实声明不可安全改写' })
      continue
    }
    if (rewrite.next === realSpec) {
      skipped.push({ name: plan.name, reason: '真实声明已是目标值' })
      continue
    }
    targets.push({ plan, toSpec: rewrite.next, fromSpec: realSpec })
  }
  return { targets, skipped }
}

/**
 * 串行执行一批已解析的升级。
 *
 * 每次升级独立快照、独立回滚；一条失败不阻塞下一条（见 `applyBatch`）。
 *
 * @param input.targets - `resolveTargets` 的产物。
 * @param input.io - 执行层 IO（install / preflight / now）。
 * @returns 批次汇总。
 */
export async function applyUpdates(input: {
  profileDir: string
  profile: string
  targets: readonly ResolvedTarget[]
  io: ApplyIO
  installTimeoutMs: number
}): Promise<BatchResult> {
  return applyBatch(input.targets.map((t) => ({
    profileDir: input.profileDir,
    profile: input.profile,
    name: t.plan.name,
    toSpec: t.toSpec,
    toVersion: t.plan.latest as string,
    fromVersion: t.plan.local,
    io: input.io,
    installTimeoutMs: input.installTimeoutMs,
  })))
}

/**
 * 按策略挑出「自动执行」的目标（纯函数，便于对策略做离线验收）。
 *
 * @param plans - 计划列表。
 * @param policy - 自动策略（判据本体在 `decideAuto`，本函数不另写一份）。
 * @returns 策略放行的计划（顺序保持）。
 */
export function autoTargets(plans: readonly UpgradePlan[], policy: AutoPolicy): UpgradePlan[] {
  return plans.filter((p) => decideAuto(p, policy).run)
}
