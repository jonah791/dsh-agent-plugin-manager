/**
 * update-apply 执行层单测（零网络、零真实 pnpm：install / preflight 全部注入）。
 *
 * 判据：**「install 成功」不是成功**。这些用例逐个证明失败路径真的会回滚、且回滚失败会响亮。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyBatch, applyUpgrade, appendHistory, emptyState, installedVersion,
  readDependencySpec, readState, writeState,
} from '../lib/update-apply.js'

const NAME = 'pkg'

/** 造一个临时 profile：package.json 带 pkg@1.0.0，node_modules 里也装 1.0.0。 */
function makeProfile(spec = '1.0.0', installed = '1.0.0') {
  const dir = mkdtempSync(join(tmpdir(), 'pm-apply-'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'web', dependencies: { [NAME]: spec } }, null, 2) + '\n')
  writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\nold: true\n')
  const nm = join(dir, 'node_modules', NAME)
  mkdirSync(nm, { recursive: true })
  writeFileSync(join(nm, 'package.json'), JSON.stringify({ name: NAME, version: installed }))
  return dir
}

/** 假 IO：按 package.json 的 spec 决定装上哪个版本（可注入失败/降级）。 */
function makeIO(opts = {}) {
  let calls = 0
  const io = {
    calls: () => calls,
    install: async (dir) => {
      calls += 1
      if (opts.failTimes !== undefined && calls <= opts.failTimes) return { ok: false, output: 'ERR_PNPM fake failure' }
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      const spec = pkg.dependencies[NAME]
      const plain = String(spec).replace(/^[\^~=]+/, '')
      const target = opts.forceVersion === undefined ? plain : opts.forceVersion(plain)
      const nm = join(dir, 'node_modules', NAME)
      mkdirSync(nm, { recursive: true })
      writeFileSync(join(nm, 'package.json'), JSON.stringify({ name: NAME, version: target }))
      return { ok: true, output: '' }
    },
    now: () => new Date('2026-11-24T10:00:00Z'),
  }
  if (opts.preflight !== undefined) io.preflight = opts.preflight
  return io
}

const input = (dir, over = {}) => ({
  profileDir: dir, profile: 'web', name: NAME,
  toSpec: '1.0.1', toVersion: '1.0.1', fromVersion: '1.0.0',
  io: makeIO(), installTimeoutMs: 1000, ...over,
})

test('正常升级：装到目标版本 + 预检通过 ⇒ ok 且需要重启', async () => {
  const dir = makeProfile()
  const out = await applyUpgrade(input(dir, { io: makeIO({ preflight: async () => ({ pass: true, detail: 'PASS' }) }) }))
  assert.equal(out.ok, true)
  assert.equal(out.result, 'ok')
  assert.equal(out.installedAfter, '1.0.1')
  assert.equal(out.needRestart, true)
  assert.equal(readDependencySpec(dir, NAME), '1.0.1')
  assert.equal(installedVersion(dir, NAME), '1.0.1')
  // 成功路径不留备份垃圾
  assert.equal(existsSync(join(dir, 'package.json.dsh-update-bak-1795514400000')), false)
})

test('install 失败 ⇒ 回滚声明与 lock、重装回旧版', async () => {
  const dir = makeProfile()
  const out = await applyUpgrade(input(dir, { io: makeIO({ failTimes: 1 }) }))
  assert.equal(out.ok, false)
  assert.equal(out.result, 'install-failed')
  assert.equal(out.rolledBack, true)
  assert.equal(readDependencySpec(dir, NAME), '1.0.0')
  assert.equal(installedVersion(dir, NAME), '1.0.0')
})

test('装上的版本不是目标（minimumReleaseAge 装旧版）⇒ mismatch 并回滚', async () => {
  const dir = makeProfile()
  // 新 spec 装成 1.0.0（模拟 pnpm 拒绝刚发布的 1.0.1）
  const out = await applyUpgrade(input(dir, {
    io: makeIO({ forceVersion: (v) => (v === '1.0.1' ? '1.0.0' : v) }),
  }))
  assert.equal(out.result, 'mismatch')
  assert.equal(out.rolledBack, true)
  assert.match(out.detail, /minimumReleaseAge/)
  assert.equal(readDependencySpec(dir, NAME), '1.0.0')
})

test('预检失败 ⇒ preflight-failed 并回滚（组合变了但不可加载）', async () => {
  const dir = makeProfile()
  const out = await applyUpgrade(input(dir, {
    io: makeIO({ preflight: async () => ({ pass: false, detail: 'agent-preset/invalid' }) }),
  }))
  assert.equal(out.result, 'preflight-failed')
  assert.equal(out.rolledBack, true)
  assert.equal(out.preflight.ran, true)
  assert.equal(out.preflight.pass, false)
  assert.match(out.detail, /agent-preset\/invalid/)
  assert.equal(readDependencySpec(dir, NAME), '1.0.0')
})

test('回滚也失败 ⇒ rollback-failed（不许读成「已回滚」）', async () => {
  const dir = makeProfile()
  const out = await applyUpgrade(input(dir, { io: makeIO({ failTimes: 99 }) }))
  assert.equal(out.result, 'rollback-failed')
  assert.equal(out.rolledBack, false)
  assert.match(out.detail, /回滚未完成/)
  // 备份作为人工恢复材料仍在盘上
  assert.equal(existsSync(join(dir, 'package.json')), true)
})

test('依赖不存在 ⇒ aborted，一个文件都不动', async () => {
  const dir = makeProfile()
  const io = makeIO()
  const out = await applyUpgrade(input(dir, { io, name: 'not-there' }))
  assert.equal(out.result, 'aborted')
  assert.match(out.detail, /依赖里没有/)
  assert.equal(io.calls(), 0)
})

test('声明已是目标值 ⇒ aborted（不重复装）', async () => {
  const dir = makeProfile('1.0.1', '1.0.1')
  const io = makeIO()
  const out = await applyUpgrade(input(dir, { io }))
  assert.equal(out.result, 'aborted')
  assert.equal(io.calls(), 0)
})

test('applyBatch：一条失败不影响下一条，broken 只在回滚失败时为真', async () => {
  const a = makeProfile()
  const b = makeProfile()
  const res = await applyBatch([
    input(a, { io: makeIO({ preflight: async () => ({ pass: true, detail: 'PASS' }) }) }),
    input(b, { io: makeIO({ failTimes: 99 }) }),
  ])
  assert.equal(res.ok, 1)
  assert.equal(res.failed, 1)
  assert.equal(res.needRestart, true)
  assert.equal(res.broken, true)
  assert.equal(res.records.length, 2)
  assert.equal(res.records[0].result, 'ok')
  assert.equal(res.records[1].result, 'rollback-failed')
})

test('状态：读坏 JSON / 版本不符 ⇒ 空状态（不猜字段）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pm-state-'))
  const path = join(dir, 'state.json')
  assert.deepEqual(readState(path), emptyState())
  writeFileSync(path, '{ not json')
  assert.deepEqual(readState(path), emptyState())
  writeFileSync(path, JSON.stringify({ v: 2, history: [{ name: 'x' }] }))
  assert.deepEqual(readState(path), emptyState())
})

test('状态：原子写 + 历史截断 + 本次摘要', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pm-state-'))
  const path = join(dir, 'sub', 'state.json')
  const ok = writeState(path, { ...emptyState(), lastCheckAt: '2026-11-24T09:00:00Z' })
  assert.equal(ok, true)
  const back = readState(path)
  assert.equal(back.lastCheckAt, '2026-11-24T09:00:00Z')

  const rec = (i, result = 'ok') => ({
    at: `2026-11-24T10:00:0${i}Z`, name: NAME, profile: 'web', from: '1.0.0', to: '1.0.1',
    result, detail: '', rolledBack: result !== 'ok', ms: 1,
  })
  const state = appendHistory(readState(path), [rec(1), rec(2, 'install-failed')])
  assert.equal(state.history.length, 2)
  assert.match(state.lastAutoSummary, /1 成功 \/ 1 失败/)
  writeState(path, state)
  assert.equal(readState(path).history.length, 2)
})

test('installedVersion：scoped 包路径也能读', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pm-scope-'))
  const nm = join(dir, 'node_modules', '@scope', 'thing')
  mkdirSync(nm, { recursive: true })
  writeFileSync(join(nm, 'package.json'), JSON.stringify({ version: '2.3.4' }))
  assert.equal(installedVersion(dir, '@scope/thing'), '2.3.4')
  assert.equal(installedVersion(dir, 'missing'), '')
})
