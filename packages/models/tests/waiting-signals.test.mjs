import test from 'node:test'
import assert from 'node:assert/strict'
import { createResponsesProtocol } from '../dist/protocols/responses.js'
import { createChatCompletionsProtocol } from '../dist/protocols/chat-completions.js'
import { createAnthropicMessagesProtocol } from '../dist/protocols/anthropic-messages.js'
import { createGeminiInteractionsProtocol } from '../dist/protocols/gemini-interactions.js'
import { tick } from './helpers.mjs'
import { chatChunk, chatReply, nativeSession, responseReply, responseText } from './native-protocol-helpers.mjs'

const timeoutMs = 30_000, minute = 60_000
const question = { messages: [{ role: 'user', content: 'question' }] }
const settle = async () => { for (let i = 0; i < 10; i++) await tick() }
const data = value => `data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`

/** Controlled time: nothing here waits for real, so machine load cannot change an outcome. */
function clock(t) {
  let now = 0
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(performance, 'now', () => now)
  return async ms => { now += ms; t.mock.timers.tick(ms); await settle() }
}
/** Each request gets a body the test writes to; `cancelled` records that the transport was really closed. */
function wire() {
  const requests = []
  return { requests, async fetch() {
    const request = { cancelled: false }
    const body = new ReadableStream({ start(controller) { request.controller = controller }, cancel() { request.cancelled = true } })
    request.write = async text => { request.controller.enqueue(new TextEncoder().encode(text)); await settle() }
    // A stream reader stops at the terminal event by itself; a complete body ends with the connection.
    request.end = async text => { await request.write(text); if (!request.cancelled) request.controller.close(); await settle() }
    requests.push(request)
    return new Response(body)
  } }
}
async function begin(create, intent, options) {
  const transport = wire(), execution = nativeSession(create({ fetch: transport.fetch }), { timeoutMs, ...options })
  const events = [], operation = execution.prepareExchange(intent).start(event => events.push(event))
  const state = { settled: false }
  void operation.result.then(() => { state.settled = true }, () => { state.settled = true })
  await settle()
  return { transport, execution, events, operation, state, request: transport.requests[0] }
}
/** Three minutes of signals, every gap shorter than the timeout. */
async function hold(advance, request, signal, times = 9) { for (let i = 0; i < times; i++) { await advance(20_000); await request.write(signal) } }

const anthropicStream = [
  { type: 'message_start', message: { id: 'message', type: 'message', role: 'assistant', content: [], stop_reason: null } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'answer' } },
  { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' },
]
const protocols = [
  ['responses', createResponsesProtocol, { input: [{ role: 'user', content: 'question' }] },
    [{ type: 'response.completed', response: responseReply([responseText('answer')]) }], () => responseReply([responseText('answer')])],
  ['chat-completions', createChatCompletionsProtocol, question,
    [chatChunk({ role: 'assistant', content: 'answer' }), chatChunk({}, 'stop'), '[DONE]'], () => chatReply()],
  ['anthropic-messages', createAnthropicMessagesProtocol, question, anthropicStream,
    () => ({ id: 'message', type: 'message', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'answer' }] })],
  ['gemini-interactions', createGeminiInteractionsProtocol, { input: [{ type: 'user_input', content: [{ type: 'text', text: 'question' }] }] },
    [{ event_type: 'step.start', index: 0, step: { type: 'model_output' } }, { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'answer' } },
      { event_type: 'step.stop', index: 0 }, { event_type: 'interaction.completed', interaction: { id: 'interaction', status: 'completed' } }],
    () => ({ id: 'interaction', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'answer' }] }] })],
]
for (const [id, create, intent, stream, reply] of protocols) {
  test(`${id} keeps a stream alive on SSE comments without reporting them as content`, async t => {
    const advance = clock(t), call = await begin(create, intent, { streaming: true })
    await hold(advance, call.request, ': keep-alive\n\n')
    assert.equal(call.state.settled, false); assert.equal(call.events.length, 0)
    await call.request.end(stream.map(data).join(''))
    await call.operation.result
    assert.equal(call.events.length, stream.filter(value => value !== '[DONE]').length)
    assert.deepEqual((await call.execution.close()).records.map(record => record.kind), ['request', 'response'])
  })
  test(`${id} keeps a complete request alive on empty lines ahead of the body`, async t => {
    const advance = clock(t), call = await begin(create, intent, { streaming: false })
    await hold(advance, call.request, '\n')
    assert.equal(call.state.settled, false)
    await call.request.end(JSON.stringify(reply()))
    await call.operation.result; await call.execution.close()
  })
}

test('Anthropic pings keep a stream alive before and between content', async t => {
  const advance = clock(t), call = await begin(createAnthropicMessagesProtocol, question, { streaming: true })
  const ping = `event: ping\n${data({ type: 'ping' })}`
  await hold(advance, call.request, ping)
  await call.request.write(anthropicStream.slice(0, 3).map(data).join(''))
  await hold(advance, call.request, ping)
  assert.equal(call.state.settled, false); assert.equal(call.events.length, 3)
  await call.request.end(anthropicStream.slice(3).map(data).join(''))
  assert.equal((await call.operation.result).response.content[0].text, 'answer')
  await call.execution.close()
})

test('silence after a waiting signal still ends at the configured timeout', async t => {
  const advance = clock(t), call = await begin(createChatCompletionsProtocol, question, { streaming: true })
  await advance(20_000); await call.request.write(': keep-alive\n\n')
  await advance(timeoutMs - 1); assert.equal(call.state.settled, false)
  await advance(1)
  await assert.rejects(call.operation.result, { code: 'timeout' }); await call.operation.done
  assert.equal(call.request.cancelled, true)
  assert.equal((await call.execution.close()).cleanup, 'succeeded')
})

test('waiting signals alone cannot hold a request open beyond the limit', async t => {
  const advance = clock(t), call = await begin(createChatCompletionsProtocol, question, { streaming: true, retryDelaysMs: [1, 1] })
  let elapsed = 0
  while (!call.state.settled && elapsed < 60 * minute) { await advance(10_000); elapsed += 10_000; if (!call.state.settled) await call.request.write(': keep-alive\n\n') }
  await assert.rejects(call.operation.result, { code: 'timeout' }); await call.operation.done
  assert.ok(elapsed >= 10 * minute && elapsed <= 10 * minute + timeoutMs, `ended after ${elapsed} ms`)
  assert.equal(call.request.cancelled, true); assert.equal(call.transport.requests.length, 1, 'a timeout is not sent again')
  assert.deepEqual((await call.execution.close()).records.map(record => record.kind), ['request'], 'signals are not saved as partial content')
})

test('content starts a new waiting limit', async t => {
  const advance = clock(t), call = await begin(createChatCompletionsProtocol, question, { streaming: true, waitingLimitMs: 4 * minute })
  await hold(advance, call.request, ': keep-alive\n\n')
  await call.request.write(data(chatChunk({ role: 'assistant', content: 'answer' })))
  await hold(advance, call.request, ': keep-alive\n\n')
  assert.equal(call.state.settled, false)
  await call.request.end(data(chatChunk({}, 'stop')) + data('[DONE]'))
  await call.operation.result; await call.execution.close()
})

test('a dropped connection is sent again after waiting signals, under the same limit', async t => {
  const advance = clock(t), call = await begin(createChatCompletionsProtocol, question, { streaming: true, waitingLimitMs: 4 * minute, retryDelaysMs: [0, 0] })
  await hold(advance, call.request, ': keep-alive\n\n', 11)
  call.request.controller.error(new TypeError('terminated', { cause: Object.assign(new Error('private'), { code: 'ECONNRESET' }) }))
  while (call.transport.requests.length < 2) await tick()
  const second = call.transport.requests[1]
  // 220 seconds have passed: the first signal is still within four minutes, the next one is not.
  await advance(15_000); await second.write(': keep-alive\n\n')
  await advance(15_000); await second.write(': keep-alive\n\n'); assert.equal(call.state.settled, false)
  await advance(15_000)
  await assert.rejects(call.operation.result, { code: 'timeout' }); await call.operation.done
  assert.equal(call.transport.requests.length, 2); await call.execution.close()
})

test('an unfinished event or body is not a waiting signal', async t => {
  const advance = clock(t)
  for (const [streaming, part] of [[true, 'data: {"id":'], [true, ': unfinished comment '], [false, '{"id":\n']]) {
    const call = await begin(createChatCompletionsProtocol, question, { streaming })
    await advance(20_000); await call.request.write(part)
    await advance(10_000)
    await assert.rejects(call.operation.result, { code: 'timeout' }); await call.operation.done; await call.execution.close()
  }
})
