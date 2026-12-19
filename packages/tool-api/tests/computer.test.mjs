import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNativeComputerTools } from '../dist/computer.js'

const registration = execute => ({ toolId: 'native.status', version: '1', definition: {
  name: 'status', parameters: { type: 'object', additionalProperties: false },
}, execute })
const input = () => ({ arguments: {}, operationId: 'operation', workspacePath: '/project',
  runId: 'run', sessionId: 'session', signal: new AbortController().signal })

test('worker registration pins its handler, rejects invalid requests and exposes only detached JSON', async () => {
  let count = 0
  const tool = registration(() => {
    count++
    return { result: Promise.resolve({ result: false }), done: Promise.resolve(), cancel() {} }
  })
  assert.throws(() => createNativeComputerTools([tool, tool]), /duplicate/)
  assert.throws(() => createNativeComputerTools([registration(undefined)]), /handler/)
  const worker = createNativeComputerTools([tool])
  assert.equal('execute' in worker.descriptors[0], false)
  tool.execute = () => assert.fail('invoked a replacement handler')
  worker.descriptors[0].definition.parameters.additionalProperties = true
  assert.throws(() => worker.execute('status', { ...input(), arguments: { unexpected: true } }))
  assert.throws(() => worker.execute('status', { ...input(), signal: AbortSignal.abort() }))
  assert.throws(() => worker.execute('other', input()))
  assert.equal(count, 0)
  const call = worker.execute('status', input())
  assert.deepEqual(await call.result, { result: false })
  await call.done
  assert.equal(count, 1)
})

test('a failed result cancels the call exactly once without exposing supplier exceptions or settling exit', async () => {
  const exit = Promise.withResolvers()
  let count = 0, signal
  const worker = createNativeComputerTools([registration(context => {
    signal = context.signal
    return { result: Promise.reject(new Error('private message')), done: exit.promise, cancel() { count++ } }
  })])
  const call = worker.execute('status', input())
  await assert.rejects(call.result, { message: 'Computer tool execution failed', category: 'unavailable' })
  assert.ok(signal.aborted)
  call.cancel('again')
  assert.equal(count, 1)
  let done = false
  void call.done.then(() => { done = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(done, false)
  exit.resolve()
  await call.done
})

test('a malformed handle aborts and still joins any supplied exit promise before reporting cleanup failure', async () => {
  const exit = Promise.withResolvers()
  let signal
  const worker = createNativeComputerTools([registration(context => {
    signal = context.signal
    return { result: Promise.resolve({ result: false }), done: exit.promise }
  })])
  const call = worker.execute('status', input())
  const joined = assert.rejects(call.done, { category: 'cleanup-failure' })
  await assert.rejects(call.result, { category: 'cleanup-failure' })
  assert.ok(signal.aborted)
  assert.equal(await Promise.race([joined.then(() => true), new Promise(resolve => setImmediate(resolve, false))]), false)
  exit.resolve()
  await joined
})
