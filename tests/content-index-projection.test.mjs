import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeRecordContent, projectRecordContent } from '../packages/app-harness/dist/core/protocol-agents/content-index.js'
import { describeContent, planContent } from '../packages/app-harness/dist/core/view/content.js'
import { projectNativeExchange } from '../packages/app-harness/dist/core/protocol-agents/projection.js'

const text = 'private-content-marker', name = 'exec_command'
const samples = {
  'chat-completions': { choices: [{ finish_reason: 'tool_calls', message: { reasoning_content: text, content: '   ',
    tool_calls: [{ id: 'request', function: { name, arguments: text } }] } }] },
  responses: { status: 'completed', output: [{ type: 'reasoning', summary: [{ text }], encrypted_content: text },
    { type: 'message', content: [] }, { type: 'function_call', name, arguments: text, call_id: 'request' }] },
  'anthropic-messages': { stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: text, signature: text },
    { type: 'text', text: '  ' }, { type: 'tool_use', name, id: 'request', input: { text } }] },
  'gemini-interactions': { status: 'requires_action', steps: [{ type: 'thought', summary: [{ text }], signature: text },
    { type: 'model_output', content: [] }, { type: 'function_call', name, id: 'request', arguments: { text } }] },
}

test('Steer makes earlier final answers part of the process in full and indexed projections', () => {
  for (const kind of ['message', 'final']) {
    const rows = [{ kind: 'tools', exchangeId: 'e1' }, { kind, exchangeId: 'e2' },
      { kind, exchangeId: 'e3', result: true }, { kind, exchangeId: 'e3', result: true }]
    assert.equal(planContent(rows, true).answer, 2)
    assert.equal(planContent(rows, true, true).answer, 2)
    assert.equal(planContent(rows, false).answer, -1)
    assert.equal(planContent([...rows, { kind: 'protected', exchangeId: 'e4' }], true).answer, -1)
  }
})

test('four protocols retain only public structure and stable positions before response slicing', () => {
  for (const [protocol, payload] of Object.entries(samples)) {
    const stored = projectRecordContent(protocol, payload, false)
    assert.deepEqual(stored.blocks.map(block => block.kind), ['reasoning', 'hidden', 'tools'], protocol)
    assert.equal(stored.boundary, false)
    assert.equal(stored.blocks[2].name, name)
    assert.equal(stored.blocks[2].requestId, 'request')
    assert.deepEqual(decodeRecordContent(JSON.parse(JSON.stringify(stored))), stored)
    assert.deepEqual(describeContent(projectNativeExchange(protocol, payload), 'provisional'), stored)
    assert.ok(!JSON.stringify(stored).includes(text))
    assert.equal(projectRecordContent(protocol, payload, true).boundary, true)
  }
  const thought = { type: 'reasoning', summary: Array.from({ length: 130 }, () => ({ text })) }
  const content = projectRecordContent('responses', { output: [thought] }, false)
  assert.deepEqual(content.blocks, [{ id: 'item-0', kind: 'reasoning', sub: 129 }])
})

test('the index protects nonlocal tools, questions, refusals, unknown phases and content with references', () => {
  const output = [
    { type: 'function_call', name: 'ask_user' }, { type: 'web_search_call' },
    { type: 'message', content: [{ type: 'refusal', refusal: text }] },
    { type: 'message', phase: 'x', content: [] }, { type: 'unsupported' },
    { type: 'message', content: [{ type: 'output_text', text: '', annotations: [{ url: 'https://example.com/' }] }] },
    ...['commentary', 'final_answer'].map(phase => ({ type: 'message', phase, content: [{ type: 'output_text', text }] })),
  ]
  const index = projectRecordContent('responses', { output }, false)
  assert.deepEqual(index.blocks.map(block => block.kind), [...Array(6).fill('protected'), 'commentary', 'final'])
  const gemini = projectNativeExchange('gemini-interactions', { steps: [{ type: 'thought', summary: [] }] })
  assert.equal(describeContent(gemini).blocks[0].kind, 'hidden')
  assert.equal(describeContent(gemini, 'provisional').blocks[0].kind, 'reasoning')
  for (const [protocol, payload] of [
    ['responses', { status: 'completed', error: { code: 'unknown' } }],
    ['chat-completions', { choices: [{ finish_reason: 'tool_calls', message: {} }] }],
    ['anthropic-messages', { stop_reason: 'max_tokens' }],
    ['gemini-interactions', { status: 'completed', stage: 'working' }],
  ]) assert.equal(projectRecordContent(protocol, payload, false).boundary, true)
})

test('malformed, conflicting or unbounded index identities do not become authoritative', () => {
  const index = projectRecordContent('responses', samples.responses, false)
  const call = index.blocks[2]
  for (const changes of [{ id: '' }, { id: 'x'.repeat(513) }, { sub: -1 }, { sub: 1 }, { name: 'ask_user' },
    { kind: 'reasoning' }, { requestId: null }, { name: 'x'.repeat(257) }, { kind: 'unknown' }]) {
    assert.equal(decodeRecordContent({ ...index, blocks: [{ ...call, ...changes }] }), undefined)
  }
  assert.equal(decodeRecordContent({ ...index, boundary: 0 }), undefined)
  assert.equal(decodeRecordContent({ ...index, blocks: [call, call] }), undefined)
  const choice = { index: 1, message: { content: 'text' } }
  assert.throws(() => projectRecordContent('chat-completions', { choices: [choice, choice] }, false), /Invalid content index/)
  assert.deepEqual(decodeRecordContent({ ...index, blocks: [{ ...call, arguments: text }], extra: text }),
    { blocks: [call], boundary: false })
})

test('indexed projection protects questions and diagnostics, and never folds a failed Run as a success', async () => {
  const { projectActivityOverview } = await import('../packages/app-harness/dist/core/protocol-agents/activity-overview.js')
  const run = { id: 'task', sessionId: 's', revision: 12, status: 'completed', protocolBinding: { protocolId: 'responses' } }
  const call = (name, call_id) => ({ type: 'function_call', name, call_id, arguments: '{}' })
  const message = (phase, text) => ({ type: 'message', phase, content: [{ type: 'output_text', text }] })
  const thought = { type: 'reasoning', summary: Array.from({ length: 130 }, () => ({ text: 'thought' })) }
  const rows = [[thought, call('exec_command', 'a')], [message('commentary', 'working')], [call('ask_user', 'q')],
    [call('read_file', 'b')], [message('final_answer', 'answer')]].map((output, i) => ({
    seq: i + 1, exchangeId: 'e' + i, kind: 'response', payload: { status: 'completed', output },
  }))
  const project = (list, status) => projectActivityOverview({ ...run, status }, list.map(row => ({
    seq: row.seq, exchangeId: row.exchangeId, result: row.seq === 5,
    content: projectRecordContent('responses', row.payload, row.kind === 'diagnostic'),
  })), async seq => ({ records: [list.find(row => row.seq === seq)], more: false }), new AbortController().signal)
  const safe = rows.filter(row => row.seq !== 3)
  const whole = await project(safe, 'completed')
  assert.deepEqual(whole.segments.map(segment => segment.kind), ['process', 'content'])
  assert.equal(whole.segments[0].whole, true)
  assert.equal(whole.segments[0].reasoning, 1)
  assert.equal(whole.segments[0].first.sub, 129)
  assert.doesNotMatch(JSON.stringify(whole), /working|thought/)
  const question = await project(rows, 'completed')
  assert.deepEqual(question.segments.map(segment => segment.kind), ['process', 'content', 'content', 'process', 'content'])
  assert.equal(question.segments[2].page.snapshot.exchanges[0].blocks[0].name, 'ask_user')
  const diagnostic = await project(rows.map(row => row.seq === 3 ? { ...row, kind: 'diagnostic' } : row), 'completed')
  assert.equal(diagnostic.segments[2].page.snapshot.exchanges[0].nativeState.diagnostic, true)
  for (const status of ['failed', 'cancelled', 'interrupted', 'running']) {
    const partial = await project(safe, status)
    assert.deepEqual(partial.segments.map(segment => segment.kind), ['process', 'content', 'process', 'content'])
    assert.equal(partial.segments[0].whole, undefined)
    assert.equal(partial.segments[1].page.snapshot.exchanges[0].blocks[0].content[0].text, 'working')
  }
})

test('stage coordinates preserve adjacent commentary, the final answer and reasoning-only spans in one response', async () => {
  const { projectActivityOverview } = await import('../packages/app-harness/dist/core/protocol-agents/activity-overview.js')
  const run = { id: 'task', sessionId: 's', revision: 7, status: 'completed', protocolBinding: { protocolId: 'responses' } }
  const message = (phase, text) => ({ type: 'message', phase, content: [{ type: 'output_text', text }] })
  const record = { seq: 1, exchangeId: 'first', kind: 'response', payload: { status: 'completed', output: [
    { type: 'reasoning', summary: [{ text: 'private' }] },
    message('commentary', 'first update'),
    { type: 'function_call', name: 'read_file', call_id: 'a', arguments: '{}' },
    message('commentary', 'last update'),
    message('final_answer', 'answer'),
  ] } }
  const index = [{ ...record, result: true, content: projectRecordContent('responses', record.payload, false) }]
  const project = (query, status = 'completed') => projectActivityOverview({ ...run, status }, index,
    async () => ({ records: [record] }), new AbortController().signal, query)
  const overview = await project()
  assert.equal(overview.segments[0].last.block, 3)
  assert.doesNotMatch(JSON.stringify(overview), /private|update/)
  const page = await project({ stages: true })
  assert.deepEqual(page.segments.map(item => item.kind === 'content'
    ? item.page.snapshot.exchanges[0].blocks[0].content[0].text
    : [item.first.block, item.last.block, item.callStart, item.callCount, item.reasoning]),
    [[0, 0, 0, 0, 1], 'first update', [2, 2, 0, 1, 0], 'last update'])
  assert.doesNotMatch(JSON.stringify(page), /private|answer|arguments/)
  assert.equal(await project({ stages: true }, 'failed'), undefined)
  const abort = new AbortController()
  await assert.rejects(projectActivityOverview(run, index, async () => {
    abort.abort()
    return { records: [record] }
  }, abort.signal, { stages: true }), { name: 'AbortError' })
})

test('dense live progress prepends complete stages without gaps, including at the byte budget', async () => {
  const { projectActivityOverview } = await import('../packages/app-harness/dist/core/protocol-agents/activity-overview.js')
  const run = { id: 'task', sessionId: 's', revision: 9, status: 'running', protocolBinding: { protocolId: 'chat-completions' } }
  const records = Array.from({ length: 72 }, (_, i) => {
    const content = 'progress-' + i + (i >= 60 ? 'x'.repeat(64_000) : '')
    return { seq: i + 1, exchangeId: 'live-' + i, kind: 'response', payload: {
      choices: [{ finish_reason: 'tool_calls', message: { content, tool_calls: [
        { id: 'call-' + i, type: 'function', function: { name: 'bash', arguments: '{}' } },
      ] } }],
    } }
  })
  const index = records.map(row => ({ seq: row.seq, exchangeId: row.exchangeId, result: false,
    content: projectRecordContent('chat-completions', row.payload, false) }))
  const pages = []
  let before
  do {
    let reads = 0
    const page = await projectActivityOverview(run, index, async seq => {
      reads++
      return { records: [records[seq - 1]] }
    }, new AbortController().signal, { before })
    assert.ok(reads <= 32)
    assert.ok(Buffer.byteLength(JSON.stringify(page.segments)) <= 512 * 1024)
    assert.equal((page.older ?? 0) + page.segments.length, before ?? 144)
    pages.unshift(...page.segments)
    before = page.older
  } while (before)
  assert.deepEqual(pages.map(item => item.kind === 'content' ? item.page.snapshot.exchanges[0].id : item.calls[0].requestId),
    records.flatMap((record, i) => [record.exchangeId, 'call-' + i]))
})
