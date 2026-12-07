import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openJsonRpcProcess } from '../scripts/coding-workbench/json-rpc-process.mjs'
import { probeCodex, matchesProbeApproval, turnMatchesMarker } from '../scripts/coding-workbench/codex-probe.mjs'
import { parseProbeArguments, runProbes } from '../scripts/coding-workbench/run-probes.mjs'
const fixture = fileURLToPath(new URL('./helpers/coding-probe-server.mjs', import.meta.url))
const unix = { skip: process.platform === 'win32' }
function open(t, options = {}) {
  const rpc = openJsonRpcProcess({ command: process.execPath, args: [fixture], timeoutMs: 500, shutdownMs: 100, ...options })
  t.after(async () => assert.equal((await rpc.close()).state, 'exited'))
  return rpc
}

test('probe arguments reject ambiguity before spawning or mutating', () => {
  assert.deepEqual(parseProbeArguments([]), { live: false, provider: 'all', timeoutMs: 30000 })
  for (const args of [['--live', '--live'], ['--wat'], ['--timeout-ms', '-1'], ['--provider', 'x'], ['--codex', './codex']]) {
    assert.throws(() => parseProbeArguments(args))
  }
})

test('static Codex inspection does not execute the binary', unix, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-probe-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const binary = join(directory, 'codex')
  await writeFile(binary, '#!/bin/sh\nexit 99\n'); await chmod(binary, 0o700)
  const report = await probeCodex({ executable: binary })
  assert.equal(report.executable.available, true)
  assert.equal(report.cleanup.state, 'not-started')
  assert.ok(report.checks.filter(check => check.name !== 'installation').every(check => check.status === 'not-tested'))
  const live = await probeCodex({ live: true, executable: binary })
  assert.equal(live.checks.find(check => check.name === 'initialize').reason, 'isolated-directories-required')
  assert.equal(live.cleanup.state, 'not-started')
})

test('missing binary is reported without leaking paths or treating native checks as passed', async () => {
  const report = await runProbes({ ...parseProbeArguments(['--provider', 'codex']), codex: '/missing/private-account/native-secret' })
  assert.equal(report.p0Status, 'incomplete')
  assert.equal(report.providers[0].executable.available, false)
  assert.doesNotMatch(JSON.stringify(report), /private-account|native-secret/)
})

test('Codex approval evidence belongs to the exact active turn, item and fixture', () => {
  const workspace = join(tmpdir(), 'project')
  const scope = { threadId: 'thread', turnId: 'turn', workspace, fixture: join(workspace, 'denied.txt') }
  const request = { method: 'item/fileChange/requestApproval', params: { threadId: 'thread', turnId: 'turn', itemId: 'item' } }
  const item = { threadId: 'thread', turnId: 'turn', item: { id: 'item', type: 'fileChange', changes: [{ path: 'denied.txt' }] } }
  assert.equal(matchesProbeApproval(request, scope, item), true)
  for (const patch of [{ threadId: 'old-thread' }, { turnId: 'old-turn' }, { itemId: 'old-item' }]) {
    assert.equal(matchesProbeApproval({ ...request, params: { ...request.params, ...patch } }, scope, item), false)
  }
  assert.equal(matchesProbeApproval(request, { ...scope, turnId: null }, item), false)
  assert.equal(matchesProbeApproval(request, { ...scope, fixture: join(workspace, 'other.txt') }, item), false)
  assert.equal(matchesProbeApproval({ ...request, method: 'item/commandExecution/requestApproval' }, scope, item), false)
})

test('Codex completed status or user input alone cannot prove assistant context recall', () => {
  assert.equal(turnMatchesMarker({ status: 'completed', items: [] }, 'marker'), false)
  assert.equal(turnMatchesMarker({ status: 'completed', items: [{ type: 'userMessage', text: 'marker' }] }, 'marker'), false)
  assert.equal(turnMatchesMarker({ status: 'completed', items: [{ type: 'agentMessage', text: 'other' }] }, 'marker'), false)
  assert.equal(turnMatchesMarker({ status: 'completed', items: [{ type: 'agentMessage', text: 'marker\n' }] }, 'marker'), true)
  assert.equal(turnMatchesMarker({ status: 'failed', items: [{ type: 'agentMessage', text: 'marker' }] }, 'marker'), false)
})

test('RPC correlates response IDs and retains completion arriving before a response', unix, async t => {
  const rpc = open(t), after = rpc.sequence
  const [a, b] = await Promise.all([rpc.request('echo', { threadId: 'a', turnId: '1' }), rpc.request('echo', { threadId: 'b', turnId: '2' })])
  assert.equal(a.input.threadId, 'a'); assert.equal(b.input.threadId, 'b')
  assert.equal((await rpc.waitEvent('done', value => value.threadId === 'a' && value.turnId === '1', after)).threadId, 'a')
})

test('uncertain requests time out once and are never resent', unix, async t => {
  const rpc = open(t, { timeoutMs: 100 })
  await assert.rejects(rpc.request('silent'), { code: 'request-timeout' })
  assert.deepEqual(await rpc.request('calls'), { calls: 1 })
})

test('foreign server requests fail closed and known approvals keep their identity', unix, async t => {
  const rpc = open(t), after = rpc.sequence
  await rpc.request('request-approval')
  assert.equal((await rpc.waitEvent('approval-result', () => true, after)).code, -32601)
  rpc.setRequestHandler(request => {
    assert.equal(request.id, 100); assert.equal(request.params.threadId, 'a')
    return { result: { decision: 'decline' } }
  })
  const next = rpc.sequence
  await rpc.request('request-approval')
  assert.deepEqual(await rpc.waitEvent('approval-result', () => true, next), { decision: 'decline' })
})

test('protocol errors are bounded and redact arbitrary native output', unix, async t => {
  const rpc = open(t)
  await assert.rejects(rpc.request('bad'), error => error.code === 'invalid-frame' && !error.message.includes('native-secret'))
})

test('unterminated large protocol frames fail closed', unix, async t => {
  const rpc = open(t, { maxFrameBytes: 1024 })
  await assert.rejects(rpc.request('large'), { code: 'frame-limit' })
})

test('bounded event history refuses a lost cursor', unix, async t => {
  const rpc = open(t, { maxEvents: 3 })
  await rpc.request('flood')
  await assert.rejects(rpc.waitEvent('noise', () => true, 0), { code: 'event-cursor-expired' })
})

test('abort rejects pending work; close waits for actual process exit', unix, async t => {
  const controller = new AbortController(), rpc = open(t, { signal: controller.signal })
  const pending = rpc.request('silent')
  controller.abort()
  await assert.rejects(pending, { code: 'aborted' })
  assert.equal((await rpc.close()).state, 'exited')
  await assert.rejects(rpc.request('echo'), { code: 'aborted' })
})

test('RPC spawn failure never reports proof of a process that did not start', unix, async () => {
  const rpc = openJsonRpcProcess({ command: '/anybox-probe-missing/binary', timeoutMs: 100, shutdownMs: 100 })
  try { await assert.rejects(rpc.request('echo'), { code: 'spawn-failed' }) }
  finally { assert.deepEqual(await rpc.close(), { state: 'not-started', forced: false }) }
})

test('leader exit does not hide a descendant in the owned process group', unix, async t => {
  const rpc = open(t, { shutdownMs: 250 })
  await rpc.request('descendant')
  const first = rpc.close(), second = rpc.close()
  assert.strictEqual(first, second)
  assert.deepEqual(await first, { state: 'exited', forced: true })
})
