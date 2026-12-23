import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { compactionChangedEvent } from '../packages/app-harness/dist/core/compaction/port.js'
import { summaryInstruction } from '../packages/app-harness/dist/core/compaction/transcript.js'
import { jsonResponse, nativeAnswer, nativeHarness, nativeProtocolIds, requestTexts } from './helpers/native-harness.mjs'

async function fixture(t, options) {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-compaction-component-'))
  const state = { requests: [], responses: [] }
  const f = await nativeHarness(directory, state, options)
  let closed = false
  f.closeOnce = () => { closed = true; return f.close() }
  t.after(async () => { try { if (!closed) await f.close() } finally { rmSync(directory, { recursive: true, force: true }) } })
  return f
}
/** Two completed turns and the node a summary will cover. */
async function conversation(f, protocolId = 'chat-completions', modelId) {
  const session = await f.createSession(modelId)
  f.state.responses.push(nativeAnswer(protocolId, 'first answer'), nativeAnswer(protocolId, 'second answer'))
  const first = await f.run(session.id, null, 'first question')
  const second = await f.run(session.id, first.resultNodeId, 'second question')
  f.state.requests.length = 0
  return { session, first, second, node: second.resultNodeId }
}
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes }); return { promise, resolve } }
const failed = category => error => error.name === 'CompactionFailure' && error.code === 'context-compaction-failed' && error.category === category
const tick = () => new Promise(resolve => setImmediate(resolve))
const instructionOf = (protocolId, body) => protocolId === 'responses' ? body.instructions : protocolId === 'anthropic-messages' ? body.system[0].text
  : protocolId === 'gemini-interactions' ? body.system_instruction : body.messages[0].content
/** A response whose body never ends; its cancellation is held until `release`. */
function heldResponse() {
  const entered = deferred(), cancelled = deferred(), release = deferred()
  const response = () => { entered.resolve(); return new Response(new ReadableStream({ async cancel() { cancelled.resolve(); await release.promise } })) }
  return { response, entered: entered.promise, cancelled: cancelled.promise, release: release.resolve }
}

for (const protocolId of nativeProtocolIds) test(`${protocolId}: one text-only call summarizes the covered node and stores the record`, async t => {
  const f = await fixture(t, { protocolId })
  const { session, node } = await conversation(f, protocolId)
  const changes = []
  f.root.on(compactionChangedEvent, change => { changes.push(change) })
  assert.deepEqual(await f.compaction.status(session.id, node), { state: 'none' })
  f.state.responses.push(nativeAnswer(protocolId, '\n  The user asked two questions.  \n'))
  const compaction = await f.compaction.compact(session.id, node)

  assert.equal(f.state.requests.length, 1)
  const [body] = f.state.requests
  assert.equal(body.stream, false)
  assert.equal(Object.hasOwn(body, 'tools'), false, 'a summary declares no tools')
  assert.equal(instructionOf(protocolId, body), summaryInstruction)
  const input = requestTexts(protocolId, body).at(-1)
  assert.equal(input, '<transcript>\n[User]\nfirst question\n\n[Assistant]\nfirst answer\n\n[User]\nsecond question\n\n[Assistant]\nsecond answer\n</transcript>\n\nWrite the summary now.')
  assert.equal(JSON.stringify(body).includes('Root instructions'), false, 'the Agent instructions are not restated')

  assert.equal(compaction.summary, 'The user asked two questions.')
  assert.deepEqual({ ...compaction, id: 'id', coveredContextRef: 'ref', createdAt: 'at', tokensBefore: 0 }, { id: 'id', sessionId: session.id, coveredNodeId: node,
    coveredContextRef: 'ref', summary: 'The user asked two questions.', instructionVersion: 1, modelId: 'default', modelRevision: 1, protocolId,
    tokensBefore: 0, tokensAfter: Math.ceil(Buffer.byteLength(compaction.summary) / 3), createdAt: 'at' })
  assert.ok(compaction.tokensBefore > 20)
  assert.deepEqual(await f.harness.findContextCompaction(session.id, node), compaction)
  assert.deepEqual(await f.compaction.status(session.id, node), { state: 'completed', compaction })
  // A second request reads the stored summary and calls no model.
  assert.deepEqual(await f.compaction.compact(session.id, node), compaction)
  assert.deepEqual(await f.compaction.start(session.id, node), { state: 'completed', compaction })
  assert.equal(f.state.requests.length, 1)
  assert.deepEqual(changes.map(change => change.state), ['running', 'completed', 'running', 'completed'])
  assert.deepEqual(changes[0], { sessionId: session.id, nodeId: node, state: 'running' })
})

test('concurrent requests for one node share a single model call, and other nodes are generated independently', async t => {
  const f = await fixture(t)
  const { session, first, node } = await conversation(f)
  const held = deferred()
  f.state.gate = () => held.promise
  f.state.responses.push(nativeAnswer('chat-completions', 'Summary'), nativeAnswer('chat-completions', 'Summary of the first node'))
  const waits = [f.compaction.compact(session.id, node), f.compaction.compact(session.id, node)]
  const started = await f.compaction.start(session.id, node)
  assert.equal(started.state, 'running')
  assert.deepEqual(await f.compaction.status(session.id, node), started)
  const other = f.compaction.compact(session.id, first.resultNodeId)
  await delay(50)
  assert.equal(f.state.requests.length, 2, 'one call per node')
  held.resolve()
  const [a, b] = await Promise.all(waits)
  assert.deepEqual(a, b)
  assert.equal((await other).coveredNodeId, first.resultNodeId)
  assert.equal(f.state.requests.length, 2)
  assert.deepEqual((await f.root.get('local-storage').read(reader => reader.all('SELECT covered_node_id FROM harness_context_compactions ORDER BY covered_node_id')))
    .map(row => row.covered_node_id), [first.resultNodeId, node].sort())
})

test('at most two generations run at once and a queued one can be cancelled before it starts', async t => {
  const f = await fixture(t)
  const session = await f.createSession()
  const nodes = []
  for (const index of [0, 1, 2, 3]) {
    f.state.responses.push(nativeAnswer('chat-completions', `answer ${index}`))
    nodes.push((await f.run(session.id, nodes.at(-1) ?? null, `question ${index}`)).resultNodeId)
  }
  f.state.requests.length = 0
  const held = deferred()
  f.state.gate = () => held.promise
  f.state.responses.push(...[0, 1, 2].map(index => nativeAnswer('chat-completions', `Summary ${index}`)))
  const waits = nodes.map(node => f.compaction.compact(session.id, node))
  for (const wait of waits) void wait.catch(() => {})
  await delay(50)
  assert.equal(f.state.requests.length, 2)
  assert.deepEqual(await f.compaction.cancel(session.id, nodes[3]), { state: 'none' })
  await assert.rejects(waits[3], failed('cancelled'))
  held.resolve()
  assert.equal((await Promise.all(waits.slice(0, 3))).length, 3)
  assert.equal(f.state.requests.length, 3)
})

test('cancellation returns only after the model transport has actually exited and stores nothing', async t => {
  const f = await fixture(t)
  const { session, node } = await conversation(f)
  const held = heldResponse()
  f.state.responses.push(held.response)
  const wait = f.compaction.compact(session.id, node)
  void wait.catch(() => {})
  await held.entered
  let cancelled = false
  const cancelling = f.compaction.cancel(session.id, node).then(status => { cancelled = true; return status })
  await held.cancelled
  await delay(30)
  assert.equal(cancelled, false, 'the transport has not exited yet')
  assert.deepEqual(await f.compaction.status(session.id, node).then(status => status.state), 'running')
  held.release()
  assert.deepEqual(await cancelling, { state: 'none' })
  await assert.rejects(wait, failed('cancelled'))
  assert.equal(await f.harness.findContextCompaction(session.id, node), undefined)
  // The node can be summarized again afterwards.
  f.state.responses.push(nativeAnswer('chat-completions', 'Summary after cancel'))
  assert.equal((await f.compaction.compact(session.id, node)).summary, 'Summary after cancel')
})

test('aborting one wait leaves a shared generation running', async t => {
  const f = await fixture(t)
  const { session, node } = await conversation(f)
  const held = deferred()
  f.state.gate = () => held.promise
  f.state.responses.push(nativeAnswer('chat-completions', 'Shared summary'))
  const controller = new AbortController()
  const abandoned = f.compaction.compact(session.id, node, { signal: controller.signal })
  const kept = f.compaction.compact(session.id, node)
  await tick()
  controller.abort()
  await assert.rejects(abandoned, failed('cancelled'))
  assert.equal((await f.compaction.status(session.id, node)).state, 'running')
  held.resolve()
  assert.equal((await kept).summary, 'Shared summary')
  await assert.rejects(f.compaction.compact(session.id, node, { signal: controller.signal }), failed('cancelled'))
})

test('closing the root cancels in-flight generations and waits for their exit', async t => {
  const f = await fixture(t)
  const { session, node } = await conversation(f)
  const held = heldResponse()
  f.state.responses.push(held.response)
  const wait = f.compaction.compact(session.id, node)
  void wait.catch(() => {})
  await held.entered
  assert.equal(f.root.get('harness.run-admission').busy(), false, 'a background summary does not make Run admission busy')
  let closed = false
  const closing = f.closeOnce().then(() => { closed = true })
  await held.cancelled
  await delay(30)
  assert.equal(closed, false)
  held.release()
  await closing
  await assert.rejects(wait, failed('cancelled'))
})

test('a transcript above 60% of the summary model window is folded part by part', async t => {
  const f = await fixture(t, { models: [{ id: 'default' }, { id: 'small', context: 4_000 }] })
  const session = await f.createSession()
  let parent = null
  for (const index of [0, 1, 2, 3, 4, 5]) {
    f.state.responses.push(nativeAnswer('chat-completions', `answer ${index}`))
    parent = (await f.run(session.id, parent, `question ${index} ${'q'.repeat(1_500)}`)).resultNodeId
  }
  f.state.requests.length = 0
  let part = 0
  const reply = () => nativeAnswer('chat-completions', `summary through part ${++part}`)
  f.state.responses.push(reply, reply, reply, reply, reply, reply)
  const compaction = await f.compaction.compact(session.id, parent, { modelId: 'small', tokensBefore: 3_900 })
  const inputs = f.state.requests.map(body => body.messages.at(-1).content)
  assert.ok(inputs.length > 1, 'more than one summary call')
  assert.equal(compaction.summary, `summary through part ${inputs.length}`)
  assert.equal(compaction.modelId, 'small')
  assert.equal(compaction.tokensBefore, 3_900)
  assert.equal(f.state.responses.length, 6 - inputs.length)
  inputs.forEach((input, index) => {
    assert.ok(input.includes(`<transcript part="${index + 1}" of="${inputs.length}">`))
    assert.equal(input.includes('<earlier-summary>'), index > 0)
    if (index > 0) assert.ok(input.startsWith(`<earlier-summary>\nsummary through part ${index}\n</earlier-summary>`))
    assert.ok(Math.ceil(Buffer.byteLength(input) / 3) <= 4_000 * 0.6, 'each call stays inside the budget')
  })
  // Every turn was sent exactly once, in order.
  const questions = inputs.flatMap(input => [...input.matchAll(/\[User\]\nquestion (\d)/g)].map(match => Number(match[1])))
  assert.deepEqual(questions, [0, 1, 2, 3, 4, 5])
  assert.equal(f.state.requests.every(body => body.model === 'remote-small'), true)
})

const call = { id: 'call', type: 'function', function: { name: 'bash', arguments: '{}' } }
const outcomes = [
  ['a tool call', { choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [call] } }] }, 'unsupported-request'],
  ['a refusal', { choices: [{ index: 0, finish_reason: 'content_filter', message: { role: 'assistant', content: 'private refusal' } }] }, 'refused-response'],
  ['a truncated reply', { choices: [{ index: 0, finish_reason: 'length', message: { role: 'assistant', content: 'partial' } }] }, 'incomplete-response'],
  ['an empty reply', { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: ' \n' } }] }, 'invalid-response'],
  ['a summary above 32 KiB', nativeAnswer('chat-completions', 'x'.repeat(32 * 1024 + 1)), 'invalid-response'],
  ['a provider overflow', () => jsonResponse({ error: { code: 'context_length_exceeded', message: 'private provider detail' } }, 400), 'context-window-exceeded'],
  ['a provider error', () => jsonResponse({ error: { message: 'private provider detail' } }, 500), 'provider-unavailable'],
  ['a rate limit', () => jsonResponse({ error: { message: 'private provider detail' } }, 429), 'rate-limited'],
]
test('every failed generation reports a fixed category, stores nothing and can be retried', async t => {
  const f = await fixture(t, { timeoutMs: 300 })
  const { session, node } = await conversation(f)
  for (const [name, reply, category] of outcomes) {
    f.state.responses.push(reply)
    await assert.rejects(f.compaction.compact(session.id, node), error => failed(category)(error) && !String(error.message).includes('private'), name)
    const status = await f.compaction.status(session.id, node)
    assert.equal(status.state, 'failed', name)
    assert.equal(status.category, category, name)
    assert.equal(await f.harness.findContextCompaction(session.id, node), undefined, name)
  }
  assert.equal(f.state.requests.length, outcomes.length, 'a failed generation is not started again')
  // A response that never arrives ends at the provider inactivity timeout.
  f.state.gate = () => new Promise(() => {})
  await assert.rejects(f.compaction.compact(session.id, node), failed('timeout'))
  assert.equal((await f.compaction.status(session.id, node)).category, 'timeout')
  f.state.gate = undefined
  f.state.responses.push(nativeAnswer('chat-completions', 'Recovered summary'))
  assert.equal((await f.compaction.compact(session.id, node)).summary, 'Recovered summary')
  assert.equal((await f.compaction.status(session.id, node)).state, 'completed')
})

test('a summary that finishes after the session was archived is discarded', async t => {
  const f = await fixture(t)
  const { session, node } = await conversation(f)
  const held = deferred()
  f.state.gate = () => held.promise
  f.state.responses.push(nativeAnswer('chat-completions', 'Late summary'))
  const wait = f.compaction.compact(session.id, node)
  void wait.catch(() => {})
  await delay(30)
  await f.harness.archiveSession(session.id)
  held.resolve()
  await assert.rejects(wait, failed('session-archived'))
  assert.equal(await f.harness.findContextCompaction(session.id, node), undefined)
  // An archived session starts nothing; restoring it allows a new summary.
  await assert.rejects(f.compaction.start(session.id, node), failed('session-archived'))
  await assert.rejects(f.compaction.compact(session.id, node), failed('session-archived'))
  assert.equal(f.state.requests.length, 1)
  await f.harness.restoreSession(session.id)
  f.state.gate = undefined
  f.state.responses.push(nativeAnswer('chat-completions', 'Summary after restore'))
  assert.equal((await f.compaction.compact(session.id, node)).summary, 'Summary after restore')
})

test('a request for an unknown node or model fails before any model call', async t => {
  const f = await fixture(t)
  const { session, node } = await conversation(f)
  await assert.rejects(f.compaction.start(session.id, 'missing-node'), failed('node-not-found'))
  await assert.rejects(f.compaction.compact(session.id, 'missing-node'), failed('node-not-found'))
  await assert.rejects(f.compaction.start('missing-session', node), /unknown session/)
  await assert.rejects(f.compaction.compact('missing-session', node), failed('node-not-found'))
  await assert.rejects(f.compaction.compact(session.id, node, { modelId: 'missing-model' }), failed('model-unavailable'))
  assert.equal(f.state.requests.length, 0)
  assert.deepEqual(await f.compaction.cancel(session.id, node), { state: 'failed', category: 'model-unavailable', failedAt: (await f.compaction.status(session.id, node)).failedAt })
})

for (const protocolId of ['responses', 'anthropic-messages']) test(`${protocolId}: a model with saved hosted search summarizes without declaring the search tool`, async t => {
  const f = await fixture(t, { protocolId, models: [{ id: 'default', search: true }] })
  const { session, node } = await conversation(f, protocolId)
  f.state.responses.push(nativeAnswer(protocolId, 'Summary without search'))
  assert.equal((await f.compaction.compact(session.id, node)).summary, 'Summary without search')
  assert.equal(f.state.requests.length, 1)
  assert.equal(Object.hasOwn(f.state.requests[0], 'tools'), false)
})

test('a summary is not generated through a provider endpoint the history was not created on', async t => {
  const f = await fixture(t)
  const { session, node } = await conversation(f)
  const provider = f.settings.configuredProviders()[0]
  await f.settings.updateProviderSettings(provider.id, { baseUrl: 'https://moved.invalid/v1' }, provider.revision)
  await assert.rejects(f.compaction.compact(session.id, node), failed('history-incompatible'))
  assert.equal(f.state.requests.length, 0, 'nothing is sent to the changed endpoint')
  assert.equal((await f.compaction.status(session.id, node)).category, 'history-incompatible')
  // Rotating the Key keeps the endpoint and stays allowed.
  const moved = f.settings.configuredProviders()[0]
  const restored = await f.settings.updateProviderSettings(provider.id, { baseUrl: provider.baseUrl }, moved.revision)
  await f.settings.setApiKey(provider.id, 'rotated-private-key', restored.revision)
  f.state.responses.push(nativeAnswer('chat-completions', 'Summary after key rotation'))
  assert.equal((await f.compaction.compact(session.id, node)).summary, 'Summary after key rotation')
})

test('a streaming-capable model summarizes over a stream and still returns the complete text', async t => {
  const f = await fixture(t, { streaming: true })
  const encoder = new TextEncoder()
  const stream = text => () => new Response(new ReadableStream({ start(controller) {
    for (const chunk of [{ choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, '[DONE]']) {
      controller.enqueue(encoder.encode(`data: ${typeof chunk === 'string' ? chunk : JSON.stringify(chunk)}\n\n`))
    }
    controller.close()
  } }))
  const session = await f.createSession()
  f.state.responses.push(stream('streamed answer'))
  const run = await f.run(session.id, null, 'question')
  f.state.responses.push(stream('Streamed summary'))
  const compaction = await f.compaction.compact(session.id, run.resultNodeId)
  assert.equal(compaction.summary, 'Streamed summary')
  assert.equal(f.state.requests.at(-1).stream, true)
  assert.equal(Object.hasOwn(f.state.requests.at(-1), 'tools'), false)
})
