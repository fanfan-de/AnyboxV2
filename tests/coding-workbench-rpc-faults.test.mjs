import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { openJsonRpcProcess } from '../scripts/coding-workbench/json-rpc-process.mjs'

const fixture = fileURLToPath(new URL('./helpers/coding-probe-fault-server.mjs', import.meta.url))
const unix = { skip: process.platform === 'win32' }
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
function open(t, options = {}, cleanup = 'exited') {
  const rpc = openJsonRpcProcess({ command: process.execPath, args: [fixture], timeoutMs: 1000, shutdownMs: 200, ...options })
  t.after(async () => assert.equal((await rpc.close()).state, cleanup))
  return rpc
}
function cancellableHandler(started, calls) {
  return async (_request, signal) => {
    calls.count++
    started.resolve(signal)
    await new Promise(resolve => {
      if (signal.aborted) resolve()
      else signal.addEventListener('abort', resolve, { once: true })
    })
    calls.finished++
    return { result: { decision: 'decline' } }
  }
}

test('RPC shutdown cancels admitted handlers and joins their actual exit', unix, async t => {
  const rpc = open(t), started = deferred(), calls = { count: 0, finished: 0 }
  rpc.setRequestHandler(cancellableHandler(started, calls))
  await rpc.request('emit', { id: 'approval-1' })
  const signal = await started.promise
  assert.equal(signal.aborted, false)
  assert.equal((await rpc.close()).state, 'exited')
  assert.equal(signal.aborted, true)
  assert.deepEqual(calls, { count: 1, finished: 1 })
})

test('RPC stuck callbacks preserve unknown cleanup after the native process exits', unix, async t => {
  const rpc = open(t, { shutdownMs: 100 }, 'unknown'), started = deferred()
  rpc.setRequestHandler(() => { started.resolve(); return new Promise(() => {}) })
  await rpc.request('emit', { id: 'approval-1' }); await started.promise
  const began = Date.now()
  assert.equal((await rpc.close()).state, 'unknown')
  assert.ok(Date.now() - began < 2000)
})

test('RPC duplicate active server IDs never invoke their handler twice', unix, async t => {
  const rpc = open(t), started = deferred(), calls = { count: 0, finished: 0 }
  rpc.setRequestHandler(cancellableHandler(started, calls))
  await rpc.request('emit', { id: 'approval-1' }); await started.promise
  await assert.rejects(rpc.request('emit', { id: 'approval-1' }), { code: 'server-request-reused' })
  await rpc.close()
  assert.deepEqual(calls, { count: 1, finished: 1 })
})

test('RPC completed server IDs cannot be replayed as a new approval', unix, async t => {
  const rpc = open(t), after = rpc.sequence
  let calls = 0
  rpc.setRequestHandler(() => { calls++; return { result: { decision: 'decline' } } })
  await rpc.request('emit', { id: 'approval-1' })
  await rpc.waitEvent('reply-observed', value => value.id === 'approval-1', after)
  await assert.rejects(rpc.request('emit', { id: 'approval-1' }), { code: 'server-request-reused' })
  assert.equal(calls, 1)
})

test('RPC native callback flood has a strict admission bound', unix, async t => {
  const rpc = open(t, { maxServerRequests: 2 }), started = deferred(), calls = { count: 0, finished: 0 }
  rpc.setRequestHandler(cancellableHandler(started, calls))
  await assert.rejects(rpc.request('flood', { count: 100 }), { code: 'server-request-limit' })
  assert.equal((await rpc.close()).state, 'exited')
  assert.ok(calls.count <= 2)
  assert.equal(calls.finished, calls.count)
})

test('RPC request identity history is bounded even after callbacks complete', unix, async t => {
  const rpc = open(t, { maxServerRequestIds: 2 })
  let calls = 0
  rpc.setRequestHandler(() => { calls++; return { result: {} } })
  for (const id of ['first', 'second']) {
    const after = rpc.sequence
    await rpc.request('emit', { id })
    await rpc.waitEvent('reply-observed', value => value.id === id, after)
  }
  await assert.rejects(rpc.request('emit', { id: 'third' }), { code: 'server-request-limit' })
  assert.equal(calls, 2)
})

test('RPC callback cannot override the identity of its response', unix, async t => {
  const rpc = open(t), after = rpc.sequence
  rpc.setRequestHandler(() => ({ id: 'different-request', result: { decision: 'decline' } }))
  await rpc.request('emit', { id: 'original-request' })
  assert.deepEqual(await rpc.waitEvent('reply-observed', () => true, after), { id: 'original-request' })
})

test('RPC abort rejects all pending requests and observers without late callback replies', unix, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-rpc-reply-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const replyLog = join(directory, 'replies'), abort = new AbortController(), release = deferred(), started = deferred()
  const rpc = open(t, { signal: abort.signal, env: { ...process.env, ANYBOX_PROBE_REPLY_LOG: replyLog } })
  rpc.setRequestHandler(async () => { started.resolve(); await release.promise; return { result: { decision: 'decline' } } })
  await rpc.request('emit', { id: 'held' }); await started.promise
  const pending = assert.rejects(rpc.request('silent'), { code: 'aborted' })
  const observing = assert.rejects(rpc.waitEvent('never'), { code: 'aborted' })
  abort.abort(); release.resolve()
  await Promise.all([pending, observing])
  await rpc.close()
  await assert.rejects(readFile(replyLog), { code: 'ENOENT' })
})

test('RPC crash rejects pending work and observers without reconnect or replay', unix, async t => {
  const rpc = open(t)
  await rpc.request('ping')
  const pending = assert.rejects(rpc.request('silent'), { code: 'process-exited' })
  const observing = assert.rejects(rpc.waitEvent('never'), { code: 'process-exited' })
  await assert.rejects(rpc.request('crash'), { code: 'process-exited' })
  await Promise.all([pending, observing])
  await assert.rejects(rpc.request('ping'), { code: 'process-exited' })
  assert.equal((await rpc.close()).state, 'exited')
})

test('RPC late response to a timed out request cannot satisfy a later request', unix, async t => {
  const rpc = open(t, { timeoutMs: 150 })
  await rpc.request('ping')
  await assert.rejects(rpc.request('late', { delayMs: 250 }), { code: 'request-timeout' })
  assert.deepEqual(await rpc.request('counts'), { requests: 1 })
  await delay(150)
  assert.deepEqual(await rpc.request('counts'), { requests: 1 })
})

test('RPC invalid frames and native errors never expose diagnostic content', unix, async t => {
  for (const [method, code] of [['invalid-id', 'invalid-frame'], ['ambiguous', 'invalid-frame'], ['rpc-error', 'rpc-error'], ['truncated', 'process-exited']]) {
    const rpc = open(t)
    await assert.rejects(rpc.request(method), error => error.code === code && !error.message.includes('native-secret'))
    await rpc.close()
  }
})

test('RPC malformed callback replies fail closed with a fixed error', unix, async t => {
  const rpc = open(t)
  rpc.setRequestHandler(() => ({ result: {}, error: { message: 'native-secret' } }))
  const observed = assert.rejects(rpc.waitEvent('reply-observed'), { code: 'server-request-failed' })
  // The callback can fail before or after the fixture acknowledges emit.
  const emitted = rpc.request('emit', { id: 'request' }).catch(error => assert.equal(error.code, 'server-request-failed'))
  await Promise.all([observed, emitted])
})

test('RPC caller queues remain bounded until accepted work settles', unix, async t => {
  const rpc = open(t, { maxPendingRequests: 1, maxWatchers: 1 })
  await rpc.request('ping')
  const pending = assert.rejects(rpc.request('silent'), { code: 'transport-closed' })
  const observer = assert.rejects(rpc.waitEvent('never'), { code: 'transport-closed' })
  await assert.rejects(rpc.request('ping'), { code: 'request-limit' })
  await assert.rejects(rpc.waitEvent('never-again'), { code: 'watcher-limit' })
  await rpc.close()
  await Promise.all([pending, observer])
})
