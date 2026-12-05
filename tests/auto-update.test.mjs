/**
 * auto-update 纯逻辑单测（零 IO、零网络、零时间）。
 *
 * 判据纪律（技能 `plugin-quality`）：每条「拒绝」都要有尸体样本——
 * 只证明「好输入能过」的测试，恰好放过了本模块最怕的错：不该改的也被改了。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  decideAuto, planLine, planUpgrade, pushRecord, rewriteSpec, riskOf, summarizePlans,
} from '../lib/auto-update.js'

const policy = (over = {}) => ({
  enabled: true, allowMinor: false, allowMajor: false, allowlist: [], denylist: [], ...over,
})

test('rewriteSpec：精确 pin 保持精确，不悄悄放宽', () => {
  assert.deepEqual(rewriteSpec('1.2.3', '1.2.4'), { next: '1.2.4', form: 'exact' })
  assert.deepEqual(rewriteSpec('=1.2.3', '1.2.4'), { next: '=1.2.4', form: 'exact' })
  assert.deepEqual(rewriteSpec('v1.2.3', 'v1.2.4'), { next: 'v1.2.4', form: 'exact' })
})

test('rewriteSpec：range 保留同一运算符', () => {
  assert.deepEqual(rewriteSpec('^1.2.3', '1.3.0'), { next: '^1.3.0', form: 'range' })
  assert.deepEqual(rewriteSpec('~1.2.3', '1.2.9'), { next: '~1.2.9', form: 'range' })
  assert.deepEqual(rewriteSpec('>=1.2.3', '1.4.0'), { next: '>=1.4.0', form: 'range' })
})

test('rewriteSpec：git tag 保留 v 习惯', () => {
  assert.deepEqual(rewriteSpec('github:o/r#v1.2.3', '1.3.0'), { next: 'github:o/r#v1.3.0', form: 'git-tag' })
  assert.deepEqual(rewriteSpec('git+https://github.com/o/r.git#1.2.3', 'v1.3.0'), {
    next: 'git+https://github.com/o/r.git#v1.3.0', form: 'git-tag',
  })
  assert.deepEqual(rewriteSpec('git@github.com:o/r.git#v1.2.3', 'v1.3.0'), {
    next: 'git@github.com:o/r.git#v1.3.0', form: 'git-tag',
  })
})

test('rewriteSpec 尸体：sha pin 一律不改（版本与 commit 无映射）', () => {
  const sha = 'github:Coco-king/dsh-x-opencode-session#2e7ce82c9fa821f63edb80f2ab641a87e1a7de3c'
  const r = rewriteSpec(sha, '0.4.0')
  assert.equal(r.next, null)
  assert.equal(r.form, 'git-commit')
  assert.match(r.note, /commit pin/)
  // 短 sha 同判
  assert.equal(rewriteSpec('github:o/r#2e7ce82', '0.4.0').next, null)
})

test('rewriteSpec 尸体：tarball / link / file / 浮动 / 无 ref 一律不改', () => {
  assert.equal(rewriteSpec('https://x.com/p.tgz#abc', '1.0.1').next, null)
  assert.equal(rewriteSpec('link:E:/alice/self-plugins/x', '1.0.1').form, 'link')
  assert.equal(rewriteSpec('file:./x.tgz', '1.0.1').form, 'file')
  assert.equal(rewriteSpec('latest', '1.0.1').form, 'floating')
  assert.equal(rewriteSpec('*', '1.0.1').form, 'floating')
  assert.equal(rewriteSpec('github:o/r', '1.0.1').form, 'git-branch')
  assert.equal(rewriteSpec('workspace:*', '1.0.1').next, null)
  assert.equal(rewriteSpec('1.x', '1.0.1').next, null)
})

test('rewriteSpec 尸体：目标版本不可解析 / 日期形态时不猜', () => {
  assert.equal(rewriteSpec('1.2.3', '2026.11.24').form, 'unsupported')
  assert.match(rewriteSpec('1.2.3', '2026.11.24').note, /日期/)
  assert.equal(rewriteSpec('1.2.3', 'release-1').next, null)
  assert.equal(rewriteSpec('1.2.3', '1.2').next, null)
  assert.equal(rewriteSpec('', '1.0.0').next, null)
  // 日期形态在风险判定里同样是 unknown，不许读成 major
  assert.equal(riskOf('1.2.3', '2026.11.24'), 'unknown')
})

test('riskOf：四档 + 不可解析', () => {
  assert.equal(riskOf('1.2.3', '1.2.4'), 'patch')
  assert.equal(riskOf('1.2.3', '1.3.0'), 'minor')
  assert.equal(riskOf('1.2.3', '2.0.0'), 'major')
  assert.equal(riskOf('1.2.3-rc.1', '1.2.3'), 'prerelease')
  assert.equal(riskOf('1.2.3', '1.2.3'), 'none')
  assert.equal(riskOf('1.2', '1.2.4'), 'unknown')
  assert.equal(riskOf('1.2.3', 'v1.2.4'), 'patch')
})

test('planUpgrade：非 update-available 的档位绝不产出可执行计划', () => {
  const base = { name: 'p', profiles: ['web'], local: '1.0.0', spec: '1.0.0' }
  for (const verdict of ['up-to-date', 'fetch-failed', 'not-comparable', 'no-upstream', 'skipped']) {
    const p = planUpgrade({ ...base, latest: null, verdict })
    assert.equal(p.nextSpec, null, verdict)
    assert.notEqual(p.klass, 'auto-safe', verdict)
  }
  // 查询失败**不是**「已最新」
  assert.equal(planUpgrade({ ...base, latest: null, verdict: 'fetch-failed' }).klass, 'fetch-failed')
})

test('planUpgrade：patch → auto-safe；minor/major/预发布 → needs-review', () => {
  const base = { name: 'p', profiles: ['web'], local: '1.0.0', spec: '1.0.0', verdict: 'update-available' }
  assert.equal(planUpgrade({ ...base, latest: '1.0.1' }).klass, 'auto-safe')
  assert.equal(planUpgrade({ ...base, latest: '1.1.0' }).klass, 'needs-review')
  assert.equal(planUpgrade({ ...base, latest: '2.0.0' }).klass, 'needs-review')
  const pre = planUpgrade({ ...base, local: '1.0.0', latest: '1.0.1-rc.1' })
  assert.equal(pre.klass, 'needs-review')
  assert.equal(pre.risk, 'patch')
  assert.match(pre.reason, /预发布/)
})

test('planUpgrade：可改写性优先于风险——sha pin 即使在 patch 级也判 manual-only', () => {
  const p = planUpgrade({
    name: 'dsh-x-opencode-session',
    profiles: ['web'],
    local: '0.1.0',
    latest: '0.1.1',
    verdict: 'update-available',
    spec: 'github:Coco-king/dsh-x-opencode-session#2e7ce82c9fa821f63edb80f2ab641a87e1a7de3c',
  })
  assert.equal(p.klass, 'manual-only')
  assert.equal(p.nextSpec, null)
  assert.match(p.reason, /commit pin/)
})

test('decideAuto：denylist 优先于 allowlist；默认识人只放 patch', () => {
  const safe = planUpgrade({ name: 'a', profiles: ['web'], local: '1.0.0', latest: '1.0.1', verdict: 'update-available', spec: '1.0.0' })
  const minor = planUpgrade({ name: 'b', profiles: ['web'], local: '1.0.0', latest: '1.1.0', verdict: 'update-available', spec: '1.0.0' })
  const major = planUpgrade({ name: 'c', profiles: ['web'], local: '1.0.0', latest: '2.0.0', verdict: 'update-available', spec: '1.0.0' })

  assert.equal(decideAuto(safe, policy()).run, true)
  assert.equal(decideAuto(minor, policy()).run, false)
  assert.equal(decideAuto(major, policy()).run, false)
  assert.equal(decideAuto(minor, policy({ allowMinor: true })).run, true)
  assert.equal(decideAuto(major, policy({ allowMajor: true })).run, true)
  // denylist 压过 allowlist
  assert.equal(decideAuto(safe, policy({ allowlist: ['a'], denylist: ['a'] })).run, false)
  // allowlist 非空未命中 ⇒ 否
  assert.equal(decideAuto(safe, policy({ allowlist: ['other'] })).run, false)
  // 总开关关 ⇒ 否
  assert.equal(decideAuto(safe, policy({ enabled: false })).run, false)
})

test('pushRecord：超出上限丢最旧，不静默截断成一条', () => {
  const rec = (i) => ({
    at: `2026-11-24T00:00:0${i}Z`, name: 'p', profile: 'web', from: '1.0.0', to: '1.0.1',
    result: 'ok', detail: '', rolledBack: false, ms: 1,
  })
  const list = [rec(1), rec(2), rec(3)]
  const out = pushRecord(list, rec(4), 3)
  assert.equal(out.length, 3)
  assert.equal(out[0].at, rec(2).at)
  assert.equal(out[2].at, rec(4).at)
})

test('summarizePlans：六档全部显式归零 + 可执行计数', () => {
  const plans = [
    planUpgrade({ name: 'a', profiles: ['web'], local: '1.0.0', latest: '1.0.1', verdict: 'update-available', spec: '1.0.0' }),
    planUpgrade({ name: 'b', profiles: ['web'], local: '1.0.0', latest: '1.1.0', verdict: 'update-available', spec: '1.0.0' }),
    planUpgrade({ name: 'c', profiles: ['web'], local: '1.0.0', latest: '1.0.0', verdict: 'up-to-date', spec: '1.0.0' }),
  ]
  const s = summarizePlans(plans, policy())
  assert.equal(s.counts['auto-safe'], 1)
  assert.equal(s.counts['needs-review'], 1)
  assert.equal(s.counts['up-to-date'], 1)
  assert.equal(s.counts['fetch-failed'], 0)
  assert.equal(s.autoRunnable, 1)
})

test('planLine：分类标记可见，且不把 null 目标渲染成空串', () => {
  const p = planUpgrade({
    name: 'x', profiles: ['web'], local: '1.0.0', latest: '1.0.1', verdict: 'update-available',
    spec: 'https://x/p.tgz#abc',
  })
  const line = planLine(p)
  assert.match(line, /手工/)
  assert.match(line, /⇒ —/)
})
