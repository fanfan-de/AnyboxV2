import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { jsonResponse, nativeAnswer, nativeHarness, nativeProtocolIds } from './helpers/native-harness.mjs'

async function fixture(t, options) {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-context-window-'))
  const state = { requests: [], responses: [] }
  const f = await nativeHarness(directory, state, options)
  t.after(async () => { try { await f.close() } finally { rmSync(directory, { recursive: true, force: true }) } })
  return f
}
const large = 'x'.repeat(6_000)

test('admission ignores an unknown limit and accepts an estimate below the limit', async t => {
  const f = await fixture(t, { models: [{ id: 'default' }, { id: 'bounded', context: 100_000 }] })
  f.state.responses.push(nativeAnswer('chat-completions', 'unbounded'), nativeAnswer('chat-completions', 'bounded'))
  const unbounded = await f.createSession()
  assert.equal((await f.run(unbounded.id, null, large)).output, 'unbounded')
  const bounded = await f.createSession('bounded')
  const settled = await f.run(bounded.id, null, large)
  assert.equal(settled.output, 'bounded')
  assert.ok(settled.estimatedInputTokens > 2_000 && settled.estimatedInputTokens < 100_000)
  assert.equal(f.state.requests.length, 2)
})

test('an estimate at the limit is refused before the provider is contacted and the input is not accepted', async t => {
  const f = await fixture(t, { models: [{ id: 'default', context: 2_000 }] })
  const session = await f.createSession()
  const input = { sessionId: session.id, parentNodeId: null, input: large, idempotencyKey: 'too-large' }
  await assert.rejects(f.harness.startRun(input), error => error.name === 'ModelFailure' && error.category === 'context-window-exceeded')
  assert.equal(f.state.requests.length, 0)
  assert.equal(await f.harness.getRunByKey(session.id, 'too-large'), undefined)
  assert.deepEqual(await f.harness.listRuns(session.id), [])
  assert.equal(f.root.get('harness.run-admission').busy(), false, 'the refused program and its lease were released')
  // The refusal consumed neither the idempotency key nor the Session's protocol binding.
  f.state.responses.push(nativeAnswer('chat-completions', 'short'))
  const retried = await f.harness.startRun({ ...input, input: 'short question' })
  assert.equal((await f.harness.waitRun(retried.id)).output, 'short')
  assert.equal(f.state.requests.length, 1)
})

const overflow = { error: { type: 'invalid_request_error', code: 'context_length_exceeded', message: 'private provider detail' } }
const reported = {
  responses: () => jsonResponse(overflow, 400),
  'chat-completions': () => jsonResponse(overflow, 400),
  'anthropic-messages': () => ({ type: 'message', role: 'assistant', stop_reason: 'model_context_window_exceeded', content: [{ type: 'text', text: 'partial' }] }),
}
for (const protocolId of Object.keys(reported)) test(`${protocolId}: a provider-reported overflow fails the Run with the fixed category`, async t => {
  const f = await fixture(t, { protocolId })
  const session = await f.createSession()
  f.state.responses.push(reported[protocolId]())
  const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'question', idempotencyKey: 'overflow' })
  const settled = await f.harness.waitRun(accepted.id)
  assert.equal(settled.status, 'failed')
  assert.equal(settled.errorCategory, 'context-window-exceeded')
  assert.equal(settled.resultNodeId, undefined)
  assert.equal(JSON.stringify(settled).includes('private provider detail'), false)
  const events = await f.harness.getRunEvents(accepted.id)
  assert.deepEqual(events.at(-1).errorCategory, 'context-window-exceeded')
})

for (const protocolId of nativeProtocolIds) test(`${protocolId}: an unrecognized provider error keeps provider-failure`, async t => {
  const f = await fixture(t, { protocolId })
  const session = await f.createSession()
  f.state.responses.push(jsonResponse({ error: { type: 'invalid_request_error', message: 'private prompt is too long for the context window' } }, 400))
  const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'question', idempotencyKey: 'unknown' })
  const settled = await f.harness.waitRun(accepted.id)
  assert.equal(settled.status, 'failed')
  assert.equal(settled.errorCategory, 'provider-failure')
})
