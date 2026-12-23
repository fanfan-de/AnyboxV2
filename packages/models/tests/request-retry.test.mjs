import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createResponsesProtocol } from '../dist/protocols/responses.js'
import { createChatCompletionsProtocol } from '../dist/protocols/chat-completions.js'
import { createAnthropicMessagesProtocol } from '../dist/protocols/anthropic-messages.js'
import { createGeminiInteractionsProtocol } from '../dist/protocols/gemini-interactions.js'
import { modelsError, providerFailure, withProviderFailure } from '../dist/errors.js'
import { retryAfterMs, retryDelay } from '../dist/retry.js'
import { deferred, fixture, tick } from './helpers.mjs'
import { chatChunk, chatReply, jsonResponse, nativeSession, responseReply, responseText, run, sse } from './native-protocol-helpers.mjs'

const question = { messages: [{ role: 'user', content: 'question' }] }
const http = (status, { headers, body = { error: { message: 'private provider detail' } } } = {}) => new Response(JSON.stringify(body), { status, headers })
const answer = () => jsonResponse(chatReply())
const stream = () => sse([chatChunk({ role: 'assistant', content: 'answer' }), chatChunk({}, 'stop'), '[DONE]'])
/** Serves queued replies in order and counts the requests that actually reached the transport. */
function transport(replies) {
  const requests = []
  return { requests, fetch: async (_url, init) => { requests.push(init.body); const reply = replies.shift(); assert.ok(reply, 'unexpected request'); return reply(init) } }
}
const failure = async execution => {
  const error = await run(execution, question).then(() => assert.fail('the request should fail'), error => error)
  assert.deepEqual(Object.keys(error).sort(), ['code', 'name'], 'failure facts are not public properties')
  assert.equal(String(error).includes('private'), false)
  return { code: error.code, ...providerFailure(error) }
}

test('retryDelay repeats only transient failures, a bounded number of times', () => {
  const delays = [1000, 2000]
  for (const code of ['rate-limited', 'provider-unavailable', 'connection-failed']) {
    assert.equal(retryDelay(modelsError(code), 1, delays, 0), 1000)
    assert.equal(retryDelay(modelsError(code), 2, delays, 1), 2500)
    assert.equal(retryDelay(modelsError(code), 3, delays, 0), undefined)
    assert.equal(retryDelay(modelsError(code), 1, [], 0), undefined)
  }
  for (const code of ['provider-failure', 'authentication', 'insufficient-balance', 'timeout', 'cancelled', 'invalid-response', 'cleanup-failure', 'context-window-exceeded']) {
    assert.equal(retryDelay(modelsError(code), 1, delays, 0), undefined, code)
  }
  const asked = ms => withProviderFailure(modelsError('rate-limited'), { httpStatus: 429, retryAfterMs: ms })
  assert.equal(retryDelay(asked(5000), 1, delays, 0), 5000)
  assert.equal(retryDelay(asked(10), 1, delays, 0), 1000)
  assert.equal(retryDelay(asked(60_000), 1, delays, 0), undefined, 'a long requested wait is reported instead')
})

test('Retry-After accepts seconds and HTTP dates', () => {
  const now = Date.parse('2026-12-22T08:00:00Z')
  assert.equal(retryAfterMs('3', now), 3000)
  assert.equal(retryAfterMs('Tue, 22 Dec 2026 08:00:07 GMT', now), 7000)
  assert.equal(retryAfterMs('Tue, 22 Dec 2026 07:00:00 GMT', now), 0)
  for (const value of [null, '', 'soon']) assert.equal(retryAfterMs(value, now), undefined)
})

const protocols = [
  ['responses', createResponsesProtocol, { input: [{ role: 'user', content: 'question' }] }, () => responseReply([responseText('answer')])],
  ['chat-completions', createChatCompletionsProtocol, question, () => chatReply()],
  ['anthropic-messages', createAnthropicMessagesProtocol, { messages: [{ role: 'user', content: 'question' }] },
    () => ({ id: 'message', type: 'message', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'answer' }] })],
  ['gemini-interactions', createGeminiInteractionsProtocol, { input: [{ type: 'user_input', content: [{ type: 'text', text: 'question' }] }] },
    () => ({ id: 'interaction', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'answer' }] }] })],
]
for (const [id, create, intent, reply] of protocols) test(`${id} repeats an unanswered request inside one recorded exchange`, async () => {
  const wire = transport([() => http(503), () => http(429, { headers: { 'retry-after': '0' } }), () => jsonResponse(reply())])
  const execution = nativeSession(create({ fetch: wire.fetch }), { retryDelaysMs: [1, 1, 1] })
  await run(execution, intent)
  assert.equal(wire.requests.length, 3)
  assert.equal(new Set(wire.requests).size, 1, 'every attempt sends the same body')
  const report = await execution.close()
  assert.deepEqual(report.records.map(record => record.kind), ['request', 'response'])
  assert.ok(report.restoreState, 'a repeated request leaves an ordinary restorable history')
})

test('exhausted retries report the category, status and number of attempts', async () => {
  const wire = transport([() => http(503), () => http(502), () => http(500)])
  const execution = nativeSession(createChatCompletionsProtocol({ fetch: wire.fetch }), { retryDelaysMs: [1, 1] })
  assert.deepEqual(await failure(execution), { code: 'provider-unavailable', httpStatus: 500, retryAfterMs: undefined, attempts: 3 })
  const report = await execution.close()
  assert.deepEqual([report.cleanup, report.restoreState, report.records.length], ['succeeded', undefined, 1])
})

test('rejections that waiting cannot resolve are sent once and keep their HTTP status', async () => {
  const cases = [
    [() => http(400), 'provider-failure', 400], [() => http(404), 'provider-failure', 404],
    [() => http(401), 'authentication', 401], [() => http(403), 'authentication', 403], [() => http(402), 'insufficient-balance', 402],
    [() => http(429, { body: { error: { code: 'insufficient_quota', message: 'private provider detail' } } }), 'insufficient-balance', 429],
    [() => http(429, { headers: { 'retry-after': '3600' } }), 'rate-limited', 429],
  ]
  for (const [reply, code, httpStatus] of cases) {
    const wire = transport([reply]), execution = nativeSession(createChatCompletionsProtocol({ fetch: wire.fetch }), { retryDelaysMs: [1, 1] })
    const { retryAfterMs: _wait, ...facts } = await failure(execution)
    assert.deepEqual(facts, { code, httpStatus })
    assert.equal(wire.requests.length, 1)
    await execution.close()
  }
})

/** A real socket is required: a broken connection has no Response to fake. */
async function server(t, handlers) {
  let count = 0
  const instance = createServer((request, response) => { request.resume(); request.on('end', () => handlers[count++](request, response)) }).listen(0, '127.0.0.1')
  await once(instance, 'listening')
  t.after(() => { instance.close(); instance.closeAllConnections() })
  const base = `http://127.0.0.1:${instance.address().port}`
  return { requests: () => count, fetch: (url, init) => fetch(base + new URL(url).pathname, init) }
}
const open = response => { response.writeHead(200, { 'content-type': 'text/event-stream' }); return response }
const data = value => `data: ${JSON.stringify(value)}\n\n`

test('a connection dropped before any content is sent again', async t => {
  const wire = await server(t, [
    request => request.socket.destroy(),
    (request, response) => { open(response).write(': keep-alive\n\n'); setTimeout(() => request.socket.resetAndDestroy(), 20) },
    (_request, response) => open(response).end(data(chatChunk({ role: 'assistant', content: 'answer' })) + data(chatChunk({}, 'stop')) + 'data: [DONE]\n\n'),
  ])
  const events = [], execution = nativeSession(createChatCompletionsProtocol({ fetch: wire.fetch }), { streaming: true, retryDelaysMs: [1, 1, 1] })
  const response = await run(execution, question, events)
  assert.equal(response.choices[0].message.content, 'answer')
  assert.equal(wire.requests(), 3); assert.equal(events.length, 2)
  assert.equal((await execution.close()).cleanup, 'succeeded')
})

test('a connection dropped after content is reported with its diagnostic, never sent again', async t => {
  const wire = await server(t, [(request, response) => { open(response).write(data(chatChunk({ role: 'assistant', content: 'partial' }))); setTimeout(() => request.socket.resetAndDestroy(), 50) }])
  const execution = nativeSession(createChatCompletionsProtocol({ fetch: wire.fetch }), { streaming: true, retryDelaysMs: [1, 1, 1] })
  assert.deepEqual(await failure(execution), { code: 'connection-failed', networkCode: 'ECONNRESET' })
  assert.equal(wire.requests(), 1)
  const diagnostic = (await execution.close()).records.at(-1)
  assert.equal(diagnostic.kind, 'diagnostic'); assert.equal(diagnostic.payload.choices[0].message.content, 'partial')
})

test('a failure without a network code is not mistaken for a broken connection', async () => {
  for (const error of [new Error('private'), new TypeError('private'), new TypeError('private', { cause: new Error('unexpected redirect') })]) {
    const wire = transport([async () => { throw error }]), execution = nativeSession(createChatCompletionsProtocol({ fetch: wire.fetch }), { retryDelaysMs: [1] })
    assert.deepEqual(await failure(execution), { code: 'provider-failure' })
    await execution.close()
  }
})

for (const by of ['cancel', 'close']) test(`${by} during the wait ends at once without another request`, async () => {
  const failed = deferred(), wire = transport([() => { failed.resolve(); return http(503) }])
  const execution = nativeSession(createChatCompletionsProtocol({ fetch: wire.fetch }), { retryDelaysMs: [60_000] })
  const operation = execution.prepareExchange(question).start()
  void operation.result.catch(() => {})
  await failed.promise; for (let i = 0; i < 5; i++) await tick()
  const report = by === 'cancel' ? (operation.cancel(), undefined) : await execution.close()
  await assert.rejects(operation.result, { code: 'cancelled' }); await operation.done
  assert.equal((report ?? await execution.close()).cleanup, 'succeeded'); assert.equal(wire.requests.length, 1)
})

test('the next attempt waits for the previous transport to exit, and a failed exit ends the request', async () => {
  for (const broken of [false, true]) {
    const entered = deferred(), release = deferred()
    const held = () => new Response(new ReadableStream({ cancel: async () => { entered.resolve(); await release.promise; if (broken) throw new Error('private cleanup') } }), { status: 503 })
    const wire = transport([held, answer]), execution = nativeSession(createChatCompletionsProtocol({ fetch: wire.fetch }), { retryDelaysMs: [0] })
    const operation = execution.prepareExchange(question).start()
    void operation.result.catch(() => {})
    await entered.promise; for (let i = 0; i < 5; i++) await tick()
    assert.equal(wire.requests.length, 1)
    release.resolve()
    if (broken) { await assert.rejects(operation.result, { code: 'cleanup-failure' }); await assert.rejects(operation.done, { code: 'cleanup-failure' }) }
    else await operation.result
    assert.equal(wire.requests.length, broken ? 1 : 2)
    assert.equal((await execution.close()).cleanup, broken ? 'failed' : 'succeeded')
  }
})

test('the wait does not consume the inactivity timeout of the next attempt', async () => {
  const wire = transport([() => http(503), stream])
  const execution = nativeSession(createChatCompletionsProtocol({ fetch: wire.fetch }), { streaming: true, timeoutMs: 100, retryDelaysMs: [250] })
  await run(execution, question); await execution.close()
  // An attempt that receives nothing still ends at that timeout, and a timeout is final.
  const silent = transport([() => http(503), init => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }))])
  const stuck = nativeSession(createChatCompletionsProtocol({ fetch: silent.fetch }), { streaming: true, timeoutMs: 100, retryDelaysMs: [1, 1] })
  assert.equal((await failure(stuck)).code, 'timeout'); assert.equal(silent.requests.length, 2)
  await stuck.close()
})

test('a managed send registers one operation for all attempts, and revoking it ends the wait', async () => {
  const wire = transport([() => http(503), stream, () => http(503)])
  const f = await fixture({ protocols: [{ ...createChatCompletionsProtocol({ fetch: wire.fetch }), release() {} }], requireManagedTools: true, retryDelaysMs: [20] })
  try {
    await f.add()
    const sends = [], revoked = new AbortController()
    const managedTools = { functions: [], async runSend(exchangeId, start) {
      sends.push(exchangeId)
      const operation = start(revoked.signal)
      try { return await operation.result } finally { await operation.done }
    } }
    const execution = await f.open({ modelId: 'model', managedTools })
    const first = execution.prepareExchange(question); await first.start().result
    assert.deepEqual(sends, [first.exchangeId]); assert.equal(wire.requests.length, 2)
    const second = execution.prepareExchange(question).start()
    void second.result.catch(() => {})
    while (wire.requests.length < 3) await tick()
    revoked.abort()
    await assert.rejects(second.result, { code: 'cancelled' }); await second.done
    assert.equal(sends.length, 2); assert.equal(wire.requests.length, 3)
    assert.equal((await execution.close()).cleanup, 'succeeded')
  } finally { await f.close() }
})
