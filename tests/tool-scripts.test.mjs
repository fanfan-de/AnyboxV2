import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fork } from 'node:child_process'
import { scriptProcesses } from './helpers/script-processes.mjs'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:http'
import sharp from 'sharp'
import { getToolById } from '@anybox/computer-tools/contracts'
import { computerToolResultSchema } from '@anybox/computer-tools/adapters'
import { createNotesEnvironment } from '../examples/tool-environments/notes/environment.mjs'
import { nativeAnswer, nativeHarness, nativeProtocolIds } from './helpers/native-harness.mjs'
import { openComputerWorker } from '../packages/app-harness/dist/core/computer/worker-server.js'
import { inheritPortableScriptResults, inheritScriptResults, prepareRunScripts, scriptCallOperationId, scriptCallRequestId, scriptContext, scriptResults, scriptTool, scriptTools,
  withScriptTools } from '../packages/app-harness/dist/core/run/scripts.js'
import { withRunTools } from '../packages/app-harness/dist/core/run/builtin-tools.js'
import { describeResultSchema, describeToolResults } from '../packages/app-harness/dist/core/tool-environments/results.js'
import { normalizeTools } from '../packages/mcp-environment/dist/contracts.js'

/** One model reply that calls tools, in each protocol's native shape. */
function toolCalls(protocolId, calls) {
  if (protocolId === 'responses') return { status: 'completed', output: calls.map(({ id, name, arguments: args }) =>
    ({ type: 'function_call', id: `item-${id}`, call_id: id, name, arguments: JSON.stringify(args), status: 'completed' })) }
  if (protocolId === 'anthropic-messages') return { type: 'message', role: 'assistant', stop_reason: 'tool_use',
    content: calls.map(({ id, name, arguments: input }) => ({ type: 'tool_use', id, name, input })) }
  if (protocolId === 'gemini-interactions') return { status: 'requires_action',
    steps: calls.map(({ id, name, arguments: args }) => ({ type: 'function_call', id, name, arguments: args })) }
  return { choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: '',
    tool_calls: calls.map(({ id, name, arguments: args }) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })) } }] }
}
const script = (protocolId, id, code) => toolCalls(protocolId, [{ id, name: scriptTool.name, arguments: { code } }])

/** The tool results a request carries back to the model, parsed. */
function toolResults(protocolId, request) {
  if (protocolId === 'responses') return request.input.filter(item => item.type === 'function_call_output').map(item => ({ id: item.call_id, value: JSON.parse(item.output) }))
  if (protocolId === 'anthropic-messages') return request.messages.flatMap(message => Array.isArray(message.content)
    ? message.content.filter(item => item.type === 'tool_result').map(item => ({ id: item.tool_use_id, value: JSON.parse(item.content) })) : [])
  if (protocolId === 'gemini-interactions') return request.input.filter(item => item.type === 'function_result')
    .map(item => ({ id: item.call_id, value: JSON.parse(item.result.map(block => block.text ?? '').join('')) }))
  return request.messages.filter(message => message.role === 'tool').map(message => ({ id: message.tool_call_id, value: JSON.parse(message.content) }))
}
const declaredNames = request => (request.tools ?? []).map(tool => tool.function?.name ?? tool.name)
const announcement = 'Result shapes for run_tool_script programs'
const occurrences = (value, text) => JSON.stringify(value).split(text).length - 1
const toolOperations = (f, runId) => f.root.get('local-storage').read(reader =>
  reader.all("SELECT id, status FROM harness_run_operations WHERE run_id = ? AND kind = 'tool' ORDER BY rowid", [runId]))
/** Script processes are direct children of this process, started under the permission model. */

async function until(check, message) {
  for (let attempt = 0; attempt < 1_000; attempt++) {
    const value = await check()
    if (value) return value
    await delay(10)
  }
  assert.fail(message)
}
async function fixture(t, state, options) {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-tool-scripts-'))
  const f = await nativeHarness(directory, state, { scripts: true, ...options })
  t.after(async () => { try { await f.close() } finally { rmSync(directory, { recursive: true, force: true }) } })
  return { ...f, directory }
}

for (const protocolId of nativeProtocolIds) test(`${protocolId}: a program composes the Run's tools and only what it returns reaches the model`, async t => {
  const code = [
    "const first = await tools.bash({ command: 'printf %s $((6*7))$((6*7))' })",
    "const second = await tools.bash({ command: 'printf B; exit 3' })",
    "console.log('codes', first.exitCode, second.exitCode)",
    'return { length: first.stdout.length, code: second.exitCode }',
  ].join('\n')
  const state = { responses: [script(protocolId, 'script', code), nativeAnswer(protocolId, 'composed'), nativeAnswer(protocolId, 'again'), nativeAnswer(protocolId, 'switched')] }
  const f = await fixture(t, state, { protocolId, models: [{ id: 'default' }, { id: 'other' }] })
  const session = await f.createSession('default')
  const run = await f.run(session.id, null, 'Compose two commands')

  // The tool follows every other declaration, and the first turn says what the tools return.
  assert.deepEqual(declaredNames(state.requests[0]), ['apply_patch', 'bash', scriptTool.name])
  assert.equal(occurrences(state.requests[0], announcement), 1)
  assert.match(JSON.stringify(state.requests[0]), /bash: \{ exitCode: number \| null, signal: string \| null, stdout: string, stderr: string, truncated: boolean \}/)
  assert.equal(run.nativeInput.scripts.version, 1)
  assert.equal(run.nativeInput.scripts.engine.node, process.versions.node)
  assert.match(run.nativeInput.scripts.results.text, /^Result shapes for run_tool_script programs/)

  // The model receives the returned value, the console output and the names of the calls; never an intermediate result.
  assert.deepEqual(toolResults(protocolId, state.requests[1]), [{ id: 'script', value: { value: { length: 4, code: 3 }, logs: ['codes 0 3'], calls: ['bash', 'bash'] } }])
  assert.equal(occurrences(state.requests, '4242'), 0)

  // Each call of the program is registered and observed on its own, under the script call, before the script call itself is observed.
  const events = await f.harness.getRunEvents(run.id)
  assert.deepEqual(events.filter(event => event.kind === 'tool-started').map(event => [event.call.id, event.call.name, event.parentRequestId]),
    [['script', scriptTool.name, undefined], ['script:call:0', 'bash', 'script'], ['script:call:1', 'bash', 'script']])
  assert.deepEqual(events.filter(event => event.kind === 'tool-observed').map(event => [event.requestId, event.name, event.result.stdout]),
    [['script:call:0', 'bash', '4242'], ['script:call:1', 'bash', 'B'], ['script', scriptTool.name, undefined]])
  const operations = await toolOperations(f, run.id)
  assert.deepEqual(operations.map(row => row.status), ['value', 'value', 'value'])
  assert.deepEqual(operations.slice(1).map(row => row.id), [`${operations[0].id}:call:0`, `${operations[0].id}:call:1`])
  assert.deepEqual(scriptProcesses(), [])

  // A Run that continues this context does not repeat the result shapes; the context still carries them once.
  const next = await f.run(session.id, run.resultNodeId, 'Again')
  assert.deepEqual(next.nativeInput.scripts.results, { digest: run.nativeInput.scripts.results.digest })
  assert.deepEqual(next.nativeInput.scripts.engine, run.nativeInput.scripts.engine)
  assert.equal(occurrences(state.requests[2], announcement), 1)
  assert.deepEqual(declaredNames(state.requests[2]), ['apply_patch', 'bash', scriptTool.name])

  // A context rebuilt for another model shows the first turn again, result shapes included, so they are not sent a second time.
  const switched = await f.run(session.id, next.resultNodeId, 'Switch', { modelId: 'other' })
  assert.deepEqual(switched.nativeInput.scripts.results, { digest: run.nativeInput.scripts.results.digest })
  assert.equal(occurrences(state.requests[3], announcement), 1)
})

test('Steer keeps an admitted script and its nested calls intact but skips the next top-level tool', async t => {
  const protocolId = 'chat-completions'
  const code = "return (await tools.bash({ command: 'printf observed' })).stdout"
  const state = { responses: [toolCalls(protocolId, [
    { id: 'script', name: scriptTool.name, arguments: { code } },
    { id: 'next', name: 'bash', arguments: { command: 'printf unexpected' } },
  ]), nativeAnswer(protocolId, 'done')] }
  const f = await fixture(t, state), session = await f.createSession('default')
  const records = f.root.get('harness.session-runs'), start = records.startOperation.bind(records)
  records.startOperation = async (id, operation, ...args) => {
    const accepted = await start(id, operation, ...args)
    if (operation.tool?.name === scriptTool.name) {
      await f.harness.submitInbox(session.id, { delivery: 'steer', runId: id, input: 'change direction', idempotencyKey: 'steer' })
    }
    return accepted
  }
  const run = await f.run(session.id, null, 'Run a program')
  const events = await f.harness.getRunEvents(run.id)
  assert.deepEqual(events.filter(event => event.kind === 'tool-started').map(event => event.call.id), ['script', 'script:call:0'])
  assert.deepEqual(events.filter(event => event.kind === 'tool-skipped').map(event => event.call.id), ['next'])
  const [observed, skipped] = toolResults(protocolId, state.requests[1])
  assert.equal(observed.value.value, 'observed')
  assert.equal(skipped.value.error.executed, false)
  assert.deepEqual(scriptProcesses(), [])
  assert.deepEqual(state.requests[1].messages.at(-1), { role: 'user', content: 'change direction' })
})

test('a Run that starts from a summary is told the result shapes again: the summary replaced the turn that carried them', async t => {
  const state = { responses: [], summaries: 0 }
  state.route = async body => {
    if (!JSON.stringify(body).includes('You are compacting a conversation')) return undefined
    state.summaries++
    return nativeAnswer('chat-completions', 'The first exchange, summarized.')
  }
  // Soft threshold 7,500 tokens: the first Run reports 8,000 and is summarized in the background.
  const f = await fixture(t, state, { models: [{ id: 'default', context: 10_000 }] })
  const session = await f.createSession()
  state.responses.push(nativeAnswer('chat-completions', 'first answer', 8_000))
  const first = await f.run(session.id, null, 'first question')
  await until(async () => (await f.compaction.status(session.id, first.resultNodeId)).state === 'completed', 'the summary was not generated')
  assert.equal(state.summaries, 1)

  state.responses.push(nativeAnswer('chat-completions', 'second answer', 300))
  const second = await f.run(session.id, first.resultNodeId, 'second question')
  assert.ok(second.compactionId)
  const boundary = state.requests.at(-1)
  assert.equal(JSON.stringify(boundary).includes('first question'), false)
  assert.equal(occurrences(boundary, announcement), 1)
  assert.equal(second.nativeInput.scripts.results.text, first.nativeInput.scripts.results.text)

  // The Run after the boundary continues its context and is not told a second time.
  state.responses.push(nativeAnswer('chat-completions', 'third answer', 400))
  const third = await f.run(session.id, second.resultNodeId, 'third question')
  assert.deepEqual(third.nativeInput.scripts.results, { digest: first.nativeInput.scripts.results.digest })
  assert.equal(occurrences(state.requests.at(-1), announcement), 1)
})

test('a deployment without a script runtime offers no tool and sends no result shapes', async t => {
  const state = { responses: [nativeAnswer('chat-completions', 'plain')] }
  const f = await fixture(t, state, { scripts: false })
  const run = await f.run((await f.createSession()).id, null, 'Plain')
  assert.deepEqual(declaredNames(state.requests[0]), ['apply_patch', 'bash'])
  assert.equal(occurrences(state.requests[0], announcement), 0)
  assert.equal(run.nativeInput.scripts, undefined)
  assert.equal(await f.root.get('harness.scripts').identity(), undefined)
})

test('a failing program, a refused call and an unknown tool are results the model can act on', async t => {
  const refused = "try { await tools.bash({ command: 42 }) } catch (error) { return { caught: error.message, again: (await tools.bash({ command: 'printf ok' })).stdout } }"
  const state = { responses: [
    script('chat-completions', 'throws', "const value = 1\nthrow new Error('boom')"),
    script('chat-completions', 'syntax', 'return ('),
    script('chat-completions', 'refused', refused),
    script('chat-completions', 'names', 'return { names: Object.keys(tools), missing: typeof tools.run_tool_script + typeof tools.ask_user + typeof tools.create_skill }'),
    nativeAnswer('chat-completions', 'done')] }
  // The built-in tools are declared next to the environment's, but a program reaches the environment's only.
  const skills = mkdtempSync(join(tmpdir(), 'anybox-tool-scripts-skills-'))
  t.after(() => rmSync(skills, { recursive: true, force: true }))
  const f = await fixture(t, state, { core: { skillsDirectory: skills } })
  const session = await f.createSession('default')
  const run = await f.run(session.id, null, 'Try things', { questions: true })
  assert.deepEqual(declaredNames(state.requests[0]), ['apply_patch', 'bash', 'create_skill', 'ask_user', scriptTool.name])
  const results = Object.fromEntries(toolResults('chat-completions', state.requests.at(-1)).map(({ id, value }) => [id, value]))
  assert.deepEqual(results.throws, { error: { code: 'script-exception', message: 'Error: boom', line: 2 }, logs: [], calls: [] })
  assert.equal(results.syntax.error.code, 'script-syntax')
  assert.deepEqual(results.refused, { value: { caught: 'The arguments do not match the declared parameters of bash. The tool was not called.', again: 'ok' }, logs: [], calls: ['bash'] })
  assert.deepEqual(results.names, { value: { names: ['apply_patch', 'bash'], missing: 'undefinedundefinedundefined' }, logs: [], calls: [] })
  // The refused call was never registered, and the next call took its number.
  const events = await f.harness.getRunEvents(run.id)
  assert.deepEqual(events.filter(event => event.kind === 'tool-started' && event.parentRequestId).map(event => [event.call.id, event.call.arguments]),
    [['refused:call:0', { command: 'printf ok' }]])
  assert.ok((await toolOperations(f, run.id)).every(row => row.status === 'value'))
})

test('cancelling a Run ends its program, the tool call in flight and the script process before the Run settles', async t => {
  const code = "await tools.bash({ command: 'printf started > marker; sleep 30' })\nreturn 'unreachable'"
  const state = { responses: [script('chat-completions', 'script', code)] }
  const f = await fixture(t, state)
  const session = await f.createSession('default')
  const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Wait', idempotencyKey: 'wait' })
  await until(() => existsSync(join(f.directory, 'marker')), 'the program did not reach its tool call')
  assert.equal(scriptProcesses().length, 1)
  const began = Date.now()
  await f.harness.cancelRun(accepted.id)
  const settled = await f.harness.waitRun(accepted.id)
  assert.equal(settled.status, 'cancelled', JSON.stringify(settled))
  assert.deepEqual(scriptProcesses(), [], 'the script process exited before the Run settled')
  assert.ok(Date.now() - began < 10_000, 'cancellation does not wait for the command to finish')
  assert.equal(state.requests.length, 1, 'nothing is returned to the model')
  // The call in flight and the script call are both recorded as cancelled; neither stays open.
  const events = await f.harness.getRunEvents(accepted.id)
  assert.deepEqual(events.filter(event => event.kind === 'tool-failed').map(event => [event.requestId, event.category]),
    [['script:call:0', 'tool-cancelled'], ['script', 'tool-cancelled']])
  assert.deepEqual((await toolOperations(f, accepted.id)).map(row => row.status), ['error', 'error'])
})

test('a grant revoked while a program runs stops the Run, the call in flight and the script process', async t => {
  const code = [
    "await tools.bash({ command: 'printf 1 > first; while [ ! -f go ]; do sleep 0.05; done' })",
    "await tools.bash({ command: 'printf 2 > second' })",
    "return 'unreachable'",
  ].join('\n')
  const state = { responses: [script('chat-completions', 'script', code)] }
  const f = await fixture(t, state)
  const session = await f.createSession('default')
  const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Revoke', idempotencyKey: 'revoke' })
  await until(() => existsSync(join(f.directory, 'first')), 'the program did not reach its first call')
  const authority = f.root.get('harness.execution-environments'), grants = await authority.get('assistant')
  await authority.set({ agentId: 'assistant', expectedRevision: grants.revision, requestId: 'revoke-all', tools: [] })
  writeFileSync(join(f.directory, 'go'), '')
  const settled = await f.harness.waitRun(accepted.id)
  assert.equal(settled.status, 'failed', JSON.stringify(settled))
  assert.equal(settled.errorCategory, 'dependency-unavailable')
  assert.equal(existsSync(join(f.directory, 'second')), false, 'the program made no further call')
  assert.deepEqual(scriptProcesses(), [])
  assert.deepEqual((await toolOperations(f, accepted.id)).map(row => row.status), ['error', 'error'])
  assert.equal(state.requests.length, 1)
})

test('a failure below a tool ends the program and the Run exactly as it would for a call of the model', async t => {
  let calls = 0
  // A provider with one working tool and one whose call times out.
  const descriptor = name => ({ toolId: `faulty.${name}`, version: '1', definition: { name: `faulty_${name}`, description: name,
    parameters: { type: 'object', properties: {}, additionalProperties: false } } })
  const faulty = { environmentId: 'faulty', version: '1', tools: [descriptor('ok'), descriptor('break')], resourceId: 'fixture',
    openScope() {
      return { hasResources: () => false, async cancel() {}, close: () => ({ result: Promise.resolve({ closed: true }), done: Promise.resolve(), cancel() {} }),
        execute(request) {
          // The call ended and is known to have ended; only its result is a failure.
          if (request.toolId === 'faulty.break') {
            const result = Promise.reject(Object.assign(new Error('timed out'), { category: 'timeout' }))
            void result.catch(() => {})
            return { result, done: Promise.resolve(), cancel() {} }
          }
          calls++
          return { result: Promise.resolve({ result: { ok: true } }), done: Promise.resolve(), cancel() {} }
        } }
    } }
  const code = [
    'await tools.faulty_ok({})',
    "try { await tools.faulty_break({}) } catch (error) { await tools.faulty_ok({}); return 'caught' }",
    'await tools.faulty_ok({})',
    "return 'unreachable'",
  ].join('\n')
  const state = { responses: [toolCalls('chat-completions', [{ id: 'direct', name: 'faulty_break', arguments: {} }]), script('chat-completions', 'script', code)] }
  const f = await fixture(t, state, { agent: { environmentIds: ['computer', 'faulty'] }, core: { toolEnvironments: [faulty] } })
  const failed = async key => {
    const session = await f.createSession('default')
    const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: key, idempotencyKey: key })
    const settled = await f.harness.waitRun(accepted.id)
    assert.equal(settled.status, 'failed', JSON.stringify(settled))
    const events = await f.harness.getRunEvents(accepted.id)
    return { id: accepted.id, category: settled.errorCategory, failures: events.filter(event => event.kind === 'tool-failed').map(event => [event.requestId, event.category]) }
  }
  const direct = await failed('direct')
  assert.deepEqual(direct.failures, [['direct', 'tool-timeout']])
  const scripted = await failed('scripted')
  // The program cannot catch the failure and makes no further call; the failed call and the script call carry its category.
  assert.equal(calls, 1)
  assert.deepEqual(scripted.failures, [['script:call:1', 'tool-timeout'], ['script', 'tool-timeout']])
  assert.equal(direct.category, 'tool-timeout')
  assert.equal(scripted.category, 'tool-timeout')
  assert.deepEqual((await toolOperations(f, scripted.id)).map(row => row.status), ['error', 'value', 'error'])
  assert.deepEqual(scriptProcesses(), [])
  assert.equal(state.requests.length, 2, 'neither failure was reported to the model')
})

test('a Run accepted with one script engine runs no program on another', async t => {
  let scripts, identity
  const state = { responses: [() => {
    // Between admission and the call the service finds itself on another runtime.
    identity = scripts.identity
    scripts.identity = async signal => ({ ...await identity.call(scripts, signal), node: '0.0.0' })
    return script('chat-completions', 'script', "return (await tools.bash({ command: 'printf ran > ran' })).stdout")
  }, nativeAnswer('chat-completions', 'direct')] }
  const f = await fixture(t, state)
  scripts = f.root.get('harness.scripts')
  t.after(() => { if (identity) scripts.identity = identity })
  const session = await f.createSession('default')
  const run = await f.run(session.id, null, 'Run elsewhere')
  assert.deepEqual(toolResults('chat-completions', state.requests[1]), [{ id: 'script', value: { error: { code: 'script-engine-failed',
    message: 'The script engine is not available to this conversation right now. Call the tools directly instead.' }, logs: [], calls: [] } }])
  assert.equal(existsSync(join(f.directory, 'ran')), false)
  assert.deepEqual((await f.harness.getRunEvents(run.id)).filter(event => event.kind === 'tool-started').map(event => event.call.id), ['script'])
})

/** A minimal MCP server over HTTP. `tools` are listed as given; every call is answered by `respond`. */
async function openMcpServer(tools, respond) {
  const calls = []
  const server = createServer((request, response) => {
    const handle = async () => {
      if (request.method === 'DELETE') { response.writeHead(204).end(); return }
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const rpc = JSON.parse(Buffer.concat(chunks))
      if (rpc.method === 'notifications/initialized') { response.writeHead(202).end(); return }
      let result
      if (rpc.method === 'initialize') {
        response.setHeader('Mcp-Session-Id', 'fixture')
        result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
      } else if (rpc.method === 'tools/list') result = { tools }
      else { calls.push(rpc.params); result = respond(rpc.params) }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }))
    }
    void handle().catch(error => response.writeHead(500).end(String(error)))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, calls,
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
}

test('a program composes Computer, custom environment and MCP tools, and is told what an MCP server declares it returns', async t => {
  const query = { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false }
  const server = await openMcpServer([
    { name: 'lookup', description: 'Look a title up.', inputSchema: query, outputSchema: { type: 'object', required: ['total', 'items'], properties: {
      total: { type: 'integer' }, items: { type: 'array', items: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, score: { type: 'number' } } } } } } },
    { name: 'plain', description: 'Echo.', inputSchema: query },
  ], params => {
    const structured = { total: 2, items: [{ id: `hit:${params.arguments.query}`, score: 0.5 }, { id: 'other' }] }
    return { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured }
  })
  t.after(() => server.close())
  let lookup
  const state = { responses: [request => {
    lookup = declaredNames(request).find(name => /^mcp_.*lookup/.test(name))
    return script('chat-completions', 'script', [
      "const found = await tools.notes_search({ query: 'fixture' })",
      'const note = await tools.notes_read({ id: found.notes[0].id })',
      `const looked = await tools.${lookup}({ query: note.title })`,
      "const echoed = await tools.bash({ command: 'printf %s ' + looked.structuredContent.total })",
      'return { title: note.title, first: JSON.parse(looked.content[0].text).items[0].id, total: echoed.stdout }',
    ].join('\n'))
  }, nativeAnswer('chat-completions', 'composed')] }
  const f = await fixture(t, state, { agent: { environmentIds: ['computer', 'notes'] },
    core: { toolEnvironments: [createNotesEnvironment([{ id: 'example', title: 'Example', content: 'A fixture note.' }])] } })
  const mcp = f.root.get('harness.mcp-environment')
  const connection = await mcp.refreshConnection((await mcp.createConnection({ name: 'Lookups', endpoint: server.url })).id)
  assert.equal(connection.status, 'ready', JSON.stringify(connection))
  const authority = f.root.get('harness.execution-environments'), grants = await authority.get('assistant')
  const offered = (await f.harness.environmentTools('assistant')).filter(tool => tool.environmentId === 'mcp')
  assert.equal(offered.length, 2)
  await authority.set({ agentId: 'assistant', expectedRevision: grants.revision, requestId: 'grant-mcp', tools: [...grants.grants.map(grant => grant.tool), ...offered] })
  const selection = await f.harness.getAgentEnvironmentSelection('assistant')
  await f.harness.setAgentEnvironmentSelection('assistant', { expectedVersion: selection.version, environmentIds: [...selection.environmentIds, 'mcp'],
    ...(selection.toolIdsByEnvironment ? { toolIdsByEnvironment: selection.toolIdsByEnvironment } : {}),
    toolIdsByTarget: { ...selection.toolIdsByTarget, [JSON.stringify(['mcp', connection.id])]: offered.map(tool => tool.toolId) } })

  const session = await f.createSession('default')
  const run = await f.run(session.id, null, 'Compose everything')
  assert.deepEqual(toolResults('chat-completions', state.requests[1]), [{ id: 'script',
    value: { value: { title: 'Example', first: 'hit:Example', total: '2' }, logs: [], calls: ['notes_search', 'notes_read', lookup, 'bash'] } }])
  assert.deepEqual(server.calls.map(call => [call.name, call.arguments]), [['lookup', { query: 'Example' }]])
  const events = await f.harness.getRunEvents(run.id)
  assert.deepEqual(events.filter(event => event.kind === 'tool-started' && event.parentRequestId === 'script').map(event => event.call.name),
    ['notes_search', 'notes_read', lookup, 'bash'])

  // The server's own description of structuredContent reaches the model; a tool without one gets the general line only.
  const text = run.nativeInput.scripts.results.text
  assert.ok(text.includes('Every mcp_* tool: { content: { type: "text", text: string }[], isError?: true, structuredContent?: object }'), text)
  assert.ok(text.includes(`${lookup}: structuredContent is { items: { id: string, score?: number }[], total: number }`), text)
  assert.equal(text.split('structuredContent is').length - 1, 1)
  assert.ok(!text.includes('notes_search'), 'an environment that describes no results is left out')
  // The description stays outside the tool's identity: the Session's exact descriptors do not carry it.
  const described = session.toolEnvironments.environments.find(environment => environment.environmentId === 'mcp').tools
  assert.deepEqual(described.map(tool => Object.keys(tool).sort()), [['definition', 'targetId', 'toolId', 'version'], ['definition', 'targetId', 'toolId', 'version']])
  const tool = described.find(entry => entry.definition.name === lookup)
  assert.deepEqual(Object.keys(mcp.resultSchema(tool.toolId, tool.version).properties), ['items', 'total'])
  assert.equal(mcp.resultSchema(tool.toolId, 'another-version'), undefined)
})

/** Whether a value is exactly what a result schema describes: no field it does not name, no value outside its types. */
function conforms(value, schema) {
  if (Array.isArray(schema.anyOf)) return schema.anyOf.some(option => conforms(value, option))
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false
  const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value
  const types = Array.isArray(schema.type) ? schema.type : [schema.type]
  if (!types.includes(kind) && !(kind === 'integer' && types.includes('number'))) return false
  if (kind === 'array') return value.every(item => conforms(item, schema.items))
  if (kind !== 'object') return true
  return Object.keys(value).every(key => Object.hasOwn(schema.properties, key) && conforms(value[key], schema.properties[key])) &&
    schema.required.every(key => Object.hasOwn(value, key))
}

test('what the default tools return to a program is what their result shapes say', async t => {
  let directory
  const state = { responses: [() => script('chat-completions', 'script', [
    `const dir = ${JSON.stringify(directory)}, results = []`,
    'const keep = async (name, args) => { const value = await tools[name](args); results.push([name, args, value]); return value }',
    "await keep('exec_command', { cmd: 'printf hi' })",
    "await keep('exec_command', { cmd: 'exit 7' })",
    "const running = await keep('exec_command', { cmd: 'cat', yield_time_ms: 200 })",
    "await keep('write_stdin', { session_id: running.session_id, chars: 'typed\\n', yield_time_ms: 300 })",
    "await keep('write_stdin', { session_id: 999999 })",
    "await keep('write_file', { file_path: dir + '/new.txt', content: 'one\\ntwo\\n' })",
    "await keep('edit_file', { file_path: dir + '/new.txt', old_string: 'two', new_string: 'three' })",
    "await keep('edit_file', { file_path: dir + '/new.txt', old_string: 'absent', new_string: 'x' })",
    "await keep('edit_file', { file_path: dir + '/missing/new.txt', old_string: 'a', new_string: 'b' })",
    "await keep('read_file', { file_path: dir + '/a.txt' })",
    "await keep('read_file', { file_path: dir + '/a.txt', offset: 2, limit: 1 })",
    "await keep('read_file', { file_path: dir + '/missing.txt' })",
    "await keep('read_file', { file_path: dir + '/pic.png' })",
    "await keep('view_image', { path: 'pic.png' })",
    "await keep('view_image', { path: 'missing.png' })",
    "await keep('glob', { pattern: '*.txt', path: dir })",
    "await keep('glob', { pattern: '*.txt', path: dir + '/missing' })",
    "await keep('grep', { pattern: 'a', path: dir })",
    "await keep('grep', { pattern: 'alpha', path: dir, output_mode: 'content', '-n': true, '-C': 1 })",
    "await keep('grep', { pattern: 'a', path: dir, output_mode: 'count' })",
    "await keep('grep', { pattern: '(', path: dir })",
    "await keep('apply_patch', { patch: '*** Begin Patch\\n*** Add File: added.txt\\n+hello\\n*** End Patch\\n' })",
    "await keep('apply_patch', { patch: 'not a patch' })",
    'return results',
  ].join('\n')), nativeAnswer('chat-completions', 'checked')] }
  const f = await fixture(t, state, { useLoopTools: false, imageInput: true })
  directory = f.directory
  writeFileSync(join(directory, 'a.txt'), 'alpha\nbeta\ngamma\n')
  await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toFile(join(directory, 'pic.png'))
  const session = await f.createSession('default')
  await f.run(session.id, null, 'Call everything')
  const names = ['exec_command', 'write_stdin', 'apply_patch', 'view_image', 'read_file', 'write_file', 'edit_file', 'glob', 'grep']
  assert.deepEqual(declaredNames(state.requests[0]), [...names, scriptTool.name])
  const [{ value: outcome }] = toolResults('chat-completions', state.requests[1])
  assert.equal(outcome.error, undefined, JSON.stringify(outcome))
  for (const [name, args, result] of outcome.value) {
    assert.ok(conforms(result, computerToolResultSchema(name)), `${name} ${JSON.stringify(args)} returned ${JSON.stringify(result)}`)
  }
  assert.deepEqual([...new Set(outcome.value.map(([name]) => name))].sort(), [...names].sort())
  // The calls above reached each kind of outcome a shape lists, not only the successful one.
  const seen = name => outcome.value.filter(([tool]) => tool === name).map(([, , result]) => result)
  assert.deepEqual(seen('exec_command').map(result => result.exit_code), [0, 7, null])
  assert.deepEqual(seen('write_stdin').map(result => result.error), [undefined, 'session-unavailable'])
  assert.deepEqual(seen('read_file').map(result => Object.keys(result).sort()[0]), ['nextOffset', 'nextOffset', 'code', 'image'])
  assert.deepEqual(seen('view_image').map(result => 'image' in result), [true, false])
  assert.deepEqual(seen('grep').map(result => result.outputMode ?? result.status), ['files_with_matches', 'content', 'count', 'error'])
  assert.deepEqual(seen('apply_patch').map(result => result.status), ['applied', 'rejected'])
})

const alive = processId => { try { process.kill(processId, 0); return true } catch { return false } }

test('a program interrupted by the death of its service is not run again: the Run fails and no call is repeated', { skip: process.platform === 'win32' }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-tool-scripts-takeover-')), workerDirectory = join(directory, 'worker')
  // The Computer worker is its own process in a deployment: here it lives in this test, and outlives the first service.
  const worker = await openComputerWorker(workerDirectory)
  const code = [
    "await tools.bash({ command: 'printf once >> effects; printf first' })",
    "await tools.bash({ command: 'printf once >> effects; printf started > marker; sleep 30' })",
    "return 'unreachable'",
  ].join('\n')
  const child = fork(fileURLToPath(new URL('./helpers/tool-script-run-process.mjs', import.meta.url)), [JSON.stringify({ directory, workerDirectory, code })],
    { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
  let f
  t.after(async () => {
    child.kill('SIGKILL')
    try { await f?.close() } finally { await worker.close(); rmSync(directory, { recursive: true, force: true }) }
  })
  const started = await Promise.race([once(child, 'message').then(([value]) => value), once(child, 'exit').then(() => undefined)])
  assert.ok(started, 'the test service exited before the script started')
  const { runId, scriptProcessId } = started
  assert.ok(alive(scriptProcessId), 'the program was running in its own process')
  child.kill('SIGKILL')
  await once(child, 'exit')
  // Nobody is left to end the script process; it notices and ends itself.
  await until(() => !alive(scriptProcessId), 'the orphaned script process did not exit')

  const state = { secrets: new Map(JSON.parse(readFileSync(join(directory, 'secrets.json'), 'utf8'))), responses: [] }
  const began = Date.now()
  f = await nativeHarness(directory, state, { workerDirectory, scripts: true })
  const settled = await f.harness.waitRun(runId)
  assert.equal(settled.status, 'failed', JSON.stringify(settled))
  assert.equal(settled.errorCategory, 'tool-unavailable')
  assert.ok(Date.now() - began < 20_000, 'the successor did not wait for the interrupted command to finish')
  assert.equal(state.requests.length, 0, 'the successor asked the model nothing')
  assert.equal(readFileSync(join(directory, 'effects'), 'utf8'), 'onceonce', 'neither call of the program ran a second time')
  assert.deepEqual(scriptProcesses(), [], 'the successor started no script process')
  // The first call keeps its result. The script call and the call it left in flight end as failures; nothing stays open.
  const events = await f.harness.getRunEvents(runId)
  assert.deepEqual((await toolOperations(f, runId)).map(row => [row.id.replace(/^.*:tool:[^:]+:/, ''), row.status]),
    [['0', 'error'], ['0:call:0', 'value'], ['0:call:1', 'error']])
  assert.deepEqual(events.filter(event => event.kind === 'tool-failed').map(event => [event.requestId, event.category]).sort(),
    [['script', 'tool-unavailable'], ['script:call:1', 'tool-cancelled']])
})

const engine = Object.freeze({ ses: '2.4.1', node: '24.0.0', v8: '13.6', icu: '78', locale: 'en-US', timeZone: 'UTC', boot: 1 })
const declared = name => ({ name, description: name, parameters: { type: 'object' } })

test('the tool is offered only where a program could call an environment tool, and its declaration fits every provider', () => {
  // Chat-completions providers have been seen to reject longer function descriptions.
  assert.ok(scriptTool.description.length <= 1_024, String(scriptTool.description.length))
  const tools = [declared('bash')]
  assert.deepEqual(prepareRunScripts(engine, tools, tools, true), { version: 1, engine })
  assert.equal(prepareRunScripts(undefined, tools, tools, true), undefined, 'no script engine in this deployment')
  assert.equal(prepareRunScripts(engine, tools, tools, false), undefined, 'the model cannot call tools')
  assert.equal(prepareRunScripts(engine, [declared('ask_user')], [], true), undefined, 'nothing a program could call')
  assert.equal(prepareRunScripts(engine, [...tools, declared(scriptTool.name)], tools, true), undefined, 'an environment already uses the name')
  const full = Array.from({ length: 256 }, (_unused, index) => declared(`tool_${index}`))
  assert.equal(prepareRunScripts(engine, full, full, true), undefined, 'no room for another function')
  assert.ok(prepareRunScripts(engine, full.slice(1), full.slice(1), true))

  // A Run accepted without the tool never acquires it, whatever the service can do later.
  const plain = { schemaVersion: 3, raw: 'x', text: 'x', images: [], files: [], template: null }
  const scripted = { ...plain, scripts: { version: 1, engine } }
  assert.deepEqual(scriptTools(plain), [])
  assert.deepEqual(scriptTools({ schemaVersion: 2, raw: 'x', text: 'x', template: null }), [])
  assert.deepEqual(withRunTools(tools, plain), tools)
  assert.deepEqual(withRunTools(tools, scripted).map(tool => tool.name), ['bash', scriptTool.name])
  assert.throws(() => withScriptTools([...tools, declared(scriptTool.name)], scripted), { category: 'invalid-tool-request' })
  assert.throws(() => withScriptTools(full, scripted), { category: 'invalid-tool-request' })
})

test('result shapes are sent once per context and identified by their text', () => {
  const results = scriptResults('bash: { stdout: string }')
  assert.match(results.digest, /^[0-9a-f]{32}$/)
  assert.ok(results.text.endsWith('\nbash: { stdout: string }'))
  assert.equal(scriptResults('bash: { stdout: string }').digest, results.digest)
  assert.notEqual(scriptResults('bash: { stdout: number }').digest, results.digest)
  assert.equal(scriptResults(undefined), undefined)
  const input = { schemaVersion: 3, raw: 'x', text: 'x', images: [], files: [], template: null, scripts: { version: 1, engine, results } }
  assert.equal(scriptContext(input), results.text)
  // The parent's context already carries exactly this text.
  const inherited = inheritScriptResults(input, { ...input, scripts: { version: 1, engine, results: { digest: results.digest } } })
  assert.deepEqual(inherited.scripts.results, { digest: results.digest })
  assert.equal(scriptContext(inherited), '')
  // No parent, a parent without the tool, or a parent that was told something else.
  assert.equal(inheritScriptResults(input, undefined), input)
  assert.equal(inheritScriptResults(input, { ...input, scripts: undefined }), input)
  assert.equal(inheritScriptResults(input, { ...input, scripts: { version: 1, engine, results: scriptResults('other') } }), input)
  // A history rebuilt from application events carries the text only if one of its user turns shows exactly it.
  const turn = text => ({ role: 'user', parts: [{ type: 'text', text }] })
  assert.deepEqual(inheritPortableScriptResults(input, [turn(`earlier question\n\n${results.text}`), { role: 'assistant', parts: [{ type: 'text', text: 'answer' }] }]).scripts.results,
    { digest: results.digest })
  assert.equal(inheritPortableScriptResults(input, [turn('earlier question'), { role: 'assistant', parts: [{ type: 'text', text: results.text }] }]), input)
  assert.equal(inheritPortableScriptResults(input, [turn(scriptResults('other').text)]), input)
  assert.equal(inheritPortableScriptResults(inherited, [turn(results.text)]), inherited)
})

test('the calls of a program derive their identity from the script call that made them', () => {
  assert.equal(scriptCallOperationId('run:tool:exchange:0', 3), 'run:tool:exchange:0:call:3')
  assert.equal(scriptCallRequestId('call_1', 0), 'call_1:call:0')
  // A provider may use request IDs up to the 256 characters the Run accepts.
  const long = 'x'.repeat(256), derived = scriptCallRequestId(long, 99)
  assert.ok(derived.length <= 256)
  assert.match(derived, /^[0-9a-f]{64}:call:99$/)
  assert.notEqual(scriptCallRequestId('y'.repeat(256), 99), derived)
})

test('a result schema is described as one line that loses detail before it loses the outline', () => {
  const schema = { type: 'object', required: ['id', 'tags'], properties: {
    id: { type: 'integer', description: 'stable  across\nrestarts */' }, state: { enum: ['open', 'closed'] }, tags: { type: 'array', items: { type: 'string' } },
    owner: { anyOf: [{ type: 'null' }, { type: 'object', required: ['name'], properties: { name: { type: 'string' }, 'e-mail': { type: 'string' } } }] },
    extra: { type: 'object', additionalProperties: { type: 'number' } }, anything: {} } }
  assert.equal(describeResultSchema(schema), '{ id: number /* stable across restarts * / */, state?: "open" | "closed", tags: string[], ' +
    'owner?: null | { name: string, "e-mail"?: string }, extra?: { [key: string]: number }, anything?: unknown }')
  // Notes go first, then depth.
  assert.equal(describeResultSchema(schema, 170), '{ id: number, state?: "open" | "closed", tags: string[], owner?: null | { name: string, "e-mail"?: string }, extra?: { [key: string]: number }, anything?: unknown }')
  assert.equal(describeResultSchema(schema, 120), '{ id: number, state?: "open" | "closed", tags: unknown[], owner?: null | object, extra?: object, anything?: unknown }')
  assert.equal(describeResultSchema(schema, 100), undefined)
  // Nothing worth a line.
  for (const empty of [undefined, null, true, [], {}, { type: 'object' }, { type: 'object', properties: {} }]) assert.equal(describeResultSchema(empty), undefined)
  assert.equal(describeResultSchema({ type: ['string', 'null'] }), 'string | null')
  assert.equal(describeResultSchema({ const: 'fixed' }), '"fixed"')
})

test('the catalog groups tools that share a shape, names workspace aliases once and stays within its budget', () => {
  const computer = (name, extra = {}) => {
    const { toolId, version, definition } = getToolById(name) ?? { toolId: name, version: '1', definition: declared(name) }
    return { toolId, version, definition: extra.originalName ? { ...definition, name: `${extra.workspaceBindingId}__${name}` } : definition, ...extra }
  }
  const single = { schemaVersion: 3, environments: [{ environmentId: 'computer', version: '1', tools: ['exec_command', 'write_stdin', 'glob', 'unknown_tool'].map(name => computer(name)) }] }
  const all = snapshot => new Set(snapshot.environments.flatMap(environment => environment.tools.map(tool => tool.definition.name)))
  const lines = describeToolResults(single, all(single)).split('\n')
  assert.equal(lines.length, 2, 'a tool without a known shape is left out')
  assert.match(lines[0], /^exec_command, write_stdin: \{ output: string, /)
  assert.match(lines[1], /^glob: \{ paths: string\[\], truncated: boolean \} \| /)
  // Only tools the Run declares are described.
  assert.match(describeToolResults(single, new Set(['glob'])), /^glob: /)
  assert.equal(describeToolResults(single, new Set()), undefined)

  const aliased = { schemaVersion: 3, environments: [{ environmentId: 'computer', version: '1', tools: ['main', 'workspace2'].flatMap(prefix =>
    ['glob', 'grep'].map(name => computer(name, { originalName: name, workspaceBindingId: prefix, targetId: `target-${prefix}` }))) }] }
  const workspaces = describeToolResults(aliased, all(aliased)).split('\n')
  assert.equal(workspaces.length, 3)
  assert.match(workspaces[0], /^\*__glob: /)
  assert.equal(workspaces[2], '*__name is that tool under every workspace prefix, such as main__name.')

  // Same ID and version, but a custom contract: only the original workspace gets the built-in shape.
  const custom = aliased.environments[0].tools.find(tool => tool.definition.name === 'workspace2__glob')
  custom.definition = declared('workspace2__glob')
  const mixed = describeToolResults(aliased, all(aliased))
  assert.match(mixed, /^main__glob: /)
  assert.doesNotMatch(mixed, /(?:workspace2|\*)__glob/)
  assert.equal(describeToolResults(aliased, new Set(['workspace2__glob'])), undefined)

  // MCP tools share one general line; a server's own schema adds a line while the budget lasts, and the rest are counted.
  const mcpTools = Array.from({ length: 40 }, (_unused, index) => ({ toolId: `mcp.connection.tool${index}`, version: '1', targetId: 'target', definition: declared(`mcp_fixture_tool${index}`) }))
  const mcp = { schemaVersion: 3, environments: [{ environmentId: 'mcp', version: '1', tools: mcpTools }] }
  const structured = { type: 'object', required: ['value'], properties: { value: { type: 'string', description: 'x'.repeat(60) } } }
  const catalog = describeToolResults(mcp, all(mcp), toolId => toolId.endsWith('tool7') ? undefined : structured, 1_000)
  assert.ok(catalog.length <= 1_000)
  const [general, ...rest] = catalog.split('\n')
  assert.match(general, /^Every mcp_\* tool: \{ content: /)
  assert.match(rest[0], /^mcp_fixture_tool0: structuredContent is \{ value: string /)
  const listed = rest.length - 1
  assert.equal(rest.at(-1), `Result shapes of ${39 - listed} more tools are not listed.`)
  assert.ok(listed >= 1 && listed < 39)
  assert.equal(describeToolResults(mcp, all(mcp)), general, 'without any declared schema only the general line remains')
})

test('an MCP output schema is kept beside the tool, outside its version, and dropped when unusable', () => {
  const input = { type: 'object', properties: { query: { type: 'string' } } }
  const tool = outputSchema => normalizeTools({ id: 'connection', name: 'Fixture' }, [{ name: 'search', description: 'Search.', inputSchema: input, ...(outputSchema === undefined ? {} : { outputSchema }) }])[0]
  const plain = tool(undefined), described = tool({ type: 'object', properties: { total: { type: 'integer' } } })
  assert.equal(plain.resultSchema, undefined)
  assert.deepEqual(described.resultSchema, { properties: { total: { type: 'integer' } }, type: 'object' })
  assert.equal(described.version, plain.version)
  assert.deepEqual(described.definition, plain.definition)
  // Not an object schema, or too large to be worth carrying: the tool stays, the description goes.
  assert.equal(tool({ type: 'string' }).resultSchema, undefined)
  assert.equal(tool('not a schema').resultSchema, undefined)
  assert.equal(tool({ type: 'object', description: 'x'.repeat(9_000) }).resultSchema, undefined)
  assert.equal(tool({ type: 'object', description: 'x'.repeat(9_000) }).toolId, plain.toolId)
})
