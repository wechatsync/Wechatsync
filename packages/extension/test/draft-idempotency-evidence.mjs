// Offline empirical experiment. Uses the tsc-built production guard, not a reimplementation.
// No external network or browser login. The mock platform durably records creation before responding.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { guardDraftCreation } from '../src/lib/draft-idempotency.js'

const [mode, dir, scenario, revision = 'v1'] = process.argv.slice(2)
const read = (file, fallback) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback
const write = (file, obj) => {
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(obj))
  fs.renameSync(tmp, file)
}
const auth = async () => ({ isAuthenticated: true, userId: 'offline-fixture-account' })
if (mode === 'child') {
  const map = path.join(dir, 'local-draft-map.json')
  const remote = path.join(dir, 'mock-platform.json')
  const store = {
    get: async key => ({ [key]: read(map, {})[key] }),
    set: async items => write(map, { ...read(map, {}), ...items }),
  }
  const article = { title: 'Controlled test ' + scenario, markdown: revision, html: '<p>' + revision + '</p>' }
  const counts = () => read(remote, { zhihu: [], weixin: [] })
  const run = async (platform, fault) => guardDraftCreation(platform, article, auth, async () => {
    const state = counts()
    const id = String(100000 + state[platform].length + 1)
    state[platform].push({ id, scenario, revision })
    write(remote, state)
    if (fault === 'crash') {
      console.log(JSON.stringify({ event: 'mock_create_then_process_exit', platform, id, pid: process.pid, remoteCounts: Object.fromEntries(Object.entries(state).map(([k,v]) => [k,v.length])) }))
      process.exit(73)
    }
    if (fault === 'lost-reply') throw Error('mock reply lost after creation')
    return { platform, success: true, draftOnly: true, postId: id, timestamp: Date.now() }
  }, store)
  const results = scenario === 'batch'
    ? await Promise.all([run('zhihu'), run('weixin', 'lost-reply')])
    : [await run('zhihu', scenario === 'crash' ? 'crash' : undefined)]
  console.log(JSON.stringify({ event: 'completed', pid: process.pid, scenario, revision,
    results: results.map(({ platform, success, postId, message, error }) => ({ platform, success, postId, message, error })),
    remoteCounts: Object.fromEntries(Object.entries(counts()).map(([k,v]) => [k,v.length])) }))
} else {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wechatsync-idempotency-evidence-'))
  const startedAt = new Date().toISOString()
  const steps = []
  function invoke(label, scenario, revision, expectedExit = 0) {
    const proc = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'child', root, scenario, revision], { encoding: 'utf8', timeout: 10000 })
    assert.equal(proc.status, expectedExit, proc.stderr)
    const output = JSON.parse(proc.stdout.trim())
    steps.push({ label, exitCode: proc.status, ...output })
    console.log(JSON.stringify(steps.at(-1)))
    return output
  }
  const first = invoke('1 create', 'same', 'v1')
  assert.equal(first.remoteCounts.zhihu, 1)
  const second = invoke('2 same input, new process', 'same', 'v1')
  assert.equal(second.remoteCounts.zhihu, 1)
  assert.equal(second.results[0].postId, first.results[0].postId)
  assert.match(second.results[0].message, /DRAFT_SKIPPED/)
  const edited = invoke('3 changed revision, new process', 'same', 'v2')
  assert.equal(edited.remoteCounts.zhihu, 1)
  assert.match(edited.results[0].error, /DRAFT_REVISION_BLOCKED/)
  const crashed = invoke('4 remote creation then forced exit', 'crash', 'v1', 73)
  assert.equal(crashed.remoteCounts.zhihu, 2)
  const resumed = invoke('5 same crash request after restart', 'crash', 'v1')
  assert.equal(resumed.remoteCounts.zhihu, 2)
  assert.match(resumed.results[0].error, /DRAFT_OUTCOME_UNKNOWN/)
  const batch = invoke('6 partial two-mock-target batch', 'batch', 'v1')
  assert.deepEqual(batch.remoteCounts, { zhihu: 3, weixin: 1 })
  assert.equal(batch.results[0].success, true)
  assert.equal(batch.results[1].success, false)
  const repeatBatch = invoke('7 replay partial batch after restart', 'batch', 'v1')
  assert.deepEqual(repeatBatch.remoteCounts, batch.remoteCounts)
  assert.match(repeatBatch.results[0].message, /DRAFT_SKIPPED/)
  assert.match(repeatBatch.results[1].error, /DRAFT_OUTCOME_UNKNOWN/)
  assert.equal(new Set(steps.map(s => s.pid)).size, steps.length)
  const report = { experiment: 'CONTROLLED_OFFLINE: actual compiled guard + simulated remote, disk-persisted state, independent Node processes',
    startedAt, completedAt: new Date().toISOString(), status: 'PASS', steps, actualPlatformWrites: 0,
    limitation: 'Weixin is only a synthetic target in this harness; production guard is enabled for Zhihu only. No real draft or real remote lookup. No exactly-once guarantee.' }
  console.log(JSON.stringify({ summary: report }, null, 2))
  if (mode === 'report' && dir) fs.writeFileSync(dir, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
}
