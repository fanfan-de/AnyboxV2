import test from 'node:test'
import assert from 'node:assert/strict'
import { createResponsesProtocol } from '../dist/protocols/responses.js'
import { createChatCompletionsProtocol } from '../dist/protocols/chat-completions.js'
import { createAnthropicMessagesProtocol } from '../dist/protocols/anthropic-messages.js'
import { createGeminiInteractionsProtocol } from '../dist/protocols/gemini-interactions.js'
import { fixture } from './helpers.mjs'
import { chatChunk, nativeSession, responseReply, responseText, run, sse } from './native-protocol-helpers.mjs'

const overflow = { type: 'invalid_request_error', code: 'context_length_exceeded', message: 'private provider detail' }
const http = (body, status = 400) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
const sanitized = code => error => error.code === code && Object.keys(error).sort().join(',') === 'code,name' && !String(error).includes('private')
const intents = { responses: { input: [{ role: 'user', content: 'question' }] }, 'chat-completions': { messages: [{ role: 'user', content: 'question' }] } }
const openAiCompatible = [['responses', createResponsesProtocol], ['chat-completions', createChatCompletionsProtocol]]

for (const [id, create] of openAiCompatible) test(`${id} classifies only the structured overflow code of a rejected request`, async () => {
  let cancelled = false
  const responses = [
    [() => http({ error: overflow }), 'context-window-exceeded'],
    [() => http({ error: overflow }, 413), 'context-window-exceeded'],
    [() => http({ error: { ...overflow, code: 'rate_limit_exceeded' } }), 'provider-failure'],
    // The category never comes from a message, and a non-string or absent code is not a match.
    [() => http({ error: { type: 'invalid_request_error', message: 'private context_length_exceeded maximum context length' } }), 'provider-failure'],
    [() => http({ error: { code: 400, message: 'private' } }), 'provider-failure'],
    [() => http('malformed private error'), 'provider-failure'],
    [() => http({ error: 'private context_length_exceeded' }), 'provider-failure'],
    // A server failure keeps its body unread, even when it would never end.
    [() => new Response(new ReadableStream({ cancel() { cancelled = true } }), { status: 500 }), 'provider-unavailable'],
  ]
  for (const [respond, code] of responses) {
    const execution = nativeSession(create({ fetch: async () => respond() }))
    await assert.rejects(run(execution, intents[id]), sanitized(code))
    const report = await execution.close()
    assert.equal(report.cleanup, 'succeeded')
    assert.equal(report.restoreState, undefined, 'a rejected request leaves no restorable context')
    assert.equal(JSON.stringify(report).includes('private provider detail'), false)
  }
  assert.equal(cancelled, true)
})

for (const [id, create] of openAiCompatible) test(`${id} generateText reports a provider overflow without retrying`, async () => {
  const requests = [], protocol = create({ fetch: async (_url, init) => { requests.push(JSON.parse(init.body)); return http({ error: overflow }) } })
  const f = await fixture({ protocols: [{ ...protocol, release() {} }] })
  try {
    await f.add()
    const operation = f.models.generateText({ modelId: 'model', input: 'question' })
    await assert.rejects(operation.result, sanitized('context-window-exceeded'))
    await operation.done
    assert.equal(requests.length, 1)
  } finally { await f.close() }
})

test('Responses classifies overflow in a failed terminal response and in stream error events', async () => {
  const failed = { ...responseReply([responseText('partial')], 'failed'), error: overflow }
  const terminals = [
    [() => new Response(JSON.stringify(failed)), false, 'context-window-exceeded'],
    [() => sse([{ type: 'response.failed', response: failed }]), true, 'context-window-exceeded'],
    [() => sse([{ type: 'error', code: 'context_length_exceeded', message: 'private provider detail', param: null }]), true, 'context-window-exceeded'],
    [() => sse([{ type: 'error', error: overflow }]), true, 'context-window-exceeded'],
    [() => sse([{ type: 'response.failed', response: { ...failed, error: { code: 'server_error', message: 'private provider detail' } } }]), true, 'provider-failure'],
    [() => sse([{ type: 'error', code: 'server_error', message: 'private provider detail' }]), true, 'provider-failure'],
  ]
  for (const [respond, streaming, code] of terminals) {
    const execution = nativeSession(createResponsesProtocol({ fetch: async () => respond() }), { streaming })
    await assert.rejects(run(execution, intents.responses), sanitized(code))
    const report = await execution.close(), diagnostic = report.records.at(-1)
    assert.equal(diagnostic.kind, 'diagnostic', 'the sanitized terminal stays available as a diagnostic')
    assert.equal(JSON.stringify(report).includes('private provider detail'), false)
  }
})

test('Chat Completions classifies overflow in a JSON error body and in a stream chunk', async () => {
  const terminals = [
    [() => new Response(JSON.stringify({ error: overflow })), false, 'context-window-exceeded'],
    [() => sse([chatChunk({ content: 'partial' }), { error: overflow }]), true, 'context-window-exceeded'],
    [() => new Response(JSON.stringify({ error: { code: 'server_error', message: 'private provider detail' } })), false, 'provider-failure'],
    [() => sse([{ error: { message: 'private provider detail' } }]), true, 'provider-failure'],
  ]
  for (const [respond, streaming, code] of terminals) {
    const execution = nativeSession(createChatCompletionsProtocol({ fetch: async () => respond() }), { streaming })
    await assert.rejects(run(execution, intents['chat-completions']), sanitized(code))
    assert.equal((await execution.close()).cleanup, 'succeeded')
  }
})

test('providers without a stable overflow code keep their previous category', async () => {
  // Anthropic and Gemini describe an over-long prompt only in the message of a generic invalid request.
  const anthropic = nativeSession(createAnthropicMessagesProtocol({ fetch: async () => http({ type: 'error',
    error: { type: 'invalid_request_error', message: 'private prompt is too long: 215000 tokens > 200000 maximum' } }) }))
  await assert.rejects(run(anthropic, { messages: [{ role: 'user', content: [{ type: 'text', text: 'question' }] }] }), sanitized('provider-failure'))
  await anthropic.close()
  const gemini = nativeSession(createGeminiInteractionsProtocol({ fetch: async () => http({ error: { code: 400, status: 'INVALID_ARGUMENT',
    message: 'private input token count exceeds the maximum number of tokens allowed' } }) }))
  await assert.rejects(run(gemini, { input: [{ type: 'user_input', content: [{ type: 'text', text: 'question' }] }] }), sanitized('provider-failure'))
  await gemini.close()
})
