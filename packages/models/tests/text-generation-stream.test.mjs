import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createResponsesProtocol, createChatCompletionsProtocol, createAnthropicMessagesProtocol, createGeminiInteractionsProtocol } from '../dist/index.js'
import { capabilities, code, fixture } from './helpers.mjs'
import { chatChunk, chatReply, jsonResponse, responseReply, responseText, sse } from './native-protocol-helpers.mjs'

const answer = '  # Heading\n\nAnswer  '
const anthropicReply = () => ({ type: 'message', id: 'message-id', role: 'assistant', model: 'remote',
  content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 2 } })
const cases = [
  { create: createResponsesProtocol, reply: () => responseReply([responseText(answer)]),
    events: () => [{ type: 'response.output_text.delta', item_id: 'message-id', output_index: 0, content_index: 0, delta: answer },
      { type: 'response.completed', response: responseReply([responseText(answer)]) }] },
  { create: createChatCompletionsProtocol, reply: () => chatReply({ role: 'assistant', content: answer }),
    events: () => [chatChunk({ role: 'assistant', content: answer }, 'stop'), '[DONE]'] },
  { create: createAnthropicMessagesProtocol, defaults: { maxOutputTokens: 4096 }, reply: anthropicReply,
    events: () => [{ type: 'message_start', message: { ...anthropicReply(), content: [], stop_reason: null } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } },
      { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' }] },
  { create: createGeminiInteractionsProtocol, reply: () => ({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: answer }] }] }),
    events: () => [{ event_type: 'step.start', index: 0, step: { type: 'model_output', content: [] } },
      { event_type: 'step.delta', index: 0, delta: { type: 'text', text: answer } },
      { event_type: 'step.stop', index: 0 }, { event_type: 'interaction.completed', interaction: { status: 'completed' } }] },
]

for (const item of cases) test(`${item.create().descriptor.id}: generateText stream mode changes only the transport`, async () => {
  const requests = [], protocol = item.create({ fetch: async (_url, init) => {
    const request = JSON.parse(init.body); requests.push(request)
    return request.stream ? sse(item.events()) : jsonResponse(item.reply())
  } })
  protocol.release = () => {}
  const f = await fixture({ protocols: [protocol] })
  try {
    const { model } = await f.add({ defaults: item.defaults ?? {} })
    const expected = { text: answer, modelId: model.id, modelRevision: model.revision, protocolId: protocol.descriptor.id }
    for (const [responseMode, stream] of [[undefined, false], ['complete', false], ['stream', true]]) {
      const operation = f.models.generateText({ modelId: model.id, input: 'question', instruction: 'Instruction', ...(responseMode ? { responseMode } : {}) })
      assert.deepEqual(await operation.result, expected)
      await operation.done
      assert.equal(requests.at(-1).stream, stream)
      assert.equal(Object.hasOwn(requests.at(-1), 'tools'), false)
    }
    assert.equal(requests.length, 3)
    const { stream: _first, stream_options: _options, ...complete } = requests[1], { stream: _second, stream_options: _usage, ...streamed } = requests[2]
    assert.deepEqual(streamed, complete, 'both modes send the same instruction, input and saved parameters')

    // The mode is validated and the model's effective streaming capability is required before any transport.
    const invalid = f.models.generateText({ modelId: model.id, input: 'question', responseMode: 'sse' })
    await assert.rejects(invalid.result, code('invalid-config')); await invalid.done
    await f.settings.updateModelSettings(model.id, { capabilities: capabilities({ streaming: { support: 'unsupported' } }) }, model.revision)
    const unsupported = f.models.generateText({ modelId: model.id, input: 'question', responseMode: 'stream' })
    await assert.rejects(unsupported.result, code('capability-unsupported')); await unsupported.done
    const fallback = f.models.generateText({ modelId: model.id, input: 'question' })
    assert.equal((await fallback.result).text, answer); await fallback.done
    assert.equal(requests.length, 4)
    assert.equal(requests.at(-1).stream, false)
  } finally { await f.close() }
})

test('generateText stream mode requires the protocol to declare it', async () => {
  const base = createChatCompletionsProtocol({ fetch: async () => { throw new Error('transport must not start') } })
  const protocol = { ...base, descriptor: { ...base.descriptor, responseModes: ['complete'] }, release() {} }
  const f = await fixture({ protocols: [protocol] })
  try {
    await f.add()
    const operation = f.models.generateText({ modelId: 'model', input: 'question', responseMode: 'stream' })
    await assert.rejects(operation.result, code('capability-unsupported')); await operation.done
  } finally { await f.close() }
})

test('each streamed event restarts the inactivity timeout that a complete response has to beat as a whole', { timeout: 10_000 }, async () => {
  const encoder = new TextEncoder(), timeoutMs = 150, interval = 60, events = 8
  const chunk = value => encoder.encode(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`)
  const protocol = createChatCompletionsProtocol({ fetch: async (_url, init) => {
    const request = JSON.parse(init.body)
    if (!request.stream) { await delay(interval * events, undefined, { signal: init.signal }); return jsonResponse(chatReply({ role: 'assistant', content: 'late' })) }
    // The whole stream takes several timeouts, but no gap between events reaches one.
    return new Response(new ReadableStream({ async start(controller) {
      for (let index = 0; index < events; index++) { await delay(interval); controller.enqueue(chunk(chatChunk({ content: `${index} ` }))) }
      controller.enqueue(chunk(chatChunk({}, 'stop'))); controller.enqueue(chunk('[DONE]')); controller.close()
    } }))
  } })
  protocol.release = () => {}
  const f = await fixture({ protocols: [protocol] })
  try {
    await f.add({ timeoutMs })
    const streamed = f.models.generateText({ modelId: 'model', input: 'question', responseMode: 'stream' })
    assert.equal((await streamed.result).text, '0 1 2 3 4 5 6 7 ')
    await streamed.done
    const complete = f.models.generateText({ modelId: 'model', input: 'question' })
    await assert.rejects(complete.result, code('timeout')); await complete.done
  } finally { await f.close() }
})

test('admit inspects the serving snapshot before anything is sent and a refusal releases the execution', async () => {
  const requests = [], protocol = createChatCompletionsProtocol({ fetch: async (_url, init) => { requests.push(JSON.parse(init.body)); return jsonResponse(chatReply()) } })
  protocol.release = () => {}
  const f = await fixture({ protocols: [protocol] })
  try {
    const { model, provider } = await f.add()
    const seen = []
    const accepted = f.models.generateText({ modelId: model.id, input: 'question', admit(snapshot) { seen.push(snapshot); assert.equal(requests.length, 0) } })
    assert.equal((await accepted.result).text, 'answer'); await accepted.done
    assert.equal(seen.length, 1)
    assert.equal(seen[0].modelId, model.id)
    assert.equal(seen[0].providerDefinitionId, provider.id)
    assert.equal(seen[0].providerVersionId, f.settings.configuredProviders()[0].versionId)
    assert.ok(Object.isFrozen(seen[0]))

    const refused = f.models.generateText({ modelId: model.id, input: 'question', admit() { throw new Error('private caller reason') } })
    await assert.rejects(refused.result, error => error.code === 'unavailable' && !String(error).includes('private')); await refused.done
    assert.equal(requests.length, 1, 'a refused snapshot sends nothing')
    const invalid = f.models.generateText({ modelId: model.id, input: 'question', admit: 'yes' })
    await assert.rejects(invalid.result, code('invalid-config')); await invalid.done
    // The refused execution was closed: the root still disposes cleanly and later calls work.
    const later = f.models.generateText({ modelId: model.id, input: 'question' })
    assert.equal((await later.result).text, 'answer'); await later.done
  } finally { await f.close() }
})
