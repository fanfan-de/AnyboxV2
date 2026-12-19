import assert from 'node:assert/strict'
import { test } from 'node:test'
import { availableFile, readOnly, runProgram } from '../dist/index.js'

const input = { workspacePath: process.cwd(), signal: new AbortController().signal }

test('an executable file must be installed and cannot be a directory', () => {
  assert.equal(availableFile(process.execPath), true)
  assert.equal(availableFile(process.cwd()), false)
  assert.equal(availableFile(process.execPath + '/missing'), false)
})

test('system reads retain their resources on cancellation and propagate failed cleanup separately', async () => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers()
  const call = readOnly(input, async () => { entered.resolve(); await finish.promise; return 42 })
  await entered.promise
  call.cancel('stop')
  let done = false
  call.done.then(() => { done = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(done, false)
  finish.resolve()
  await assert.rejects(call.result)
  await call.done
  const failed = readOnly(input, async () => { throw Object.assign(new Error('close'), { category: 'cleanup-failure' }) })
  await Promise.all([assert.rejects(failed.result), assert.rejects(failed.done, { category: 'cleanup-failure' })])
})

test('native query subprocesses reject overflow, drain diagnostics and join the supervisor after abort', { timeout: 20_000 }, async () => {
  const run = (code, context = input) => runProgram(context, process.execPath, ['-e', code], text => text)
  const ok = run('process.stderr.write("private");process.stdout.write("ready")')
  assert.deepEqual(await ok.result, { result: 'ready' })
  await ok.done
  const overflow = run('process.stdout.write("A".repeat(300000))')
  await assert.rejects(overflow.result, { category: 'unavailable' })
  await overflow.done
  const controller = new AbortController()
  const pending = run('setTimeout(()=>{},30000)', { ...input, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending.result, { category: 'cancelled' })
  await pending.done
  assert.throws(() => runProgram(input, 'untrusted', [], String))
  assert.throws(() => runProgram(input, process.execPath, [], String, { PATH: 'untrusted' }))
})
