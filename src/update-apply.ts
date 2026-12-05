/**
 * update-apply.ts — 第三方插件**升级执行层**（IO 全部显式注入，判据在 auto-update.ts）。
 *
 * 一次升级的完整链路（§5.23）：
 *   备份 → 改 profile 依赖声明 → pnpm install → **校验装上的版本** → 组合预检 → 成功 / 失败自动回滚。
 *
 * 三条例外一律**响亮**，不许静默（§5.10）：
 * - install 非零退出 ⇒ 回滚并报 `install-failed`（带 pnpm 输出尾部）；
 * - 装上的版本 ≠ 目标版本 ⇒ 回滚并报 `mismatch`（pnpm 的 minimumReleaseAge 会让它「成功但装旧版」）；
 * - 回滚本身失败 ⇒ 报 `rollback-failed`，并给出人工恢复命令——此时磁盘可能半装。
 *
 * 判据：**「install 成功」不是成功**。只有「装上目标版本 + 新组合预检通过」才算一次升级成立。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pushRecord, type UpgradeRecord, type UpgradeResult } from './auto-update.ts'

/** 执行层依赖的外部能力（测试可全部替换，不碰真实网络/进程）。 */
export interface ApplyIO {
  /** pnpm install（cwd = profileDir）。 */
  install: (profileDir: string, timeoutMs: number) => Promise<{ ok: boolean; output: string }>
  /** 组合预检；不提供 ⇒ 跳过预检（仅供诊断，生产必须提供）。 */
  preflight?: () => Promise<{ pass: boolean; detail: string }>
  now: () => Date
}

/** 一次升级的输入。 */
export interface ApplyInput {
  profileDir: string
  profile: string
  /** 包名（同时是 dependencies 的键）。 */
  name: string
  /** 目标依赖声明（**真实值**，未经脱敏——由调用方从 package.json 现读后算出）。 */
  toSpec: string
  /** 期望装上的版本。 */
  toVersion: string
  /** 当前已装版本（读数与回滚校验用）。 */
  fromVersion: string
  io: ApplyIO
  installTimeoutMs: number
}

/** 一次升级的结果（字段全部进审计记录）。 */
export interface ApplyOutcome {
  ok: boolean
  result: UpgradeResult
  detail: string
  /** 改前 / 改后的依赖声明（真实值，不回显给模型；进磁盘审计）。 */
  fromSpec: string
  toSpec: string
  /** 升级前后实测装上的版本。 */
  installedBefore: string
  installedAfter: string
  preflight: { ran: boolean; pass: boolean; detail: string }
  rolledBack: boolean
  ms: number
  /** 成功且组合变了 ⇒ 需要重启才生效。 */
  needRestart: boolean
}

/** 读取一个已装包的实测版本；读不到返回空串（**不猜**）。 */
export function installedVersion(profileDir: string, name: string): string {
  const pkgPath = join(profileDir, 'node_modules', ...name.split('/'), 'package.json')
  try {
    if (!existsSync(pkgPath)) return ''
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' ? pkg.version : ''
  } catch {
    return ''
  }
}

/** 读 profile 依赖声明的真实值（未脱敏）；不存在返回 null。 */
export function readDependencySpec(profileDir: string, name: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as { dependencies?: Record<string, unknown> }
    const v = pkg.dependencies?.[name]
    return typeof v === 'string' ? v : null
  } catch {
    return null
  }
}

/** 写回一个依赖声明（只动这一个键；其余字段与缩进保持原样）。 */
function writeDependencySpec(profileDir: string, name: string, spec: string): boolean {
  const pkgPath = join(profileDir, 'package.json')
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>
    const deps = (pkg.dependencies ?? {}) as Record<string, string>
    deps[name] = spec
    pkg.dependencies = deps
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
    return true
  } catch {
    return false
  }
}

/** 备份文件（同目录 `.dsh-update-bak-<ts>`）；原文件不存在返回 null。 */
function backup(profileDir: string, file: string, stamp: string): string | null {
  const src = join(profileDir, file)
  if (!existsSync(src)) return null
  const dest = join(profileDir, `${file}.dsh-update-bak-${stamp}`)
  try {
    copyFileSync(src, dest)
    return dest
  } catch {
    return null
  }
}

/** 从备份恢复；备份为 null 表示原文件本就不存在 ⇒ **保留现状**（删 lock 会让 pnpm 重新解析全部依赖，不确定性更大）。 */
function restore(profileDir: string, file: string, bak: string | null): boolean {
  if (bak === null) return true
  const target = join(profileDir, file)
  try {
    copyFileSync(bak, target)
    return true
  } catch {
    return false
  }
}

/** 清理备份（成功路径不留垃圾；失败路径保留作人工恢复材料）。 */
function dropBackups(paths: Array<string | null>): void {
  for (const p of paths) {
    if (p === null) continue
    try { unlinkSync(p) } catch { /* 残留无害，不阻塞 */ }
  }
}

/** 回滚结果（回滚成功 ≠ 升级成功；它只说明「回到了升级前」）。 */
interface RollbackOutcome {
  ok: boolean
  detail: string
}

/**
 * 回滚到升级前状态：恢复 package.json / pnpm-lock.yaml，重装，并**校验装回旧版本**。
 *
 * @param input - profile 目录、包名、备份指针、期望回滚到的版本。
 * @returns 回滚是否完整（false ⇒ 磁盘可能半装，调用方必须响亮报出）。
 */
async function rollback(
  input: ApplyInput,
  baks: { pkg: string | null; lock: string | null },
  stamp: string,
): Promise<RollbackOutcome> {
  const { profileDir, io, name, fromVersion } = input
  const files: Array<[string, string | null]> = [
    ['package.json', baks.pkg],
    ['pnpm-lock.yaml', baks.lock],
  ]
  const restored: string[] = []
  for (const [file, bak] of files) {
    if (restore(profileDir, file, bak)) restored.push(file)
    else return { ok: false, detail: `恢复 ${file} 失败（备份 ${bak ?? '不存在'}）` }
  }
  const inst = await io.install(profileDir, input.installTimeoutMs)
  const now = installedVersion(profileDir, name)
  if (!inst.ok) {
    return {
      ok: false,
      detail: `已恢复 ${restored.join('/')} 但重装失败（${inst.output.slice(-300)}）；请手工执行 pnpm install 并核对 node_modules/${name} 版本应为 ${fromVersion || '升级前版本'}`,
    }
  }
  if (fromVersion !== '' && now !== fromVersion) {
    return {
      ok: false,
      detail: `已恢复文件并重装，但实测版本 ${now || '(读不到)'} ≠ 升级前 ${fromVersion}（pnpm 可能保留了新版本缓存）；请手工核对 node_modules/${name}`,
    }
  }
  dropBackups([baks.pkg, baks.lock])
  return { ok: true, detail: `已恢复 ${restored.join('/')} 并重装回 ${now || fromVersion}` }
}

/** 模块级并发闸：同一进程内只允许一次升级在飞（升级会改 profile 组合，交错会互相踩）。 */
let applying = false

/** 当前是否有升级在执行（工具面用来提前拒绝而不是排长队）。 */
export function isApplying(): boolean {
  return applying
}

/**
 * 执行一次升级（单项）。
 *
 * 步骤与失败语义见文件头。**任何失败路径都会尝试回滚**，回滚失败则 result 升为 `rollback-failed`。
 *
 * @param input - 升级目标、目标声明、期望版本与注入的 IO。
 * @returns 结果读数（含预检明细、回滚结论、是否需要重启）。
 */
export async function applyUpgrade(input: ApplyInput): Promise<ApplyOutcome> {
  const startedAt = input.io.now().getTime()
  const stamp = String(startedAt)
  const base: ApplyOutcome = {
    ok: false,
    result: 'aborted',
    detail: '',
    fromSpec: '',
    toSpec: input.toSpec,
    installedBefore: input.fromVersion,
    installedAfter: '',
    preflight: { ran: false, pass: false, detail: '未运行' },
    rolledBack: false,
    ms: 0,
    needRestart: false,
  }
  if (applying) return { ...base, detail: '已有一次升级在执行（并发会互相踩 profile 组合）' }
  applying = true
  try {
    const pkgPath = join(input.profileDir, 'package.json')
    if (!existsSync(pkgPath)) return { ...base, detail: `profile 不存在：${input.profileDir}` }
    const fromSpec = readDependencySpec(input.profileDir, input.name)
    if (fromSpec === null) return { ...base, detail: `profile 依赖里没有 ${input.name}（不是 registry/git 依赖形态？）` }
    if (fromSpec === input.toSpec) return { ...base, detail: `依赖声明已是目标值（${input.toSpec}）` }
    const installedBefore = installedVersion(input.profileDir, input.name)

    const baks = {
      pkg: backup(input.profileDir, 'package.json', stamp),
      lock: backup(input.profileDir, 'pnpm-lock.yaml', stamp),
    }
    // 备份失败 ⇒ 不给回滚材料，绝不往前做（宁可不动手）
    if (baks.pkg === null) return { ...base, fromSpec, detail: 'package.json 备份失败，已放弃（无回滚材料不动手）' }

    if (!writeDependencySpec(input.profileDir, input.name, input.toSpec)) {
      return { ...base, fromSpec, detail: '写入 package.json 失败，未改动其它文件', rolledBack: true }
    }

    const fail = async (result: UpgradeResult, detail: string, preflight?: ApplyOutcome['preflight']): Promise<ApplyOutcome> => {
      const rb = await rollback(input, baks, stamp)
      const after = installedVersion(input.profileDir, input.name)
      const material = `备份：${baks.pkg ?? '(无)'}${baks.lock === null ? '' : ' / ' + baks.lock}`
      return {
        ...base,
        ok: false,
        result: rb.ok ? result : 'rollback-failed',
        detail: rb.ok ? `${detail} ｜ 已回滚：${rb.detail}` : `${detail} ｜ ⚠ 回滚未完成：${rb.detail} ｜ ${material}`,
        fromSpec,
        installedBefore,
        installedAfter: after,
        ...(preflight === undefined ? {} : { preflight }),
        rolledBack: rb.ok,
        ms: input.io.now().getTime() - startedAt,
      }
    }

    let inst: { ok: boolean; output: string }
    try {
      inst = await input.io.install(input.profileDir, input.installTimeoutMs)
    } catch (e) {
      return await fail('install-failed', `pnpm install 抛异常：${e instanceof Error ? e.message : String(e)}`)
    }
    if (!inst.ok) return await fail('install-failed', `pnpm install 失败：${inst.output.slice(-600)}`)

    const after = installedVersion(input.profileDir, input.name)
    if (after !== input.toVersion) {
      return await fail(
        'mismatch',
        `装上的版本是 ${after || '(读不到)'}，不是目标 ${input.toVersion}——`
        + 'pnpm 的 minimumReleaseAge 会拒绝刚发布的版本，此时「install 成功」并不等于升到了目标',
      )
    }

    if (input.io.preflight !== undefined) {
      let pr: { pass: boolean; detail: string }
      try {
        pr = await input.io.preflight()
      } catch (e) {
        pr = { pass: false, detail: `预检抛异常：${e instanceof Error ? e.message : String(e)}` }
      }
      const reading = { ran: true, pass: pr.pass, detail: pr.detail }
      if (!pr.pass) return await fail('preflight-failed', `新组合预检 FAIL：${pr.detail.slice(0, 800)}`, reading)
      const ms = input.io.now().getTime() - startedAt
      dropBackups([baks.pkg, baks.lock])
      return {
        ...base, ok: true, result: 'ok',
        detail: `已升到 ${after}，预检通过`,
        fromSpec, installedBefore, installedAfter: after,
        preflight: reading, ms, needRestart: true,
      }
    }

    const ms = input.io.now().getTime() - startedAt
    dropBackups([baks.pkg, baks.lock])
    return {
      ...base, ok: true, result: 'ok',
      detail: `已升到 ${after}（未跑预检——诊断模式，生产必须跑）`,
      fromSpec, installedBefore, installedAfter: after,
      preflight: { ran: false, pass: false, detail: '未运行' },
      ms, needRestart: true,
    }
  } finally {
    applying = false
  }
}

/** 一次批量升级的汇总。 */
export interface BatchResult {
  records: UpgradeRecord[]
  ok: number
  failed: number
  /** 只要有成功项且需要重启 ⇒ true。 */
  needRestart: boolean
  /** 有任一 rollback-failed ⇒ true（磁盘可能半装，必须人工）。 */
  broken: boolean
}

/**
 * 串行执行一批升级（每条独立快照与回滚；一条失败不影响下一条）。
 *
 * @param items - 每项 = 一次 applyUpgrade 的输入。
 * @returns 汇总：逐条记录 + 成功/失败计数 + 是否需要重启。
 */
export async function applyBatch(items: readonly ApplyInput[]): Promise<BatchResult> {
  const records: UpgradeRecord[] = []
  let ok = 0
  let failed = 0
  let needRestart = false
  let broken = false
  for (const item of items) {
    const out = await applyUpgrade(item)
    if (out.ok) {
      ok += 1
      needRestart = needRestart || out.needRestart
    } else {
      failed += 1
      if (out.result === 'rollback-failed') broken = true
    }
    records.push({
      at: item.io.now().toISOString(),
      name: item.name,
      profile: item.profile,
      from: out.installedBefore || item.fromVersion,
      to: item.toVersion,
      result: out.result,
      detail: out.detail,
      rolledBack: out.rolledBack,
      ms: out.ms,
    })
  }
  return { records, ok, failed, needRestart, broken }
}

// ---------- 状态与审计（落盘；原子写） ----------

/** 持久化状态（版本化：读到别的版本就当空，不猜字段语义）。 */
export interface UpdateState {
  v: 1
  lastCheckAt: string
  lastCheck: {
    counts: Record<string, number>
    rows: Array<{ name: string; local: string; latest: string | null; verdict: string; note: string; profiles: string[] }>
    coverage: { expected: number; queried: number; missing: string[] }
  } | null
  lastAutoAt: string
  lastAutoSummary: string
  history: UpgradeRecord[]
}

/** 空状态。 */
export function emptyState(): UpdateState {
  return { v: 1, lastCheckAt: '', lastCheck: null, lastAutoAt: '', lastAutoSummary: '', history: [] }
}

/**
 * 读状态文件；不存在/损坏/版本不符一律返回空状态（**读不到 = 空**，但不假装读到过）。
 *
 * @param path - 状态文件绝对路径。
 * @returns 状态对象（永远可用）。
 */
export function readState(path: string): UpdateState {
  try {
    if (!existsSync(path)) return emptyState()
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<UpdateState>
    if (parsed.v !== 1) return emptyState()
    return {
      v: 1,
      lastCheckAt: typeof parsed.lastCheckAt === 'string' ? parsed.lastCheckAt : '',
      lastCheck: parsed.lastCheck ?? null,
      lastAutoAt: typeof parsed.lastAutoAt === 'string' ? parsed.lastAutoAt : '',
      lastAutoSummary: typeof parsed.lastAutoSummary === 'string' ? parsed.lastAutoSummary : '',
      history: Array.isArray(parsed.history) ? parsed.history : [],
    }
  } catch {
    return emptyState()
  }
}

/**
 * 原子写状态（temp + rename，避免半个 JSON 被下次读到）。
 *
 * @param path - 状态文件绝对路径。
 * @param state - 完整状态。
 * @returns 是否写成功（失败不抛：状态不是主链路）。
 */
export function writeState(path: string, state: UpdateState): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp-${String(process.pid)}`
    writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8')
    renameSync(tmp, path)
    return true
  } catch {
    return false
  }
}

/** 追加一条历史并写盘（批量升级后调用一次即可）。 */
export function appendHistory(state: UpdateState, records: readonly UpgradeRecord[]): UpdateState {
  let history = state.history
  for (const r of records) history = pushRecord(history, r)
  const lastAuto = records.length > 0 ? records[records.length - 1] : undefined
  return {
    ...state,
    history,
    lastAutoAt: lastAuto?.at ?? state.lastAutoAt,
    lastAutoSummary: records.length === 0
      ? state.lastAutoSummary
      : `本次 ${String(records.filter((r) => r.result === 'ok').length)} 成功 / ${String(records.filter((r) => r.result !== 'ok').length)} 失败`,
  }
}
