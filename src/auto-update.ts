/**
 * auto-update.ts — 第三方插件**自动更新**的纯逻辑层（无 IO、无 Date.now、无网络；版本与结果全部注入）。
 *
 * 为什么单独一层（技能 `plugin-quality`：判据错了不报错）：
 * 本模块每个判断**错了都不抛异常**——spec 改写错了会把 pin 写坏；风险分档错了会把 major 当 patch 自动升；
 * 策略判定错了会在不该动手时动手。三者都只在真相被核对时暴露，故判据全部抽成可离线单测的纯函数。
 *
 * 两条硬判据（都是事故驱动）：
 * 1. **不可安全改写的依赖形态一律不自动改**——`github:owner/repo#<40位sha>` 与 tarball 的 `#<sha>` 是
 *    **内容 pin**，上游版本号与它没有可靠映射（2026-11 实测本机 `dsh-x-opencode-session` 就是 sha pin）。
 *    猜一个 tag 写进去 = 静默改变安装来源，比不动手坏得多。
 * 2. **preflight 不是可选项**——升级后组合变了，现有实例健康 ≠ 新组合可加载（§5.23）。
 */

import { compareVersions } from './update-check.ts'
import type { UpdateVerdict } from './update-check.ts'

/** 风险档：按 semver 三段差异分（闭集，互不掩盖）。 */
export type UpgradeRisk = 'patch' | 'minor' | 'major' | 'prerelease' | 'unknown' | 'none'

/**
 * 依赖声明形态（决定「能不能机械改写」）。
 * 只有 `exact` / `range` / `git-tag` 三种是**可逆、可复核**的改写；其余一律交人。
 */
export type SpecForm =
  | 'exact'        // 1.2.3 / =1.2.3
  | 'range'        // ^1.2.3 / ~1.2.3 / >=1.2.3
  | 'git-tag'      // github:o/r#v1.2.3 / git+https://…#1.2.3
  | 'git-commit'   // #<sha> —— 内容 pin，版本与它无映射
  | 'git-branch'   // #main / 无 ref —— 浮动，改写会把「跟分支」变成「钉死」
  | 'tarball'      // https://…/x.tgz(#sha)
  | 'link'         // link:…（本地目录）
  | 'file'         // file:…
  | 'floating'     // latest / * / x
  | 'unsupported'  // 解析不出

/** 一次声明改写的结果。`next === null` 表示**不可机械改写**，`note` 说明理由。 */
export interface SpecRewrite {
  next: string | null
  form: SpecForm
  note?: string
}

/** 升级分类（闭集：六档互不掩盖，不得把「查不到」折进「没更新」）。 */
export type UpgradeClass =
  | 'auto-safe'       // 可改写 + patch 级 + 非预发布跨越 ⇒ 策略允许时可自动执行
  | 'needs-review'    // 可改写，但 minor / major / 预发布差异 ⇒ 需人工确认
  | 'manual-only'     // 依赖形态不可安全改写（sha pin / tarball / link / floating）
  | 'no-upstream'
  | 'not-comparable'
  | 'fetch-failed'
  | 'up-to-date'

/** 一条升级计划（只算不动）。 */
export interface UpgradePlan {
  name: string
  /** 该插件挂在哪些 profile。 */
  profiles: string[]
  /** 本地已装版本。 */
  local: string
  /** 上游最新版本（不可比/失败时仍保留原值，便于复核）。 */
  latest: string | null
  /** 当前依赖声明（**已脱敏**，可安全进上下文）。 */
  spec: string
  /** 目标依赖声明（已脱敏；null = 不可机械改写）。 */
  nextSpec: string | null
  /** 依赖形态。 */
  form: SpecForm
  risk: UpgradeRisk
  klass: UpgradeClass
  /** 可读理由（判据一句话）。 */
  reason: string
}

/** 自动执行策略（配置面）。默认最保守：只自动升 patch 级。 */
export interface AutoPolicy {
  /** 总开关（false ⇒ 定时巡检只报告，不动手）。 */
  enabled: boolean
  /** 允许自动升 minor（默认 false）。 */
  allowMinor: boolean
  /** 允许自动升 major（默认 false；与 allowMinor 同时为 true 才会放行）。 */
  allowMajor: boolean
  /** 非空白时只处理名单内插件。 */
  allowlist: string[]
  /** 永不自动处理（优先级最高）。 */
  denylist: string[]
}

/** 一次自动执行的决定。 */
export interface AutoDecision {
  run: boolean
  reason: string
}

/** 持久化的一次升级结果（审计用）。 */
export type UpgradeResult =
  | 'ok'               // 装到目标版本且预检通过
  | 'install-failed'   // pnpm install 非零退出（已回滚）
  | 'mismatch'         // 装上的版本 != 目标版本（已回滚）
  | 'preflight-failed' // 组合预检 FAIL（已回滚）
  | 'aborted'          // 前置条件不满足，未改动
  | 'rolled-back'      // 失败且回滚成功（result 细化用）
  | 'rollback-failed'  // 失败且回滚也失败 ⇒ 磁盘可能半装，**必须人工**

/** 历史上的一条升级记录。 */
export interface UpgradeRecord {
  at: string
  name: string
  profile: string
  from: string
  to: string
  result: UpgradeResult
  detail: string
  rolledBack: boolean
  ms: number
}

/** 剥掉版本串的前缀与元数据，只留 semver 三段 + prerelease（与 update-check 同口径）。 */
function versionBits(version: string): { core: [number, number, number]; pre: string | null } | null {
  const s = version.trim().replace(/^v/i, '')
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(s)
  if (m === null) return null
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null }
}

/** 取 semver 三段（无则 null）。 */
function coreOf(version: string): [number, number, number] | null {
  return versionBits(version)?.core ?? null
}

/**
 * 日期/时间戳形态（major ≥ 1000）——三段数字但它不是 semver。
 *
 * 为什么必须单独判：`2026.11.24` 与 `1.2.3` 在 `\d+.\d+.\d+` 眼里同形，但它的「major」是年份，
 * 升上去是另一个日期的发布，不是版本语义的 major。放开它会得到「本地 1.2.3 → 上游 2026.11.24 是 major 升级」
 * 这种荒谬读数，且改写出来的 pin 无法复核。
 */
function looksDateVersion(core: [number, number, number]): boolean {
  return core[0] >= 1000
}

/** 若串以 `v` 开头则返回 `v`，否则空串——写回时保持上游 tag 的书写习惯。 */
function vPrefix(version: string): string {
  return /^v/i.test(version.trim()) ? 'v' : ''
}

/** 去掉开头的 `v`。 */
function stripV(version: string): string {
  return version.trim().replace(/^v/i, '')
}

/**
 * 计算升级风险档。
 *
 * `none` 表示**无需升级**（cur >= next 或不可比）；`prerelease` 表示两侧核心相同但预发布标识不同
 * （这类差异 `compareVersions` 已判不可比，正常不会进到这里，保留该档是为了让调用方不必猜）。
 *
 * @param current - 本地版本（任意书写形态，可带 v）。
 * @param latest - 上游版本。
 * @returns 风险档；任一侧解析不出三段时返回 `unknown`。
 */
export function riskOf(current: string, latest: string): UpgradeRisk {
  const a = versionBits(current)
  const b = versionBits(latest)
  if (a === null || b === null) return 'unknown'
  if (looksDateVersion(a.core) || looksDateVersion(b.core)) return 'unknown'
  const [am, ai, ap] = a.core
  const [bm, bi, bp] = b.core
  if (am !== bm) return 'major'
  if (ai !== bi) return 'minor'
  if (ap !== bp) return 'patch'
  if (a.pre !== b.pre) return 'prerelease'
  return 'none'
}

/**
 * 把一个依赖声明改写成指向 `latest` 的新声明。
 *
 * 语义（取严）：**只有能原样保留语义的形态才改**。
 * - 精确 `1.2.3` → `1.2.3`（仍是精确 pin，不悄悄放宽）
 * - range `^1.2.3` → `^1.2.4`（仍是同一运算符，不悄悄收紧）
 * - git tag `github:o/r#v1.2.3` → `github:o/r#v1.2.4`（保留 `v` 习惯）
 * - **sha pin / tarball / link / file / 浮动 / 无 ref 的 git** ⇒ null（理由写进 note）
 *
 * @param spec - package.json 里的依赖声明原文（可含 URL userinfo；本函数不回显敏感段，调用方落盘前再脱敏）。
 * @param latest - 目标版本（必须可解析三段）。
 * @returns 改写结果；`next` 为 null 时 `note` 说明为何不改。
 */
export function rewriteSpec(spec: string, latest: string): SpecRewrite {
  const raw = spec.trim()
  if (raw === '') return { next: null, form: 'unsupported', note: '依赖声明为空' }
  const targetCore = coreOf(latest)
  if (targetCore === null) return { next: null, form: 'unsupported', note: `目标版本不可解析为 major.minor.patch：${latest}` }
  if (looksDateVersion(targetCore)) {
    return { next: null, form: 'unsupported', note: `目标版本是日期/时间戳形态（${latest}），不是 semver，升级语义不可信` }
  }
  const target = stripV(latest)
  const tag = vPrefix(latest) + target

  if (/^link:/i.test(raw)) return { next: null, form: 'link', note: '本地目录 link：升级要在源目录做，改依赖声明没有意义' }
  if (/^file:/i.test(raw)) return { next: null, form: 'file', note: 'file: 本地包：需先拿到新包文件' }

  const isGit = /^(github:|git\+|git:|git@)/i.test(raw) || /\.git(?:#|$)/i.test(raw)
  if (isGit) {
    const hash = raw.indexOf('#')
    if (hash < 0) return { next: null, form: 'git-branch', note: '未钉 ref（跟默认分支）：改写会把「跟分支」变成「钉死」' }
    const ref = raw.slice(hash + 1).trim()
    if (ref === '') return { next: null, form: 'git-branch', note: 'ref 为空' }
    if (/^[0-9a-f]{7,40}$/i.test(ref)) {
      return { next: null, form: 'git-commit', note: `commit pin（${ref.slice(0, 12)}…）：上游版本号与 commit 无可靠映射，需人工定新 pin` }
    }
    if (coreOf(ref) === null) {
      // 语义化 tag（v2 / release-3）无法机械 +1，交人
      return { next: null, form: 'git-tag', note: `非三段语义版本 tag（${ref}）：无法机械推算新 tag` }
    }
    // tag 的 `v` 前缀优先沿用原 pin 的书写，其次跟随上游 latest——两者都没有才是裸数字。
    return { next: raw.slice(0, hash + 1) + (vPrefix(ref) || vPrefix(latest)) + target, form: 'git-tag' }
  }

  if (/^https?:\/\//i.test(raw)) {
    return { next: null, form: 'tarball', note: 'tarball 地址内含版本路径与内容哈希，无法机械改写' }
  }

  if (/^(latest|\*|x)$/i.test(raw)) {
    return { next: null, form: 'floating', note: '浮动声明（latest/*）：写入确定版本会改变语义' }
  }

  const m = /^(\s*)([~^=><]{0,3}\s*)(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s*)$/.exec(raw)
  if (m === null) {
    // 更宽的范围（`1.x`、`>=1 <2`、`workspace:*`）一律不猜
    return { next: null, form: 'unsupported', note: `无法安全改写的声明形态：${raw.length > 40 ? raw.slice(0, 40) + '…' : raw}` }
  }
  const op = (m[2] ?? '').trim()
  const form: SpecForm = op === '' || op === '=' ? 'exact' : 'range'
  return { next: `${op}${tag}`, form }
}

/**
 * 由一条更新检查读数生成升级计划（只算不改）。
 *
 * 判据顺序即语义：**先判是否真该升级，再判能不能改写，最后判风险**——
 * 顺序反了会把「本地 pin 形态」误标成「有更新」。
 *
 * @param input - 更新检查的一行（版本、判定、脱敏 spec）+ profile 列表。
 * @returns 升级计划（含分类与可读理由）。
 */
export function planUpgrade(input: {
  name: string
  profiles: readonly string[]
  local: string
  latest: string | null
  verdict: UpdateVerdict
  spec: string
  note?: string
}): UpgradePlan {
  const base = {
    name: input.name,
    profiles: [...input.profiles],
    local: input.local,
    latest: input.latest,
    spec: input.spec,
  }
  if (input.verdict === 'up-to-date') {
    return { ...base, nextSpec: null, form: 'unsupported', risk: 'none', klass: 'up-to-date', reason: '已是最新' }
  }
  if (input.verdict === 'fetch-failed') {
    return { ...base, nextSpec: null, form: 'unsupported', risk: 'unknown', klass: 'fetch-failed', reason: input.note ?? '上游查询失败（不是「没更新」）' }
  }
  if (input.verdict === 'not-comparable') {
    return { ...base, nextSpec: null, form: 'unsupported', risk: 'unknown', klass: 'not-comparable', reason: input.note ?? '版本不可比' }
  }
  if (input.verdict === 'no-upstream') {
    return { ...base, nextSpec: null, form: 'unsupported', risk: 'unknown', klass: 'no-upstream', reason: input.note ?? '无上游源' }
  }
  if (input.verdict !== 'update-available' || input.latest === null) {
    return { ...base, nextSpec: null, form: 'unsupported', risk: 'unknown', klass: 'not-comparable', reason: input.note ?? '未达可升级条件' }
  }

  const rewrite = rewriteSpec(input.spec, input.latest)
  const risk = riskOf(input.local, input.latest)
  if (rewrite.next === null) {
    return { ...base, nextSpec: null, form: rewrite.form, risk, klass: 'manual-only', reason: rewrite.note ?? '依赖形态不可安全改写' }
  }
  // 预发布跨越（正式版 → 预发布，或反之）默认交人：compareVersions 已判不可比的情况到不了这里，
  // 但「patch 级且 target 带 prerelease 后缀」仍可能进来（如 1.2.3 → 1.2.4-rc.1）。
  if (risk === 'patch' && !/-/.test(stripV(input.latest))) {
    return { ...base, nextSpec: rewrite.next, form: rewrite.form, risk, klass: 'auto-safe', reason: `patch 级 ${input.local} → ${input.latest}，声明可安全改写` }
  }
  return {
    ...base, nextSpec: rewrite.next, form: rewrite.form, risk, klass: 'needs-review',
    reason: risk === 'patch' ? 'patch 级但目标为预发布版本，交人判断' : `${risk} 级升级需人工确认`,
  }
}

/**
 * 按策略判定一次自动执行是否允许。
 *
 * 顺序即语义：**denylist 永远优先**（哪怕在 allowlist 里）；名单为空 = 不限；
 * 只有 `auto-safe` 或（被显式放开的）minor/major 才执行。
 *
 * @param plan - 升级计划。
 * @param policy - 自动执行策略。
 * @returns 决定与理由。
 */
export function decideAuto(plan: UpgradePlan, policy: AutoPolicy): AutoDecision {
  const name = plan.name
  if (policy.denylist.includes(name)) return { run: false, reason: '在 denylist（永不自动）' }
  if (policy.allowlist.length > 0 && !policy.allowlist.includes(name)) {
    return { run: false, reason: `不在 allowlist（当前白名单 ${policy.allowlist.length} 个）` }
  }
  if (!policy.enabled) return { run: false, reason: '自动执行总开关关闭（只报告）' }
  if (plan.klass === 'auto-safe') return { run: true, reason: 'patch 级且声明可安全改写' }
  if (plan.klass === 'needs-review') {
    if (plan.risk === 'minor' && policy.allowMinor) return { run: true, reason: 'minor 级且 allowMinor 已开启' }
    if (plan.risk === 'major' && policy.allowMajor) return { run: true, reason: 'major 级且 allowMajor 已开启' }
    return { run: false, reason: `${plan.risk} 级自动升级未开启（默认只自动升 patch）` }
  }
  return { run: false, reason: `分类 ${plan.klass} 不参与自动执行` }
}

/** 追加一条历史（保留最近 max 条，旧的丢弃——磁盘不是审计终点，事件日志才是）。 */
export function pushRecord(
  list: readonly UpgradeRecord[],
  record: UpgradeRecord,
  max = 200,
): UpgradeRecord[] {
  const next = [...list, record]
  return next.length > max ? next.slice(next.length - max) : next
}

/** 计划的一行可读读数（工具渲染与测试共用，防两处文案漂移）。 */
export function planLine(plan: UpgradePlan, decision?: AutoDecision): string {
  const mark: Record<UpgradeClass, string> = {
    'auto-safe': '✓ 可自动',
    'needs-review': '! 需确认',
    'manual-only': '✗ 手工',
    'no-upstream': '· 无上游',
    'not-comparable': '? 不可比',
    'fetch-failed': '! 查询失败',
    'up-to-date': '= 已最新',
  }
  const spec = plan.nextSpec === null ? '—' : plan.nextSpec
  const tail = decision === undefined ? '' : `　自动=${decision.run ? '是' : '否'}（${decision.reason}）`
  return `${mark[plan.klass]}  ${plan.name}  ${plan.local || '?'} → ${plan.latest ?? '?'}  [${plan.risk}]  ${plan.spec} ⇒ ${spec}　${plan.reason}${tail}`
}

/**
 * 汇总计数（六档 + 风险分布）。
 *
 * @param plans - 计划列表。
 * @returns 分类计数（全部档位显式归零）+ 可执行条数。
 */
export function summarizePlans(plans: readonly UpgradePlan[], policy?: AutoPolicy): {
  counts: Record<UpgradeClass, number>
  autoRunnable: number
} {
  const counts: Record<UpgradeClass, number> = {
    'auto-safe': 0, 'needs-review': 0, 'manual-only': 0,
    'no-upstream': 0, 'not-comparable': 0, 'fetch-failed': 0, 'up-to-date': 0,
  }
  let autoRunnable = 0
  for (const p of plans) {
    counts[p.klass] += 1
    if (policy !== undefined && decideAuto(p, policy).run) autoRunnable += 1
  }
  return { counts, autoRunnable }
}
