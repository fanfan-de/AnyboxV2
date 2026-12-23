import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import test from 'node:test'
import { createExchangeRunner } from '../dist/core/protocol-agents/shared.js'
import { decodeProtocolView } from '../dist/core/view/decode.js'

const chat = delta => ({ choices: [{ index: 0, delta, finish_reason: null }], usage: null })
const answer = content => ({ choices: [{ message: { content }, finish_reason: 'stop' }] })

// Keep the model's result and actual exit separate, as RunHost.perform does.
function startRun(protocolId, runId = 'run') {
  const frames = [], controller = new AbortController(), result = Promise.withResolvers(), done = Promise.withResolvers()
  let send, bytes = 0
  const execution = {
    snapshot: { protocolId },
    prepareExchange: () => ({
      exchangeId: 'e', request: {}, record: { id: 'request', kind: 'request', exchangeId: 'e', recordFormatVersion: 2, payload: {} },
      start(observer) {
        send = observer
        return { result: result.promise, done: done.promise, cancel: () => controller.abort() }
      },
    }),
  }
  const host = {
    signal: controller.signal,
    async perform(_descriptor, start) {
      const operation = start()
      try { return await operation.result } finally { await operation.done }
    },
    publish({ payload }) {
      bytes += Buffer.byteLength(JSON.stringify(payload))
      frames.push(payload)
    },
  }
  const operation = createExchangeRunner(execution, host, { sessionId: 'session-' + runId, runId }).call({})
  const last = () => frames.at(-1).exchanges.at(-1)
  return {
    frames, controller, send, result, done, operation, last, bytes: () => bytes,
    finish(response) {
      result.resolve({ exchangeId: 'e', response, records: [] })
      done.resolve()
      return operation
    },
  }
}

const samples = {
  'chat-completions': {
    event: text => chat({ content: text }),
    read: block => block.text,
  },
  responses: {
    event: delta => ({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta }),
    read: block => block.content[0].text,
  },
  'anthropic-messages': {
    start: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    event: text => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
    read: block => block.text,
  },
  'gemini-interactions': {
    start: { event_type: 'step.start', index: 0, step: { type: 'model_output', content: [] } },
    event: text => ({ event_type: 'step.delta', index: 0, delta: { type: 'text', text } }),
    read: block => block.content[0].text,
  },
}

for (const [protocolId, sample] of Object.entries(samples)) {
  test(protocolId + ' publishes the first text immediately, then batches until the fixed deadline', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const run = startRun(protocolId)
    if (sample.start) run.send(sample.start)
    const text = () => sample.read(run.last().blocks[0])
    run.send(sample.event('A'))
    assert.equal(text(), 'A')
    run.send({ ...sample.event('B'), signature: 'private-signature' })
    t.mock.timers.tick(49)
    run.send(sample.event('C'))
    assert.equal(text(), 'A')
    t.mock.timers.tick(1)
    assert.equal(text(), 'ABC')
    assert.doesNotMatch(JSON.stringify(run.frames), /private-signature/)
    await run.finish({})
    assert.equal(getEventListeners(run.controller.signal, 'abort').length, 0)
  })
}

test('reasoning, body, tools, usage and terminal corrections keep protocol order', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const run = startRun('chat-completions')
  run.send(chat({ reasoning_content: 'A' }))
  run.send(chat({ reasoning_content: 'B' }))
  t.mock.timers.tick(99)
  assert.equal(run.last().blocks[0].text, 'A')
  t.mock.timers.tick(1)
  assert.equal(run.last().blocks[0].text, 'AB')
  run.send(chat({ reasoning_content: 'C' }))
  run.send(chat({ content: '1' }))
  assert.deepEqual(run.last().blocks.map(block => block.text), ['ABC', '1'])
  run.send(chat({ content: '2' }))
  run.send(chat({ tool_calls: [{ index: 0, id: 'request', function: { name: 'read', arguments: '{}' } }] }))
  assert.equal(run.last().blocks[1].text, '12')
  assert.equal(run.last().blocks[2].requestId, 'request')
  run.send({ choices: [{ delta: { content: '3' }, finish_reason: 'tool_calls' }], usage: { completion_tokens: 123 } })
  assert.equal(run.last().blocks[1].text, '123')
  assert.equal(run.last().nativeState.finishReason, 'tool_calls')
  assert.equal(run.last().usage.outputTokens, 123)
  await run.finish(answer('corrected'))
  assert.equal(run.last().blocks[0].text, 'corrected')
  const count = run.frames.length
  t.mock.timers.tick(1000)
  assert.equal(run.frames.length, count)
})

test('Gemini thought chunks remain distinct, and Responses done can replace pending text', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gemini = startRun('gemini-interactions')
  gemini.send({ event_type: 'step.start', index: 1, step: { type: 'thought', summary: [] } })
  for (const text of ['A', 'B', 'C']) gemini.send({ event_type: 'step.delta', index: 1,
    delta: { type: 'thought_summary', content: { type: 'text', text } } })
  t.mock.timers.tick(100)
  assert.deepEqual(gemini.last().blocks[0].summary.map(part => part.text), ['A', 'B', 'C'])
  await gemini.finish({})
  const run = startRun('responses')
  for (const delta of ['A', 'B', 'C']) run.send({ type: 'response.reasoning_summary_text.delta', output_index: 1, summary_index: 0, delta })
  run.send({ type: 'response.reasoning_summary_text.done', output_index: 1, summary_index: 0, text: 'corrected' })
  t.mock.timers.tick(100)
  assert.equal(run.last().blocks[0].summary[0].text, 'corrected')
  await run.finish({})
})

test('a pending timer cannot overwrite the final response or outlive cancellation or failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const outcome of ['success', 'error', 'abort']) {
    const run = startRun('chat-completions')
    run.send(chat({ content: 'A' }))
    run.send(chat({ content: 'B' }))
    if (outcome === 'success') await run.finish(answer('final'))
    else {
      if (outcome === 'abort') run.controller.abort()
      run.result.reject(new Error(outcome))
      let settled = false
      const failure = assert.rejects(run.operation, new RegExp(outcome)).then(() => { settled = true })
      await Promise.resolve()
      if (outcome === 'abort') {
        t.mock.timers.tick(1000)
        assert.equal(run.last().blocks[0].text, 'A')
      }
      assert.equal(settled, false)
      run.done.resolve()
      await failure
    }
    assert.equal(getEventListeners(run.controller.signal, 'abort').length, 0)
    const count = run.frames.length
    run.send(chat({ content: 'late' }))
    t.mock.timers.tick(1000)
    assert.equal(run.frames.length, count)
    assert.equal(run.last().blocks[0].text, { success: 'final', error: 'AB', abort: 'A' }[outcome])
  }
})

test('large pending text flushes at the size bound even when the timer cannot run', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const run = startRun('anthropic-messages')
  run.send({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })
  const delta = thinking => ({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking } })
  run.send(delta('first'))
  const count = run.frames.length
  run.send(delta('a'.repeat(8_000)))
  assert.equal(run.frames.length, count)
  run.send(delta('b'.repeat(8_000)))
  assert.equal(run.frames.length, count + 1)
  assert.ok(run.last().blocks.at(-1).text.endsWith('bbbb'))
  assert.ok(decodeProtocolView(run.frames.at(-1)))
  await run.finish({})
})

test('four concurrent 100k-character bursts publish bounded decodable snapshots with independent tails', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const runs = Array.from({ length: 4 }, (_, i) => startRun('chat-completions', String(i)))
  const chunks = runs.map((_, i) => String(i) + '正在分析文档和代码')
  for (let n = 0; n < 10_000; n++) {
    for (const [i, run] of runs.entries()) run.send(chat({ reasoning_content: chunks[i] }))
  }
  t.mock.timers.tick(100)
  for (const [i, run] of runs.entries()) {
    assert.ok(run.frames.length > 2 && run.frames.length < 50)
    assert.ok(run.bytes() < 2 * 1024 * 1024)
    const tail = run.last().blocks.at(-1)
    assert.equal(tail.text.slice(-100), chunks[i].repeat(10))
    assert.equal(tail.textOffset + tail.text.length, 100_000)
    for (const [index, frame] of run.frames.entries()) {
      assert.equal(frame.runId, String(i))
      assert.equal(frame.viewRevision, index + 1)
      assert.ok(decodeProtocolView(frame))
      assert.ok(Buffer.byteLength(JSON.stringify(frame.exchanges)) <= 48 * 1024)
    }
    await run.finish(answer('done'))
  }
})
