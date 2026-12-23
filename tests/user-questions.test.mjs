import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pendingQuestion, isQuestionTool } from '../packages/app-harness/dist/web/user-questions.js'
import { toolTrace } from '../packages/app-harness/dist/web/tool-trace.js'
import { conversationClient } from '../packages/app-harness/dist/cli/conversations.js'
import { allowedProxyPath } from '../packages/app-harness/dist/client/gateway.js'
import { chosenAnswer, questionPrompt, questionText } from '../packages/app-harness/dist/tui/run.js'
import { prepareRunQuestions, validateQuestionAnswer, withQuestionTools } from '../packages/app-harness/dist/core/run/questions.js'

const asked = (requestId, args, extra = {}) => ({ seq: 1, at: '2026-12-20T00:00:00.000Z', kind: 'tool-started', requestId, name: 'ask_user', arguments: args, ...extra })
const run = (id, status = 'running') => ({ id, sessionId: 's', status, revision: 1, input: 'x', history: { kind: 'tree', parentNodeId: null } })

test('the waiting question comes only from a running built-in ask_user call', () => {
  const events = new Map([['one', [asked('q1', { question: ' Which? ', options: ['A', '', 'B', 3] })]]])
  assert.deepEqual(pendingQuestion([run('one')], events), { runId: 'one', requestId: 'q1', question: 'Which?', options: ['A', 'B'] })
  assert.equal(pendingQuestion([run('one', 'cancelling')], events), undefined)
  const answered = new Map([['one', [asked('q1', { question: 'Which?' }), { seq: 2, at: '2026-12-20T00:00:01.000Z', kind: 'tool-observed', requestId: 'q1', name: 'ask_user', result: { answer: 'A' } }]]])
  assert.equal(pendingQuestion([run('one')], answered), undefined)
  const bound = new Map([['one', [asked('q1', { question: 'Which?' }, { environmentTool: { environmentId: 'mcp', targetId: 't', toolId: 'ask_user', version: '1' } })]]])
  assert.equal(pendingQuestion([run('one')], bound), undefined, 'an MCP tool of the same name is not answered here')
  const two = new Map([['one', [asked('q1', { question: 'First?' })]], ['two', [asked('q2', { question: 'Second?' })]]])
  assert.equal(pendingQuestion([run('one'), run('two')], two, 'two').requestId, 'q2')
  assert.equal(isQuestionTool({ name: 'ask_user' }), true)
  assert.equal(isQuestionTool({ name: 'ask_user', environmentTool: {} }), false)
})

test('late observations and failures cannot resolve a different question with the same model ID', () => {
  const first = asked('reused', { question: 'Database?' }, { operationId: 'op-1' })
  const observed = { kind: 'tool-observed', requestId: 'reused', name: 'ask_user', operationId: 'op-1', result: { answer: 'SQLite' } }
  const second = asked('reused', { question: 'Region?' }, { operationId: 'op-2' })
  const events = [first, observed, second, observed, { ...observed, kind: 'tool-failed', category: 'tool-cancelled' }]
  const current = items => pendingQuestion([run('r')], new Map([['r', items]]))
  assert.deepEqual(current(events), { runId: 'r', requestId: 'reused', operationId: 'op-2', question: 'Region?', options: [] })
  assert.deepEqual(toolTrace(run('r'), events).map(call => [call.operationId, call.state]), [['op-1', 'completed'], ['op-2', 'running']])
  assert.equal(current([...events, { ...observed, operationId: 'op-2' }]), undefined)
  const legacy = asked('reused', { question: 'Database?' })
  assert.equal(current([legacy, observed]), undefined, 'an old start may be settled after an upgrade')
  const old = current([legacy, { ...observed, operationId: undefined }, asked('reused', { question: 'Region?' })])
  assert.equal(old.legacyAmbiguous, true)
})

test('the client gateway forwards only the exact answer routes', () => {
  assert.equal(allowedProxyPath('POST', '/runs/run-1/questions/answer'), true)
  assert.equal(allowedProxyPath('GET', '/runs/run-1/questions/answer'), false)
  assert.equal(allowedProxyPath('POST', '/runs/run-1/questions/answer/extra'), false)
  assert.equal(allowedProxyPath('POST', '/runs/run-1/questions/%2F/answer'), false)
  assert.equal(allowedProxyPath('POST', '/runs/run-1/questions/%5C/answer'), false)
  assert.equal(allowedProxyPath('POST', '/runs/run-1/questions/call-1/answer'), true)
  assert.equal(allowedProxyPath('GET', '/runs/run-1/questions/call-1/answer'), false)
  assert.equal(allowedProxyPath('POST', '/runs/run-1/questions/call-1/answer/extra'), false)
  assert.equal(allowedProxyPath('POST', '/runs/run-1/questions/%2e%2e/answer'), false)
})

test('CLI chooses the answer route from the question and verifies the operation in the receipt', async () => {
  const requests = []
  const client = conversationClient({ async request(path, body) {
    requests.push([path, body])
    return { ...body, requestId: body.operationId ? '../地区' : 'legacy', operationId: body.operationId && 'op/2' }
  } })
  const legacy = questionPrompt(asked('legacy', { question: 'Database?' }))
  const current = questionPrompt(asked('../地区', { question: 'Region?' }, { operationId: 'op/2' }))
  assert.equal(await client.answer(run('r'), legacy, 'SQLite'), 'SQLite')
  assert.equal(await client.answer(run('r'), current, '东京'), '东京')
  assert.deepEqual(requests, [
    ['/api/v1/apps/agent/runs/r/questions/legacy/answer', { answer: 'SQLite' }],
    ['/api/v1/apps/agent/runs/r/questions/answer', { operationId: 'op/2', answer: '东京' }],
  ])
  await assert.rejects(client.answer(run('r'), { ...current, operationId: 'other' }, '东京'), { code: 'invalid-response' })
  assert.equal(requests.length, 3, 'an inconsistent reply is never retried on the legacy route')
})

test('the terminal prints a waiting question and maps option numbers to their text', () => {
  const prompt = questionPrompt(asked('q', { question: 'Deploy now?', options: ['Yes', 'Later'] }))
  assert.deepEqual(prompt, { requestId: 'q', question: 'Deploy now?', options: ['Yes', 'Later'] })
  assert.equal(questionText(prompt), '? Deploy now?\n  1. Yes\n  2. Later\n  Type an answer, or a number to choose an option.')
  assert.equal(chosenAnswer(' 2 ', prompt.options), 'Later')
  assert.equal(chosenAnswer('3', prompt.options), '3')
  assert.equal(chosenAnswer('//1', prompt.options), '/1')
  assert.equal(chosenAnswer('Tomorrow', prompt.options), 'Tomorrow')
  assert.equal(questionPrompt({ ...asked('q', { question: 'x' }), environmentTool: { environmentId: 'mcp' } }), undefined)
  assert.equal(questionPrompt({ ...asked('q', { question: 'x' }), kind: 'tool-observed' }), undefined)
})

test('ask_user is offered only when requested, supported and free of name or limit conflicts', () => {
  const tool = name => ({ name, parameters: { type: 'object' } })
  assert.deepEqual(prepareRunQuestions(true, [tool('read_file')], true), { version: 1 })
  assert.equal(prepareRunQuestions(false, [], true), undefined)
  assert.equal(prepareRunQuestions(true, [], false), undefined)
  assert.equal(prepareRunQuestions(true, [tool('ask_user')], true), undefined, 'an environment keeps its own tool name')
  assert.equal(prepareRunQuestions(true, Array.from({ length: 256 }, (_, index) => tool(`t${index}`)), true), undefined)
  const input = { schemaVersion: 3, raw: '', text: '', images: [], files: [], template: null, questions: { version: 1 } }
  assert.deepEqual(withQuestionTools([tool('a')], input).map(item => item.name), ['a', 'ask_user'])
  assert.deepEqual(withQuestionTools([tool('a')], { ...input, questions: undefined }).map(item => item.name), ['a'])
  assert.throws(() => withQuestionTools([tool('ask_user')], input), { category: 'invalid-tool-request' })
  assert.equal(validateQuestionAnswer('  yes  '), 'yes')
  for (const value of ['', '   ', 'a\0b', 'x'.repeat(16_385), 7]) assert.throws(() => validateQuestionAnswer(value), TypeError)
})
