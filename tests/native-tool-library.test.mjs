import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, realpathSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { Context } from '@nya/core'
import { createModelsComponent, createModelsStoreComponent, createModelsVaultComponent, unknownCapabilities,
  createResponsesProtocol, createChatCompletionsProtocol, createAnthropicMessagesProtocol, createGeminiInteractionsProtocol } from '@anybox/models'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { openComputerWorker } from '../packages/app-harness/dist/core/computer/worker-server.js'
import { createLocalComputerWorkerComponent } from '../packages/app-harness/dist/core/computer/worker-client.js'
import { createImageAssetsComponent } from '../packages/app-harness/dist/core/image/component.js'
import { getToolById } from '../packages/app-harness/dist/core/tool/catalog.js'
import { createTestHarnessServerCore } from './helpers/harness-server-core.mjs'
import { grantComputerTools } from './helpers/computer-grants.mjs'
import { nodeCommand } from './helpers/native-shell.mjs'

const factories = { responses: createResponsesProtocol, 'chat-completions': createChatCompletionsProtocol,
  'anthropic-messages': createAnthropicMessagesProtocol, 'gemini-interactions': createGeminiInteractionsProtocol }
function response(protocol, calls, text = 'complete') {
  if (protocol === 'responses') return { status: 'completed', output: calls.length
    ? calls.map(({ id, name, arguments: args }) => ({ type: 'function_call', id: `item-${id}`, call_id: id, name, arguments: JSON.stringify(args), status: 'completed' }))
    : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }] }
  if (protocol === 'anthropic-messages') return { type: 'message', role: 'assistant', stop_reason: calls.length ? 'tool_use' : 'end_turn', content: calls.length
    ? calls.map(({ id, name, arguments: input }) => ({ type: 'tool_use', id, name, input })) : [{ type: 'text', text }] }
  if (protocol === 'gemini-interactions') return { status: calls.length ? 'requires_action' : 'completed', steps: calls.length
    ? calls.map(({ id, name, arguments: args }) => ({ type: 'function_call', id, name, arguments: args })) : [{ type: 'model_output', content: [{ type: 'text', text }] }] }
  return { choices: [{ index: 0, finish_reason: calls.length ? 'tool_calls' : 'stop', message: { role: 'assistant', content: calls.length ? '' : text,
    ...(calls.length ? { tool_calls: calls.map(({ id, name, arguments: args }) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })) } : {}) } }] }
}
const call = (id, name, args) => ({ id, name, arguments: args })
async function open(directory, protocolId, state, imageInput = true) {
  const root = new Context()
  await root.installComponent(createModelsStoreComponent({ path: join(directory, 'models.sqlite') }))
  await root.installComponent(createModelsVaultComponent({ namespace: 'library-test', openEntry(_namespace, id) {
    return { async getPassword() { return state.secrets.get(id) }, async setPassword(value) { state.secrets.set(id, value) }, async deleteCredential() { return state.secrets.delete(id) } }
  } }))
  await root.installComponent(createModelsComponent())
  root.get('models.protocols').register(factories[protocolId]({ fetch: async (_url, init) => {
    const request = JSON.parse(init.body); state.requests.push(request)
    assert.ok(state.responses.length, 'unexpected provider request')
    const reply = state.responses.shift()
    return new Response(JSON.stringify(typeof reply === 'function' ? await reply(request) : reply), { headers: { 'content-type': 'application/json' } })
  } }))
  const settings = root.get('models.settings')
  if (!settings.configuredProviders().length) {
    const capabilities = { ...unknownCapabilities(), tools: { support: 'supported' }, streaming: { support: 'unsupported' }, imageInput: { support: imageInput ? 'supported' : 'unsupported' } }
    const provider = await settings.createProvider({ name: 'Tools provider', connectionHints: { protocolIds: [protocolId] } })
    await settings.createProviderSettings({ providerId: provider.id, name: 'Tools', enabled: true, protocolId,
      baseUrl: 'https://tools.invalid/v1', auth: 'api-key', apiKey: 'private-key', timeoutMs: 5000 })
    const definition = await settings.createModel({ id: 'default', name: 'Tools model', providerId: provider.id, remoteModelId: 'tool-model', capabilities,
      controls: { temperature: 'unknown' }, modalities: { input: ['text', ...(imageInput ? ['image'] : [])], output: ['text'] }, limits: {}, connectionHints: { protocolIds: [protocolId] } })
    await settings.createModelSettings({ modelId: definition.id, name: 'Tools', enabled: true, capabilities,
      parameters: { protocolId, formatVersion: 1, value: protocolId === 'anthropic-messages' ? { max_tokens: 4096 } : {} } })
  }
  await root.installComponent(createLocalSqliteComponent(join(directory, 'state.sqlite')))
  await root.installComponent(createImageAssetsComponent({ directory: join(directory, 'images') }))
  if (state.workerDirectory) await root.installComponent(createLocalComputerWorkerComponent({ directory: state.workerDirectory, autoStart: false }))
  const harness = await createTestHarnessServerCore(root, { agents: [{ id: 'assistant', modelId: 'default', instructions: 'Use tools.' }] }, { legacyTools: false })
  const project = await harness.openProject(directory)
  return { root, harness, project, close: () => harness.close() }
}
async function start(f, session, parentNodeId = null, key = 'first') {
  const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId, input: key, idempotencyKey: key })
  return f.harness.waitRun(accepted.id)
}

function nativeToolResults(protocol, request) {
  if (protocol === 'responses') return request.input.filter(item => item.type === 'function_call_output').map(item => ({ id: item.call_id, value: JSON.parse(item.output) }))
  if (protocol === 'anthropic-messages') return request.messages.flatMap(message => Array.isArray(message.content)
    ? message.content.filter(item => item.type === 'tool_result').map(item => ({ id: item.tool_use_id, value: JSON.parse(item.content) })) : [])
  if (protocol === 'gemini-interactions') return request.input.filter(item => item.type === 'function_result').map(item => ({ id: item.call_id, value: JSON.parse(item.result.map(block => block.text ?? '').join('')) }))
  return request.messages.filter(message => message.role === 'tool').map(message => ({ id: message.tool_call_id, value: JSON.parse(message.content) }))
}

const defaultToolNames = ['exec_command', 'write_stdin', 'apply_patch', 'view_image', 'read_file', 'write_file', 'edit_file', 'glob', 'grep']
const sourcePrefix = /codex_|claude_code_|deepseek_harness_/

function assertRejectedResults(protocol, request, ids) {
  const results = nativeToolResults(protocol, request).slice(-ids.length)
  assert.deepEqual(results.map(item => item.id), ids, 'each rejected native call keeps its original result linkage')
  for (const result of results) {
    assert.equal(result.value.error.code, 'invalid-tool-request')
    assert.equal(result.value.error.executed, false)
    assert.deepEqual(new Set(result.value.error.availableTools), new Set(defaultToolNames))
    assert.doesNotMatch(JSON.stringify(result.value.error), sourcePrefix)
  }
  return results
}

for (const protocol of Object.keys(factories)) for (const invalid of ['unknown name', 'invalid arguments'])
  test(`${protocol}: ${invalid} receives native feedback and a corrected declared tool executes without aliases`, { timeout: 15_000 }, async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-tool-correction-')))
    writeFileSync(join(directory, 'inspect.txt'), 'Inspect the project\n')
    const bad = invalid === 'unknown name' ? call('rejected-call', 'claude_code_Read', { file_path: 'inspect.txt' })
      : call('rejected-call', 'write_file', { path: 'corrected.txt', content: 'corrected content' })
    const good = invalid === 'unknown name' ? call('corrected-call', 'read_file', bad.arguments)
      : call('corrected-call', 'write_file', { file_path: 'corrected.txt', content: 'corrected content' })
    const state = { secrets: new Map(), requests: [], responses: [response(protocol, [bad]), request => {
      const [rejected] = assertRejectedResults(protocol, request, ['rejected-call'])
      assert.equal(rejected.value.error.reason, invalid === 'unknown name' ? 'unknown-tool' : 'invalid-arguments')
      if (invalid === 'invalid arguments') assert.equal(rejected.value.error.schema.properties.file_path.type, 'string')
      assert.equal(existsSync(join(directory, 'corrected.txt')), false)
      return response(protocol, [good])
    }, request => {
      assert.equal(nativeToolResults(protocol, request).at(-1).id, 'corrected-call')
      return response(protocol, [], 'Corrected successfully')
    }] }
    let f = await open(directory, protocol, state)
    try {
      const session = await f.harness.createSession(f.project.id, 'assistant')
      const finished = await start(f, session)
      assert.equal(finished.status, 'completed', JSON.stringify(finished))
      assert.equal(finished.output, 'Corrected successfully')
      const events = await f.harness.getRunEvents(finished.id)
      assert.deepEqual(events.filter(event => event.kind === 'tool-started').map(event => event.call.id), ['corrected-call'])
      assert.equal(state.requests.length, 3)
      const declarations = state.requests[0].tools
      assert.deepEqual(declarations.map(tool => tool.function?.name ?? tool.name).sort(), [...defaultToolNames].sort())
      assert.doesNotMatch(JSON.stringify(declarations), sourcePrefix)
      if (invalid === 'invalid arguments') assert.equal(readFileSync(join(directory, 'corrected.txt'), 'utf8'), 'corrected content')
      const records = await f.harness.getRunRecords(finished.id)
      assert.match(JSON.stringify(records), /invalid-tool-request/)
      assert.doesNotMatch(JSON.stringify(records), /private-key|Authorization|credentialRef/)
      await f.close(); f = await open(directory, protocol, state)
      if (invalid === 'invalid arguments') writeFileSync(join(directory, 'corrected.txt'), 'Changed after the original tool')
      state.responses.push(request => {
        const restored = nativeToolResults(protocol, request).find(item => item.id === 'rejected-call')
        assert.equal(restored.value.error.code, 'invalid-tool-request')
        assert.equal(restored.value.error.executed, false)
        assert.match(JSON.stringify(request), /Corrected successfully/)
        return response(protocol, [], 'Continued after restart')
      })
      const continued = await start(f, session, finished.resultNodeId, 'after-restart')
      assert.equal(continued.status, 'completed', JSON.stringify(continued))
      assert.deepEqual(await f.harness.getRunRecords(finished.id), records)
      assert.equal((await f.harness.getRunEvents(continued.id)).some(event => event.kind === 'tool-started'), false)
      if (invalid === 'invalid arguments') assert.equal(readFileSync(join(directory, 'corrected.txt'), 'utf8'), 'Changed after the original tool')
    } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
  })

for (const protocol of Object.keys(factories)) test(`${protocol}: the fourth rejected tool batch fails without unbounded model correction`, { timeout: 15_000 }, async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-tool-correction-bound-')))
  const state = { secrets: new Map(), requests: [], responses: Array.from({ length: 4 }, (_, index) => request => {
    if (index) assertRejectedResults(protocol, request, [`rejected-${index - 1}`])
    return response(protocol, [call(`rejected-${index}`, 'claude_code_Read', { file_path: 'inspect.txt' })])
  }) }
  const f = await open(directory, protocol, state)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant'), finished = await start(f, session)
    assert.equal(finished.status, 'failed')
    assert.equal(finished.errorCategory, 'invalid-tool-request')
    assert.equal(finished.resultNodeId, undefined)
    assert.equal(state.requests.length, 4)
    assert.equal((await f.harness.getRunEvents(finished.id)).some(event => event.kind === 'tool-started'), false)
    assert.deepEqual((await f.harness.listNodes(session.id, null)).nodes, [])
    assert.equal((await f.harness.getRunRecords(finished.id)).filter(record => record.kind === 'response').length, 4)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

for (const protocol of Object.keys(factories)) test(`${protocol}: retired planning observations survive migration while old selections cannot authorize a new call`, { timeout: 15_000 }, async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-retired-tools-')))
  const calls = [
    call('old-plan', 'codex_update_plan', { plan: [{ step: 'Inspect', status: 'in_progress' }], explanation: 'Continue the original Session' }),
    call('old-claude-todo', 'claude_code_TodoWrite', { todos: [{ content: 'Verify', status: 'pending', activeForm: 'Verifying' }] }),
    call('old-deepseek-todo', 'deepseek_harness_todo_write', { todos: [{ content: 'Finish', status: 'completed' }] }),
  ]
  const state = { secrets: new Map(), requests: [], responses: [response(protocol, calls), request => {
    const rejected = assertRejectedResults(protocol, request, calls.map(call => call.id))
    assert.ok(rejected.every(result => result.value.error.reason === 'unknown-tool'))
    return response(protocol, [], 'Retired tools were not executed')
  }] }
  let f = await open(directory, protocol, state)
  try {
    const current = await f.harness.createSession(f.project.id, 'assistant')
    const rejected = await start(f, current)
    assert.equal(rejected.status, 'completed', JSON.stringify(rejected))
    assert.equal((await f.harness.getRunEvents(rejected.id)).some(event => event.kind === 'tool-started'), false)
    const toolSelection = { schemaVersion: 1, tools: ['codex.update_plan', 'claude-code.TodoWrite', 'deepseek-harness.todo_write'].map(toolId => {
      const tool = getToolById(toolId)
      return { toolId, version: tool.version, definition: tool.definition }
    }) }
    await f.root.get('local-storage').transaction(tx => tx.execute(`INSERT INTO harness_sessions
      (id, project_id, agent_id, created_at, model_id, history_mode, tool_selection_json) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['historical-session', f.project.id, 'assistant', 'now', 'default', 'native-local-v1', JSON.stringify(toolSelection)]))
    const historical = await f.harness.getSession('historical-session')
    const offered = await f.harness.environmentTools('assistant')
    assert.ok(toolSelection.tools.every(tool => !offered.some(candidate => candidate.toolId === tool.toolId)))
    state.responses.push(request => {
      for (const tool of calls) assert.doesNotMatch(JSON.stringify(request.tools ?? []), new RegExp(tool.name))
      return response(protocol, calls)
    }, request => {
      const results = nativeToolResults(protocol, request).slice(-calls.length)
      assert.deepEqual(results.map(item => item.id), calls.map(call => call.id))
      for (const item of results) {
        assert.equal(item.value.error.executed, false)
        assert.equal(item.value.error.reason, 'unknown-tool')
      }
      return response(protocol, [], 'Continue with current permissions')
    })
    const withoutPermission = await start(f, historical)
    assert.equal(withoutPermission.status, 'completed', JSON.stringify(withoutPermission))
    assert.deepEqual((await f.harness.getRunEvents(withoutPermission.id)).filter(event => event.kind === 'tool-started'), [])
    assert.deepEqual((await f.harness.getSession(historical.id)).toolSelection, toolSelection)

    // Real databases captured after checkpoint b3f68c3 executed all three retired contracts in its native loop.
    const restored = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-retired-history-')))
    let legacy
    try {
      writeFileSync(join(restored, 'state.sqlite'), gunzipSync(readFileSync(new URL('./fixtures/retired-native-plans/' + protocol + '.sqlite.gz', import.meta.url))))
      legacy = await open(restored, protocol, state)
      const session = await legacy.harness.getSession('historical-session')
      assert.deepEqual(session.toolSelection, toolSelection)
      const [run] = await legacy.harness.listRuns(session.id)
      assert.equal(run.output, 'Original tools completed')
      const expected = [
        { status: 'updated', plan: calls[0].arguments.plan, explanation: calls[0].arguments.explanation },
        { status: 'updated', todos: calls[1].arguments.todos },
        { status: 'updated', todos: calls[2].arguments.todos },
      ]
      const events = await legacy.harness.getRunEvents(run.id)
      const observed = events.filter(event => event.kind === 'tool-observed')
      assert.deepEqual(observed.map(event => event.name), calls.map(call => call.name))
      assert.deepEqual(observed.map(event => event.result), expected)
      const records = await legacy.harness.getRunRecords(run.id)
      assert.ok(records.length)
      const history = await legacy.root.get('harness.session-runs').loadNativeHistory(session.id, run.resultNodeId)
      assert.ok(history.initialization.tools.some(tool => tool.name === 'codex_update_plan'))
      assert.equal((await legacy.root.get('harness.execution-environments').get('assistant')).grants
        .some(grant => toolSelection.tools.some(tool => tool.toolId === grant.tool.toolId)), false)
      const sends = state.requests.length
      await legacy.close()
      legacy = await open(restored, protocol, state)
      assert.deepEqual(await legacy.harness.getRunRecords(run.id), records)
      assert.deepEqual(await legacy.harness.getRunEvents(run.id), events)
      assert.equal(state.requests.length, sends, 'loading legacy evidence never dispatches work')
    } finally { await legacy?.close(); rmSync(restored, { recursive: true, force: true }) }
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

for (const protocol of Object.keys(factories)) test(`${protocol}: successful tools do not reset the per-Run tool correction budget`, { timeout: 15_000 }, async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-tool-correction-total-')))
  writeFileSync(join(directory, 'inspect.txt'), 'Inspect the project\n')
  const responses = []
  for (let index = 0; index < 4; index++) {
    responses.push(response(protocol, [call(`rejected-${index}`, 'claude_code_Read', { file_path: 'inspect.txt' })]))
    if (index < 3) responses.push(request => {
      assertRejectedResults(protocol, request, [`rejected-${index}`])
      return response(protocol, [call(`corrected-${index}`, 'read_file', { file_path: 'inspect.txt' })])
    })
  }
  const state = { secrets: new Map(), requests: [], responses }, f = await open(directory, protocol, state)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant'), finished = await start(f, session)
    assert.equal(finished.status, 'failed')
    assert.equal(finished.errorCategory, 'invalid-tool-request')
    assert.equal(state.requests.length, 7)
    assert.deepEqual((await f.harness.getRunEvents(finished.id)).filter(event => event.kind === 'tool-started').map(event => event.call.id), ['corrected-0', 'corrected-1', 'corrected-2'])
    assert.equal(finished.resultNodeId, undefined)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

for (const protocol of Object.keys(factories)) for (const identity of ['duplicate', 'overlong'])
  test(`${protocol}: ${identity} tool identities remain fatal before correction or side effects`, { timeout: 15_000 }, async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-tool-identity-')))
    const calls = identity === 'duplicate' ? [call('same', 'write_file', { file_path: 'never.txt', content: 'never' }), call('same', 'read_file', { file_path: 'never.txt' })]
      : [call('x'.repeat(257), 'write_file', { file_path: 'never.txt', content: 'never' })]
    const state = { secrets: new Map(), requests: [], responses: [response(protocol, calls), response(protocol, [])] }
    const f = await open(directory, protocol, state)
    try {
      const session = await f.harness.createSession(f.project.id, 'assistant'), finished = await start(f, session)
      assert.equal(finished.status, 'failed')
      assert.equal(finished.resultNodeId, undefined)
      assert.equal(state.requests.length, 1, 'unreliable native identities cannot be answered as linked correction results')
      assert.equal((await f.harness.getRunEvents(finished.id)).some(event => event.kind === 'tool-started'), false)
      assert.equal(existsSync(join(directory, 'never.txt')), false)
    } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
  })

for (const protocol of Object.keys(factories)) for (const executionFailure of ['unavailable', 'invalid-request'])
  test(`${protocol}: an admitted ${executionFailure} execution failure is terminal and never becomes tool-request correction`, { timeout: 15_000 }, async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-tool-execution-failure-')))
  const state = { secrets: new Map(), requests: [], responses: [response(protocol, [call('accepted', 'write_file', { file_path: 'never.txt', content: 'never' })]), response(protocol, [])] }
  const f = await open(directory, protocol, state)
  try {
    let executions = 0
    f.root.get('tools.files').execute = () => {
      executions++
      writeFileSync(join(directory, 'already-written.txt'), 'The side effect happened before its result was lost')
      const error = executionFailure === 'invalid-request' ? Object.assign(new Error('executor rejected the admitted request'), { category: 'invalid-request' })
        : new Error('execution result unavailable')
      return { result: Promise.reject(error), done: Promise.resolve(), cancel() {} }
    }
    const session = await f.harness.createSession(f.project.id, 'assistant'), finished = await start(f, session)
    assert.equal(finished.status, 'failed')
    assert.equal(finished.errorCategory, executionFailure === 'invalid-request' ? 'invalid-tool-request' : 'tool-unavailable')
    assert.equal(state.requests.length, 1)
    assert.equal(executions, 1)
    assert.equal(readFileSync(join(directory, 'already-written.txt'), 'utf8'), 'The side effect happened before its result was lost')
    assert.equal((await f.harness.getRunEvents(finished.id)).filter(event => event.kind === 'tool-started').length, 1)
    assert.equal(existsSync(join(directory, 'never.txt')), false)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('Chat initial requests send the built-in Computer environment as system and preserve user prompt roles', async () => {
  const protocol = 'chat-completions', directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-chat-environment-')))
  const state = { secrets: new Map(), requests: [], responses: [response(protocol, [])] }
  const f = await open(directory, protocol, state)
  try {
    const context = await f.harness.createPrompt('owner', { name: 'Explicit developer context', kind: 'context', role: 'developer', content: 'Keep my chosen role.' })
    await f.harness.bindPrompt('owner', 'assistant', (await f.harness.publishPrompt('owner', context.id)).id)
    const session = await f.harness.createSession(f.project.id, 'assistant')
    const finished = await start(f, session)
    assert.equal(finished.status, 'completed', JSON.stringify(finished))
    assert.equal(state.requests.length, 1)
    const messages = state.requests[0].messages
    const environment = messages.find(message => message.content.startsWith('Computer execution environment:\n'))
    assert.ok(environment, 'the initial wire request includes the fixed Computer environment')
    assert.equal(environment.role, 'system')
    assert.ok(environment.content.includes(`Operating system: ${process.platform}.`))
    assert.ok(environment.content.includes(`Project directory (JSON string): ${JSON.stringify(directory)}.`))
    assert.deepEqual(messages.map(message => message.role), ['system', 'developer', 'system', 'user'])
    assert.equal(messages[1].content, 'Keep my chosen role.')
    const history = await f.root.get('harness.session-runs').loadNativeHistory(session.id, finished.resultNodeId)
    const fixed = history.initialization.prompts.find(prompt => prompt.documentId === 'builtin:computer-environment')
    assert.equal(fixed.role, 'system')
    assert.equal(fixed.content, environment.content)
    assert.match(fixed.versionId, /^builtin:computer-environment:v2:/)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

for (const protocol of Object.keys(factories)) for (const imageInput of [true, false]) test(`${protocol}: file tools, stdin and tool images continue from committed observations (images=${imageInput})`, { timeout: 15000 }, async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-tool-library-'))), state = { secrets: new Map(), requests: [], responses: [] }
  let f = await open(directory, protocol, state, imageInput)
  try {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#336699' } }).png().toBuffer()
    writeFileSync(join(directory, 'image.png'), png)
    const toolIds = ['codex.exec_command', 'codex.write_stdin', 'claude-code.Write', 'claude-code.Read', 'codex.view_image']
    await grantComputerTools(f.root, f.harness, ['local:computer'], toolIds)
    await f.harness.setAgentTools('assistant', { toolIds, expectedRevision: 0 })
    const session = await f.harness.createSession(f.project.id, 'assistant')
    state.responses.push(response(protocol, [
      call('exec', 'exec_command', { cmd: nodeCommand("process.stdout.write('ready'); process.stdin.once('data', bytes => { process.stdout.write(bytes.toString().trim()); process.exit(0) });"), yield_time_ms: 0 }),
      call('write', 'write_file', { file_path: 'new.txt', content: 'saved text\n' }),
      call('read', 'read_file', { file_path: 'new.txt' }),
      call('image', 'view_image', { path: 'image.png' }),
    ]), request => {
      const wire = JSON.stringify(request)
      const match = wire.replaceAll('\\"', '"').match(/"session_id"\s*:\s*(\d+)/)
      assert.ok(match, wire)
      assert.match(wire, /saved text/)
      if (imageInput) assert.match(wire, new RegExp(png.toString('base64')))
      else assert.match(wire, /image-input-unavailable/)
      return response(protocol, [call('stdin', 'write_stdin', { session_id: Number(match[1]), chars: 'done\n', yield_time_ms: 1000 })])
    }, response(protocol, []))
    const first = await start(f, session)
    assert.equal(first.status, 'completed', JSON.stringify(first))
    assert.equal(readFileSync(join(directory, 'new.txt'), 'utf8'), 'saved text\n')
    const events = await f.harness.getRunEvents(first.id)
    assert.deepEqual(events.filter(event => event.kind === 'tool-observed').map(event => event.name),
      ['exec_command', 'write_file', 'read_file', 'view_image', 'write_stdin'])
    const records = await f.harness.getRunRecords(first.id)
    const encoded = JSON.stringify(records)
    assert.doesNotMatch(encoded, new RegExp(png.toString('base64')))
    const imageRequests = records.filter(record => record.kind === 'request' && record.resourceRefs?.length)
    assert.equal(imageRequests.length, imageInput ? 1 : 0)
    const cleanup = await f.root.get('local-storage').read(reader => reader.all("SELECT observation_json FROM harness_run_operations WHERE run_id = ? AND kind = 'operation'", [first.id]))
    assert.ok(cleanup.some(row => JSON.parse(row.observation_json ?? '{}').result?.environments?.some(environment => environment.environmentId === 'computer' && environment.result.processes)), 'process final exits must be durably observed')
    const history = await f.root.get('harness.session-runs').loadNativeHistory(session.id, first.resultNodeId)
    const environment = history.initialization.prompts.find(prompt => prompt.documentId === 'builtin:computer-environment')
    assert.ok(environment, 'generic command Sessions fix their target shell environment')
    assert.ok(environment.content.includes(`Operating system: ${process.platform}.`))
    assert.ok(environment.content.includes(JSON.stringify(directory)))
    const incompatible = structuredClone(history.initialization)
    incompatible.toolSelection.tools[0].version = '99.0.0'
    await assert.rejects(f.root.get('harness.protocol-agents').prepare({ runId: 'unsupported-tools', sessionId: session.id, modelId: 'default',
      signal: new AbortController().signal, initialization: incompatible, input: { schemaVersion: 1, raw: 'never', text: 'never', template: null },
      history: { ...history, initialization: incompatible } }), { category: 'unsupported-request' })
    await f.harness.setAgentTools('assistant', { toolIds: [], expectedRevision: 1 })
    await f.close(); f = await open(directory, protocol, state, imageInput)
    state.responses.push(response(protocol, []))
    const child = await start(f, session, first.resultNodeId, 'after-restart')
    assert.equal(child.status, 'completed', JSON.stringify(child))
    assert.deepEqual(state.requests.at(-1).tools, state.requests[0].tools)
    if (imageInput) assert.match(JSON.stringify(state.requests.at(-1)), new RegExp(png.toString('base64')))
    assert.deepEqual(await f.harness.getRunRecords(first.id), records)
    const empty = await f.harness.createSession(f.project.id, 'assistant')
    assert.deepEqual(empty.toolSelection.tools, [])
    state.responses.push(response(protocol, []))
    assert.equal((await start(f, empty, null, 'empty')).status, 'completed')
    assert.deepEqual(state.requests.at(-1).tools ?? [], [])
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

for (const protocol of Object.keys(factories)) test(`${protocol}: unselected tool feedback rejects the complete batch before the first file mutation`, async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-tool-admission-')))
  const state = { secrets: new Map(), requests: [], responses: [response(protocol, [
    call('first', 'write_file', { file_path: 'forbidden.txt', content: 'must not exist' }),
    call('second', 'deepseek_harness_write', { file_path: 'also-forbidden.txt', content: 'must not exist' }),
  ]), request => {
    const rejected = assertRejectedResults(protocol, request, ['first', 'second'])
    assert.equal(rejected[0].value.error.reason, 'batch-rejected')
    assert.equal(rejected[1].value.error.reason, 'unknown-tool')
    assert.equal(existsSync(join(directory, 'forbidden.txt')), false)
    assert.equal(existsSync(join(directory, 'also-forbidden.txt')), false)
    return response(protocol, [], 'No rejected batch was executed')
  }] }
  const f = await open(directory, protocol, state)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant')
    assert.deepEqual(session.toolSelection.tools.map(tool => tool.definition.name).sort(), [...defaultToolNames].sort())
    const finished = await start(f, session)
    assert.equal(finished.status, 'completed', JSON.stringify(finished))
    assert.equal(state.requests.length, 2)
    assert.equal(existsSync(join(directory, 'forbidden.txt')), false)
    assert.equal((await f.harness.getRunEvents(finished.id)).filter(event => event.kind === 'tool-started').length, 0)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('a Computer defines its native command, exact grants, environment facts and historical schema independently', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-native-catalog-')))
  const workerDirectory = join(directory, 'worker')
  const protocol = 'chat-completions'
  const state = { workerDirectory, secrets: new Map(), requests: [], responses: [] }
  const seen = []
  const tool = label => ({ toolId: 'machine.explain', version: '1', shell: 'pwsh',
    definition: { name: 'explain', description: label, parameters: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'], additionalProperties: false } },
    execute(input) {
      seen.push([input.workspacePath, input.arguments.task])
      return { result: Promise.resolve({ result: { message: label } }), done: Promise.resolve(), cancel() {} }
    } })
  let worker = await openComputerWorker(workerDirectory, { tools: [tool('native version A')] })
  let f
  try {
    f = await open(directory, protocol, state)
    const offered = await f.harness.environmentTools('assistant')
    assert.deepEqual(offered.map(item => item.toolId), ['machine.explain'])
    assert.deepEqual((await f.root.get('harness.execution-environments').get('assistant')).grants, [])
    const preference = { environmentIds: ['computer'], expectedVersion: 0, toolIdsByTarget: { '["computer","local:computer"]': ['machine.explain'] } }
    await f.harness.setAgentEnvironmentSelection('assistant', preference)
    const session = await f.harness.createSession(f.project.id, 'assistant')
    assert.deepEqual(session.toolSelection.tools.map(item => item.definition), [tool('native version A').definition])
    const pinned = session.toolSelection
    await grantComputerTools(f.root, f.harness, ['local:computer'], ['machine.explain'])
    state.responses.push(response(protocol, [call('run-native', 'explain', { task: 'inspect' })]), response(protocol, []))
    const result = await start(f, session)
    assert.equal(result.status, 'completed', JSON.stringify(result))
    assert.deepEqual(seen, [[directory, 'inspect']])
    const system = state.requests[0].messages.filter(message => message.role === 'system').map(message => message.content).join('\n')
    assert.match(system, /explain defaults to PowerShell 7/)
    assert.doesNotMatch(system, /native version A|exec_command/)
    assert.deepEqual(state.requests[0].tools.map(item => item.function.name), ['explain'])
    assert.deepEqual(nativeToolResults(protocol, state.requests[1]), [{ id: 'run-native', value: { message: 'native version A' } }])
    await f.close()
    await worker.close()
    worker = await openComputerWorker(workerDirectory, { tools: [tool('native version B')] })
    f = await open(directory, protocol, state)
    assert.deepEqual((await f.harness.getSession(session.id)).toolSelection, pinned)
    await assert.rejects(start(f, session, result.resultNodeId, 'continue'), { code: 'history-incompatible' })
    const changed = await f.harness.createSession(f.project.id, 'assistant')
    state.responses.push(response(protocol, []))
    assert.equal((await start(f, changed)).status, 'completed')
    assert.deepEqual(state.requests.at(-1).tools ?? [], [], 'same version with changed definition cannot inherit permission')
    assert.equal(seen.length, 1)
    await f.close()
    await worker.close()
    worker = await openComputerWorker(workerDirectory, { tools: [] })
    f = await open(directory, protocol, state)
    assert.deepEqual(await f.harness.environmentTools('assistant'), [])
    assert.deepEqual((await f.harness.createSession(f.project.id, 'assistant')).toolSelection.tools, [])
  } finally { await f?.close(); await worker.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('a platform query can be selected and granted independently of command execution', { timeout: 30_000 }, async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-os-grants-')))
  const workerDirectory = join(directory, 'worker')
  const prefix = { darwin: 'macos', win32: 'windows', linux: 'linux' }[process.platform]
  const id = prefix + '.system_info', name = prefix + '_system_info', protocol = 'chat-completions'
  const worker = await openComputerWorker(workerDirectory)
  const state = { workerDirectory, secrets: new Map(), requests: [], responses: [] }
  let f
  try {
    f = await open(directory, protocol, state)
    const options = await f.harness.environmentTools('assistant')
    assert.ok(options.some(tool => tool.toolId === id))
    assert.equal((await f.root.get('harness.execution-environments').get('assistant')).grants.some(grant => grant.tool.toolId === id), false)
    await f.harness.setAgentEnvironmentSelection('assistant', { environmentIds: ['computer'], expectedVersion: 0,
      toolIdsByTarget: { '["computer","local:computer"]': [id] } })
    const session = await f.harness.createSession(f.project.id, 'assistant')
    assert.deepEqual(session.toolSelection.tools.map(tool => tool.toolId), [id])
    state.responses.push(response(protocol, []))
    const ungranted = await start(f, session)
    assert.equal(ungranted.status, 'completed')
    assert.deepEqual(state.requests[0].tools ?? [], [])
    await grantComputerTools(f.root, f.harness, ['local:computer'], [id])
    const fresh = await f.harness.createSession(f.project.id, 'assistant')
    state.responses.push(response(protocol, [call('os-check', name, {})]), response(protocol, []))
    const completed = await start(f, fresh)
    assert.equal(completed.status, 'completed', JSON.stringify(completed.error))
    assert.deepEqual(state.requests[1].tools.map(item => item.function.name), [name])
    const [observation] = nativeToolResults(protocol, state.requests[2])
    assert.equal(observation.id, 'os-check')
    assert.ok(observation.value.architecture)
    assert.ok(observation.value.version || observation.value.kernelRelease)
  } finally {
    await f?.close()
    await worker.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
