import { createToolEnvironmentCatalog } from '@anybox/execution-environments/catalog'
import { managedModelTools } from '@anybox/execution-environments/run-policy'
import { bindComputerWorkspaces, computerToolEnvironmentCatalogEntry } from '../packages/app-harness/dist/core/tool-environments/computer.js'
import { portableHistory } from '../packages/app-harness/dist/core/session/portable-history.js'
import { encodePortableHistory } from '../packages/app-harness/dist/core/protocol-agents/portable-history.js'
import { createImageAssetsComponent } from '../packages/app-harness/dist/core/image/component.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import sharp from 'sharp'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@nya/core'
import { createModelsComponent, createModelsStoreComponent, createModelsVaultComponent, unknownCapabilities,
  createResponsesProtocol, createAnthropicMessagesProtocol, createChatCompletionsProtocol, createGeminiInteractionsProtocol } from '@anybox/models'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { createTestHarnessServerCore } from './helpers/harness-server-core.mjs'
import { projectProtocolRecords } from '../packages/app-harness/dist/core/protocol-agents/projection.js'
import { decodeProtocolView } from '../packages/app-harness/dist/core/view/decode.js'
import { runViewEvent } from '../packages/app-harness/dist/core/run/notifications.js'
import { createFixtureApplicationApiComponent } from './helpers/application-api.mjs'
import { seedHarnessModel } from './helpers/configured-models.mjs'
import { sessionInitialization } from './helpers/native-records.mjs'
import { createExchangeRunner } from '../packages/app-harness/dist/core/protocol-agents/shared.js'
import { askUserTool } from '../packages/app-harness/dist/core/run/questions.js'

const factories = { responses: createResponsesProtocol, 'anthropic-messages': createAnthropicMessagesProtocol,
  'chat-completions': createChatCompletionsProtocol, 'gemini-interactions': createGeminiInteractionsProtocol }
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
function answer(protocolId, text) {
  if (protocolId === 'responses') return { id: `response-${text}`, status: 'completed', output: [
    { type: 'message', id: `message-${text}`, role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text, annotations: [] }] }] }
  if (protocolId === 'anthropic-messages') return { id: `message-${text}`, type: 'message', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] }
  if (protocolId === 'gemini-interactions') return { id: `interaction-${text}`, status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text }] }] }
  return { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }] }
}
function toolResponse(protocolId, name = 'bash', id = 'call-1', args = { command: 'printf native-tool-result' }) {
  if (protocolId === 'responses') return { status: 'completed', output: [
    { type: 'reasoning', id: 'reasoning-1', encrypted_content: 'private-encrypted-continuation', summary: [{ type: 'summary_text', text: 'Thinking' }] },
    { type: 'function_call', id: 'item-1', call_id: id, name, arguments: JSON.stringify(args), status: 'completed' }] }
  if (protocolId === 'anthropic-messages') return { type: 'message', role: 'assistant', stop_reason: 'tool_use', content: [
    { type: 'thinking', thinking: 'Thinking', signature: 'private-thinking-signature' },
    { type: 'redacted_thinking', data: 'private-redacted-content' }, { type: 'tool_use', id, name, input: args }] }
  if (protocolId === 'gemini-interactions') return { status: 'requires_action', steps: [
    { type: 'thought', signature: 'private-thought-signature', summary: [{ type: 'text', text: 'Thinking' }] },
    { type: 'function_call', id, name, arguments: args }] }
  return { choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: 'Thinking',
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }
}
async function host(directory, protocolId, state, { search = false, images = false, legacy = false, streaming = false, tools = true, timeoutMs = 5000, http = false, additionalProtocols = [] } = {}) {
  const root = new Context()
  await root.installComponent(createModelsStoreComponent({ path: join(directory, 'models.sqlite') }))
  await root.installComponent(createModelsVaultComponent({ namespace: 'native-app-test', openEntry(_namespace, id) {
    return { async getPassword() { return state.secrets.get(id) }, async setPassword(value) { state.secrets.set(id, value) }, async deleteCredential() { return state.secrets.delete(id) } }
  } }))
  await root.installComponent(createModelsComponent({ requireManagedTools: true }))
  const transport = id => async (url, init) => {
    const body = JSON.parse(init.body)
    state.requests.push(body)
    state.transports?.push({ id, url: String(url), headers: new Headers(init.headers) })
    assert.ok(state.responses.length, 'unexpected provider request')
    const response = state.responses.shift()
    await state.beforeResponse?.()
    return response instanceof Response ? response : json(response)
  }
  const protocol = factories[protocolId]({ fetch: transport(protocolId) })
  root.get('models.protocols').register(legacy ? { ...protocol, descriptor: { ...protocol.descriptor, version: '2.0.0' }, recordFormatVersion: 1,
    effectiveCapabilities: (...args) => ({ ...protocol.effectiveCapabilities(...args), imageInput: false }) } : protocol)
  for (const id of additionalProtocols) root.get('models.protocols').register(factories[id]({ fetch: transport(id) }))
  const settings = root.get('models.settings')
  if (!settings.configuredProviders().length) {
    const capabilities = { ...unknownCapabilities(), tools: { support: tools ? 'supported' : 'unsupported' }, streaming: { support: streaming ? 'supported' : 'unsupported' },
      imageInput: { support: images ? 'supported' : 'unsupported' }, webSearch: { support: search ? 'supported' : 'unknown' } }
    const provider = await settings.createProvider({ name: 'Native provider', connectionHints: { protocolIds: [protocolId] } })
    await settings.createProviderSettings({ providerId: provider.id, name: 'Native connection', enabled: true,
      protocolId, baseUrl: 'https://native.invalid/v1', auth: 'api-key', apiKey: 'private-api-key', timeoutMs })
    const definition = await settings.createModel({ id: 'default', name: 'Native model', providerId: provider.id, remoteModelId: 'native-model', capabilities,
      controls: { temperature: 'unknown' }, modalities: { input: ['text'], output: ['text'] }, limits: {}, connectionHints: { protocolIds: [protocolId] } })
    const value = protocolId === 'anthropic-messages' ? { max_tokens: 4096 } : {}
    if (search) value.tools = protocolId === 'responses' ? [{ type: 'web_search' }] : [{ type: 'web_search_20250305', name: 'web_search' }]
    await settings.createModelSettings({ modelId: definition.id, name: 'Native configuration', enabled: true, capabilities, parameters: { protocolId, formatVersion: 1, value } })
    for (const id of additionalProtocols) await seedHarnessModel(settings, {
      id, protocolId: id, baseUrl: `https://${id}.invalid/v1`, capabilities,
      ...(id === 'anthropic-messages' ? { parameters: { max_tokens: 4096 } } : {}),
    })
  }
  await root.installComponent(createLocalSqliteComponent(join(directory, 'sessions.sqlite')))
  await root.installComponent(createImageAssetsComponent({ directory: (join(directory, 'sessions.sqlite')) + ".images" }))
  const harness = await createTestHarnessServerCore(root, { skillsDirectory: join(directory, 'user-skills'),
    agents: [{ id: 'assistant', instructions: 'Root instructions', modelId: 'default' }] })
  if (search) {
    const authority = root.get('harness.execution-environments')
    const current = await authority.get('assistant')
    const searchTools = (await harness.environmentTools('assistant')).filter(tool => tool.environmentId === 'model-search')
    assert.equal(searchTools.length, 1)
    await authority.set({ agentId: 'assistant', expectedRevision: current.revision, requestId: 'fixture-search',
      tools: [...current.grants.map(grant => grant.tool), ...searchTools] })
    const selection = await harness.getAgentEnvironmentSelection('assistant')
    await harness.setAgentEnvironmentSelection('assistant', {
      expectedVersion: selection.version, environmentIds: [...selection.environmentIds, 'model-search'],
    })
  }
  if (legacy) {
    const registry = root.get('harness.protocol-agents'), prepare = registry.prepare.bind(registry)
    registry.prepare = async input => {
      const program = await prepare(input)
      return { ...program, binding: { ...program.binding, loopVersion: '1.0.0', viewSchemaVersion: 1 } }
    }
  }
  const project = await harness.openProject(directory)
  if (http) await root.installComponent(createFixtureApplicationApiComponent(root, harness.listAgents()))
  return { root, harness, project, settings, ...(http ? { web: root.get('host.http') } : {}), close: () => harness.close() }
}
async function run(f, sessionId, parentNodeId, input, key = input) {
  const accepted = await f.harness.startRun({ sessionId, parentNodeId, input, idempotencyKey: key })
  const settled = await f.harness.waitRun(accepted.id)
  assert.equal(settled.status, 'completed', JSON.stringify(settled))
  return settled
}

function partialStream(protocolId, marker, command) {
  const args = JSON.stringify({ command })
  const events = protocolId === 'responses' ? [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'partial-message', role: 'assistant', content: [] } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } },
    { type: 'response.output_text.delta', output_index: 0, item_id: 'partial-message', content_index: 0, delta: marker },
    { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'partial-tool', call_id: 'unexecuted-call', name: 'bash', arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'partial-tool', delta: args },
  ] : protocolId === 'anthropic-messages' ? [
    { type: 'message_start', message: { type: 'message', id: 'partial-message', role: 'assistant', content: [], stop_reason: null } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: marker } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'unexecuted-call', name: 'bash', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: args } },
  ] : protocolId === 'gemini-interactions' ? [
    { event_type: 'step.start', index: 0, step: { type: 'model_output', content: [] } },
    { event_type: 'step.delta', index: 0, delta: { type: 'text', text: marker } },
    { event_type: 'step.stop', index: 0 },
    { event_type: 'step.start', index: 1, step: { type: 'function_call', id: 'unexecuted-call', name: 'bash', arguments: {} } },
    { event_type: 'step.delta', index: 1, delta: { type: 'arguments_delta', arguments: args } },
  ] : [
    { choices: [{ index: 0, delta: { role: 'assistant', content: marker }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'unexecuted-call', type: 'function', function: { name: 'bash', arguments: args } }] }, finish_reason: null }] },
  ]
  let controller, ended = false
  return {
    response: new Response(new ReadableStream({
      start(value) {
        controller = value
        controller.enqueue(new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')))
      },
      cancel() { ended = true },
    }), { headers: { 'content-type': 'text/event-stream' } }),
    finish() { if (!ended) { ended = true; controller.close() } },
  }
}

async function readRunHTTP(f, path) {
  const response = await fetch(`${f.web.url}/api/v1${path}`)
  assert.equal(response.status, 200)
  return response.json()
}

for (const protocolId of Object.keys(factories)) for (const failure of ['idle timeout', 'stream EOF'])
  test(`${protocolId}: streamed partial content survives ${failure} through HTTP reads and restart without executing tools`, { timeout: 10_000 }, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'anybox-native-stream-failure-'))
    const marker = 'RECEIVED-PARTIAL-ANSWER', sideEffect = join(directory, 'unexecuted-tool.txt')
    const stream = partialStream(protocolId, marker, 'printf forbidden > unexecuted-tool.txt')
    const state = { secrets: new Map(), requests: [], responses: [stream.response] }
    let f = await host(directory, protocolId, state, { streaming: true, timeoutMs: failure === 'idle timeout' ? 200 : 5000, http: true })
    try {
      const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
      let received
      const liveContent = new Promise(resolve => { received = resolve })
      f.root.on(runViewEvent, progress => {
        if (JSON.stringify(progress.frame.payload).includes(marker) && JSON.stringify(progress.frame.payload).includes('unexecuted-call')) received()
      })
      const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Request a streamed answer', idempotencyKey: 'partial' })
      await liveContent
      const live = decodeProtocolView(f.harness.getView(accepted.id))
      assert.equal(live.status, 'provisional')
      assert.match(JSON.stringify(live), /RECEIVED-PARTIAL-ANSWER/)
      if (failure === 'stream EOF') stream.finish()
      const settled = await f.harness.waitRun(accepted.id)
      assert.equal(settled.status, 'failed')
      assert.equal(settled.errorCategory, failure === 'idle timeout' ? 'timeout' : 'invalid-response')
      assert.equal(settled.output, undefined)
      assert.equal(settled.resultNodeId, undefined)
      assert.deepEqual((await f.harness.listNodes(session.id, null)).nodes, [])
      assert.equal((await f.harness.getRunEvents(accepted.id)).some(event => event.kind === 'tool-started'), false)
      assert.equal(existsSync(sideEffect), false)
      const records = await f.harness.getRunRecords(accepted.id)
      assert.ok(records.some(record => record.kind === 'diagnostic' && JSON.stringify(record.payload).includes(marker)))
      assert.equal(records.some(record => record.kind === 'response'), false)
      assert.doesNotMatch(JSON.stringify(records), /private-api-key|Authorization|credentialRef/)

      const assertStoredView = async current => {
        const stored = await readRunHTTP(current, `/runs/${accepted.id}`)
        assert.equal(stored.status, 'failed')
        assert.equal(stored.resultNodeId, undefined)
        const view = decodeProtocolView(await readRunHTTP(current, `/runs/${accepted.id}/view`))
        assert.equal(view.status, 'committed')
        assert.match(JSON.stringify(view), /RECEIVED-PARTIAL-ANSWER/)
        assert.ok(view.exchanges.some(exchange => exchange.nativeState?.diagnostic && exchange.nativeState?.partial))
        assert.doesNotMatch(JSON.stringify(view), /private-api-key|Authorization|credentialRef/)
        return view
      }
      const storedView = await assertStoredView(f)
      await f.close()
      f = await host(directory, protocolId, state, { http: true })
      assert.deepEqual(await f.harness.getRunRecords(accepted.id), records)
      assert.deepEqual(await assertStoredView(f), storedView)
      assert.deepEqual((await f.harness.listNodes(session.id, null)).nodes, [])

      const configuration = f.settings.modelSettings().find(value => value.id === 'default')
      await f.settings.updateModelSettings(configuration.id, { capabilities: { ...configuration.capabilities, streaming: { support: 'unsupported' } } }, configuration.revision)
      state.responses.push(answer(protocolId, 'FRESH-ANSWER'))
      await run(f, session.id, null, 'Fresh root request', 'fresh')
      assert.doesNotMatch(JSON.stringify(state.requests.at(-1)), /RECEIVED-PARTIAL-ANSWER|unexecuted-call/)
      assert.equal(existsSync(sideEffect), false)
    } finally { stream.finish(); await f.close(); rmSync(directory, { recursive: true, force: true }) }
  })

for (const protocolId of Object.keys(factories)) test(`${protocolId}: live request inputs match committed deltas and keep inherited prompts out of new requests`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-native-input-view-'))
  const state = { secrets: new Map(), requests: [], responses: [answer(protocolId, 'ROOT')] }
  const f = await host(directory, protocolId, state), releases = []
  const gateNextResponse = () => {
    let enter, release
    const entered = new Promise(resolve => { enter = resolve }), waiting = new Promise(resolve => { release = resolve })
    state.beforeResponse = () => { enter(); return waiting }
    releases.push(release)
    return { entered, release }
  }
  try {
    const bind = async (kind, role, content) => {
      const document = await f.harness.createPrompt('owner', { name: kind, kind, role, content })
      await f.harness.bindPrompt('owner', 'assistant', (await f.harness.publishPrompt('owner', document.id)).id)
    }
    await bind('context', 'user', 'Literal {{input}} context')
    await bind('task-template', 'user', 'TASK:{{input}}')
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default'), rootGate = gateNextResponse()
    const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'root', idempotencyKey: 'root' })
    await rootGate.entered
    const live = decodeProtocolView(f.harness.getView(accepted.id))
    assert.equal(accepted.protocolBinding.viewSchemaVersion, 2)
    assert.equal(live.envelopeVersion, 1)
    assert.equal(live.viewSchemaVersion, 2)
    assert.equal(live.status, 'provisional')
    assert.deepEqual(live.exchanges[0].inputs.map(({ role, text }) => ({ role, text })), [
      { role: 'system', text: 'Root instructions' }, { role: 'context', text: 'Literal {{input}} context' },
      { role: 'user', text: 'TASK:root' },
    ])
    assert.deepEqual(live.exchanges[0].blocks, [])
    rootGate.release()
    const first = await f.harness.waitRun(accepted.id)
    assert.equal(first.status, 'completed')
    const recorded = projectProtocolRecords(protocolId, await f.harness.getRunRecords(first.id), first.promptSnapshots)
    assert.deepEqual(recorded[0].inputs, live.exchanges[0].inputs)
    assert.doesNotMatch(JSON.stringify([live, recorded]), /private-api-key|signature|base64|credential/)

    await bind('context', 'user', 'Current context changed')
    state.responses.push(answer(protocolId, 'CHILD'))
    const childGate = gateNextResponse()
    const child = await f.harness.startRun({ sessionId: session.id, parentNodeId: first.resultNodeId,
      input: 'Literal {{input}} context', idempotencyKey: 'child' })
    await childGate.entered
    const childLive = decodeProtocolView(f.harness.getView(child.id))
    assert.deepEqual(childLive.exchanges[0].inputs, [{ id: 'input-0', role: 'user', text: 'TASK:Literal {{input}} context' }])
    childGate.release()
    const childSettled = await f.harness.waitRun(child.id)
    assert.equal(childSettled.status, 'completed')
    assert.equal(childSettled.promptSnapshots.find(item => item.kind === 'context').content, 'Literal {{input}} context')
    const childRecorded = projectProtocolRecords(protocolId, await f.harness.getRunRecords(child.id), childSettled.promptSnapshots)
    assert.deepEqual(childRecorded[0].inputs, childLive.exchanges[0].inputs)
    assert.equal(childRecorded[0].inputs.length, 1)
  } finally { releases.forEach(release => release()); await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

for (const protocolId of Object.keys(factories)) test(`${protocolId}: Steer skips an unadmitted tool, then continues a candidate final answer in the same Run`, { timeout: 10000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-native-steer-'))
  const gates = Array.from({ length: 3 }, () => ({ started: Promise.withResolvers(), finish: Promise.withResolvers() }))
  const state = { secrets: new Map(), requests: [], responses: [
    toolResponse(protocolId, 'bash', 'do-not-run', { command: 'printf ran > should-not-exist' }),
    answer(protocolId, 'previous candidate'), answer(protocolId, 'corrected answer'), answer(protocolId, 'child'),
  ], beforeResponse() {
    const gate = gates[state.requests.length - 1]
    gate?.started.resolve()
    return gate?.finish.promise
  } }
  const f = await host(directory, protocolId, state, { http: true })
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'original task', idempotencyKey: 'task' })
    const { inbox } = f.root.get('harness.session-runs')
    const steer = input => inbox.submit(session.id, { delivery: 'steer', runId: accepted.id, idempotencyKey: input, input })
    await gates[0].started.promise
    const first = await steer('only inspect')
    assert.equal(first.status, 'pending')
    assert.equal(state.requests.length, 1)
    gates[0].finish.resolve()
    await gates[1].started.promise
    assert.equal((await inbox.find(session.id, 'only inspect')).status, 'bound')
    assert.equal(existsSync(join(directory, 'should-not-exist')), false)
    await steer('keep the interface')
    await steer('include tests')
    gates[1].finish.resolve()
    await gates[2].started.promise
    assert.equal((await inbox.find(session.id, 'only inspect')).status, 'responded')
    const live = decodeProtocolView(f.harness.getView(accepted.id))
    assert.deepEqual(live.exchanges.at(-1).inputs.map(item => item.text), ['keep the interface', 'include tests'])
    gates[2].finish.resolve()
    const settled = await f.harness.waitRun(accepted.id)
    assert.equal(settled.output, 'corrected answer')
    assert.equal(settled.input, 'original task')
    assert.equal((await f.harness.listRuns(session.id)).length, 1)
    assert.equal((await inbox.find(session.id, 'include tests')).status, 'responded')
    await assert.rejects(steer('too late'))
    const events = await f.harness.getRunEvents(accepted.id)
    assert.deepEqual(events.filter(item => item.kind === 'tool-skipped').map(item => item.call.id), ['do-not-run'])
    assert.ok(!events.some(item => item.kind === 'tool-started' || item.kind === 'tool-observed'))
    const exposed = (await readRunHTTP(f, `/runs/${accepted.id}/events`)).find(event => event.kind === 'tool-skipped')
    assert.equal(exposed.requestId, 'do-not-run')
    assert.equal(exposed.name, 'bash')
    assert.equal(exposed.operationId, events.find(item => item.kind === 'tool-skipped').operationId)
    assert.equal(exposed.result, undefined)
    const records = await f.harness.getRunRecords(accepted.id)
    const history = portableHistory(records)
    assert.deepEqual(history.map(event => event.role), ['user', 'assistant', 'tool', 'user', 'assistant', 'user', 'user', 'assistant'])
    assert.equal(history[2].id, 'do-not-run')
    assert.equal(JSON.parse(history[2].output).error.executed, false)
    assert.equal(JSON.parse(history[2].output).error.code, 'user-steered')
    if (protocolId === 'anthropic-messages') assert.equal(history[2].isError, true)
    for (const target of Object.keys(factories)) {
      const text = JSON.stringify(encodePortableHistory(target, history).items)
      assert.match(text, /user-steered.*only inspect.*previous candidate.*keep the interface.*include tests.*corrected answer/)
    }
    assert.deepEqual(projectProtocolRecords(protocolId, records).at(-1).inputs, live.exchanges.at(-1).inputs)
    await run(f, session.id, settled.resultNodeId, 'continue')
    assert.equal(state.requests.length, 4)
    for (const input of ['only inspect', 'keep the interface', 'include tests']) {
      assert.equal(JSON.stringify(state.requests[3]).split(input).length, 2, 'ancestor steering text occurs exactly once')
    }
  } finally { gates.forEach(gate => gate.finish.resolve()); await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

for (const protocolId of Object.keys(factories)) test(`${protocolId}: native tool history survives Runs, restart and isolated branches`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-native-history-'))
  const state = { secrets: new Map(), requests: [], responses: [toolResponse(protocolId), answer(protocolId, 'ROOT-ANSWER')] }
  let f = await host(directory, protocolId, state)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const first = await run(f, session.id, null, 'ROOT-INPUT')
    assert.match(JSON.stringify(state.requests[1]), /native-tool-result/)
    const rootRecords = await f.harness.getRunRecords(first.id)
    assert.equal(rootRecords.filter(record => record.kind === 'response').length, 2)
    assert.doesNotMatch(JSON.stringify(rootRecords), /private-api-key|Authorization|credentialRef/)
    const safeView = projectProtocolRecords(protocolId, rootRecords)
    assert.doesNotMatch(JSON.stringify(safeView), /private-(encrypted|thinking|redacted|thought)/)
    assert.ok(safeView.every(exchange => !exchange.id.startsWith('tools-')), 'tool observations stay in durable events')
    const expectedTypes = {
      responses: ['responses.reasoning', 'responses.function_call'],
      'anthropic-messages': ['anthropic.thinking', 'anthropic.redacted_thinking', 'anthropic.tool_use'],
      'gemini-interactions': ['gemini.thought', 'gemini.function_call'],
      'chat-completions': ['chat.content', 'chat.tool_call'],
    }
    assert.deepEqual(safeView[0].blocks.map(block => block.type), expectedTypes[protocolId])
    const call = safeView[0].blocks.find(block => block.requestId === 'call-1')
    assert.equal(call.name, 'bash')
    assert.notEqual(call.id, call.requestId, 'presentation identity does not reuse the native call ID')
    assert.equal(safeView[0].nativeState.type, { responses: 'responses.state', 'anthropic-messages': 'anthropic.state',
      'gemini-interactions': 'gemini.state', 'chat-completions': 'chat.state' }[protocolId])
    const history = await f.root.get('harness.session-runs').loadNativeHistory(session.id, first.resultNodeId)
    for (const checkpoint of [null, { ...history.checkpoint, recordFormatVersion: 99 }, { ...history.checkpoint, modelSnapshot: {} }]) {
      await assert.rejects(f.root.get('harness.protocol-agents').prepare({ runId: 'invalid-restore', sessionId: session.id, modelId: 'default',
        signal: new AbortController().signal, initialization: history.initialization, input: { schemaVersion: 1, raw: 'never', text: 'never', template: null },
        history: { ...history, checkpoint } }), { category: 'unsupported-request' })
    }
    await assert.rejects(f.root.get('harness.protocol-agents').prepare({ runId: 'invalid-driver-binding', sessionId: session.id, modelId: 'default',
      signal: new AbortController().signal, initialization: history.initialization, input: { schemaVersion: 1, raw: 'never', text: 'never', template: null },
      history: { ...history, binding: { ...history.binding, driverVersion: 'unknown-version' } } }), { category: 'unsupported-request' })
    for (const mismatch of [{ binding: { ...history.binding, protocolId: 'retired-protocol' } },
      { records: history.records.map((record, index) => index ? record : { ...record, protocolId: 'retired-protocol' }) }]) {
      await assert.rejects(f.root.get('harness.protocol-agents').prepare({ runId: 'invalid-protocol-history', sessionId: session.id, modelId: 'default',
        signal: new AbortController().signal, initialization: history.initialization, input: { schemaVersion: 1, raw: 'never', text: 'never', template: null },
        history: { ...history, ...mismatch } }), { category: 'unsupported-request' })
    }
    state.responses.push(answer(protocolId, 'CHILD-ANSWER'))
    const child = await run(f, session.id, first.resultNodeId, 'CHILD-INPUT')
    assert.equal((JSON.stringify(state.requests.at(-1)).match(/CHILD-INPUT/g) ?? []).length, 1)
    assert.match(JSON.stringify(state.requests.at(-1)), /ROOT-ANSWER/)
    if (protocolId === 'responses') assert.match(JSON.stringify(state.requests.at(-1)), /private-encrypted-continuation/)
    if (protocolId === 'anthropic-messages') assert.match(JSON.stringify(state.requests.at(-1)), /private-thinking-signature/)
    if (protocolId === 'gemini-interactions') assert.match(JSON.stringify(state.requests.at(-1)), /private-thought-signature/)
    const childRecords = await f.harness.getRunRecords(child.id)
    assert.equal(childRecords.length, 2)
    assert.doesNotMatch(JSON.stringify(childRecords[0].payload), /ROOT-ANSWER|private-(encrypted|thinking|thought)/)
    await f.close()
    f = await host(directory, protocolId, state)
    state.responses.push(answer(protocolId, 'RESTART-ANSWER'))
    await run(f, session.id, child.resultNodeId, 'RESTART-INPUT')
    assert.match(JSON.stringify(state.requests.at(-1)), /CHILD-ANSWER/)
    state.responses.push(answer(protocolId, 'SIBLING-ANSWER'))
    await run(f, session.id, first.resultNodeId, 'SIBLING-INPUT')
    assert.doesNotMatch(JSON.stringify(state.requests.at(-1)), /CHILD-INPUT|CHILD-ANSWER|RESTART-INPUT|RESTART-ANSWER/)
    assert.match(JSON.stringify(state.requests.at(-1)), /ROOT-ANSWER/)
    assert.deepEqual(await f.harness.getRunRecords(first.id), rootRecords)
    const connection = f.settings.configuredProviders()[0]
    await f.settings.updateProviderSettings(connection.id, { name: 'Renamed' }, connection.revision)
    state.responses.push(answer(protocolId, 'RENAMED-ANSWER'))
    await run(f, session.id, first.resultNodeId, 'RENAMED-INPUT')
    const renamed = f.settings.configuredProviders()[0]
    await f.settings.updateProviderSettings(renamed.id, { baseUrl: 'https://changed.invalid/v1' }, renamed.revision)
    const before = state.requests.length
    await assert.rejects(f.harness.startRun({ sessionId: session.id, parentNodeId: first.resultNodeId, input: 'REJECT', idempotencyKey: 'scope-changed' }))
    assert.equal(state.requests.length, before)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

for (const images of [false, true]) test(`Anthropic server search resumes across pause_turn and restores ordered blocks (images=${images})`, async () => {
  const protocolId = 'anthropic-messages', directory = mkdtempSync(join(tmpdir(), 'anybox-native-pause-'))
  const paused = { type: 'message', role: 'assistant', stop_reason: 'pause_turn', content: [
    { type: 'server_tool_use', id: 'server-search-1', name: 'web_search', input: { query: 'native search' } }] }
  const complete = { ...answer(protocolId, 'Search answer'), content: [
    { type: 'web_search_tool_result', tool_use_id: 'server-search-1', content: [{ type: 'web_search_result', url: 'https://example.com/source', title: 'Source', encrypted_content: 'private-search-data' }] },
    { type: 'text', text: 'Search answer', citations: [{ type: 'web_search_result_location', url: 'https://example.com/source', title: 'Source', cited_text: 'Search answer', encrypted_index: 'private-search-index' }] }] }
  const state = { secrets: new Map(), requests: [], responses: [paused, complete] }
  let f = await host(directory, protocolId, state, { search: true, images })
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const picture = images ? await importPicture(f, session.id) : undefined
    const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Search', idempotencyKey: 'search', images: picture ? [{ assetId: picture.image.assetId }] : [] })
    const first = await f.harness.waitRun(accepted.id)
    assert.equal(first.status, 'completed')
    if (picture) assert.deepEqual(imageUrls(state.requests[1]), [picture.wire])
    assert.equal(state.requests.length, 2)
    assert.deepEqual(state.requests[1].messages.at(-1).content, paused.content)
    assert.deepEqual(state.requests[1].tools, state.requests[0].tools)
    assert.equal((await f.harness.getRunEvents(first.id)).filter(event => event.kind === 'tool-started').length, 0)
    const records = await f.harness.getRunRecords(first.id), view = projectProtocolRecords(protocolId, records)
    assert.match(JSON.stringify(view), /https:\/\/example.com\/source/)
    assert.doesNotMatch(JSON.stringify(view), /private-search/)
    assert.equal(view[0].nativeState.stopReason, 'pause_turn')
    assert.equal(view[0].blocks[0].type, 'anthropic.server_tool_use')
    assert.equal(view[1].nativeState.stopReason, 'end_turn')
    assert.deepEqual(view[1].blocks.map(block => block.type), ['anthropic.web_search_tool_result', 'anthropic.text'])
    await f.close(); f = await host(directory, protocolId, state)
    state.responses.push(answer(protocolId, 'Restored search'))
    await run(f, session.id, first.resultNodeId, 'Continue')
    assert.match(JSON.stringify(state.requests.at(-1)), /private-search-data/)
    if (picture) assert.deepEqual(imageUrls(state.requests.at(-1)), [picture.wire])
    assert.equal((JSON.stringify(state.requests.at(-1)).match(/server-search-1/g) ?? []).length, 2)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('Responses search records native citations while safe projection exposes clickable sources only', async () => {
  const protocolId = 'responses', directory = mkdtempSync(join(tmpdir(), 'anybox-native-search-'))
  const response = answer(protocolId, 'Source answer')
  response.output.unshift({ type: 'web_search_call', id: 'search-1', status: 'completed', action: { type: 'search', query: 'source' } })
  response.output[1].content[0].annotations.push({ type: 'url_citation', start_index: 0, end_index: 6, url: 'https://example.com/source', title: 'Source' })
  const state = { secrets: new Map(), requests: [], responses: [response] }, f = await host(directory, protocolId, state, { search: true })
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const first = await run(f, session.id, null, 'Search')
    assert.ok(state.requests[0].tools.some(tool => tool.type === 'web_search'))
    assert.equal(state.requests[0].store, false)
    const view = projectProtocolRecords(protocolId, await f.harness.getRunRecords(first.id))
    const message = view[0].blocks.find(block => block.type === 'responses.message')
    assert.equal(message.phase, 'final_answer')
    assert.equal(message.content[0].citations[0].url, 'https://example.com/source')
    assert.equal(view[0].nativeState.status, 'completed')
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('native refusal and truncation are recorded without creating resumable nodes', async () => {
  const cases = [
    ['responses', { ...answer('responses', 'partial'), status: 'incomplete' }],
    ['responses', { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'declined' }] }] }],
    ['anthropic-messages', { ...answer('anthropic-messages', 'partial'), stop_reason: 'max_tokens' }],
    ['anthropic-messages', { ...answer('anthropic-messages', 'declined'), stop_details: { type: 'refusal' } }],
    ['gemini-interactions', { ...answer('gemini-interactions', 'partial'), status: 'incomplete' }],
  ]
  for (const [protocolId, response] of cases) {
    const directory = mkdtempSync(join(tmpdir(), 'anybox-native-refusal-'))
    const state = { secrets: new Map(), requests: [], responses: [response] }, f = await host(directory, protocolId, state)
    try {
      const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
      const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Request', idempotencyKey: 'failure' })
      const settled = await f.harness.waitRun(accepted.id)
      assert.equal(settled.status, 'failed')
      assert.equal(settled.resultNodeId, undefined)
      assert.deepEqual((await f.harness.listNodes(session.id, null)).nodes, [])
      assert.deepEqual((await f.harness.getRunRecords(accepted.id)).find(record => record.kind === 'response').payload, response)
      assert.equal(state.requests.length, 1)
    } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
  }
})

async function importPicture(f, sessionId, color = 'red') {
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: color } }).png().toBuffer()
  const call = f.harness.importImage(sessionId, (async function* () { yield bytes })())
  const image = await call.result; await call.done
  return { image, bytes, wire: `data:image/png;base64,${bytes.toString('base64')}` }
}
const requestMessages = request => request.messages ?? request.input
const imageUrls = request => requestMessages(request).flatMap(message => Array.isArray(message.content)
  ? message.content.flatMap(part => part.type === 'image_url' ? [part.image_url.url] : part.type === 'input_image' ? [part.image_url]
    : part.type === 'image' ? [`data:${part.source?.media_type ?? part.mime_type};base64,${part.source?.data ?? part.data}`] : []) : [])

test('Harness switches four APIs and Keys along the selected branch and reuses each immutable native parent', { timeout: 30_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-branch-continuation-'))
  const chat = 'chat-completions', additionalProtocols = ['responses', 'anthropic-messages', 'gemini-interactions']
  const state = { secrets: new Map(), requests: [], responses: [], transports: [] }
  const open = () => host(directory, chat, state, { images: true, http: true, additionalProtocols })
  let f = await open()
  t.after(async () => { try { await f?.close() } finally { rmSync(directory, { recursive: true, force: true }) } })
  const nativeReads = [], prepare = DatabaseSync.prototype.prepare
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    const statement = prepare.call(this, sql)
    if (sql === 'SELECT * FROM harness_native_records WHERE run_id = ? ORDER BY seq') {
      const read = statement.all.bind(statement)
      statement.all = (...args) => { nativeReads.push(args[0]); return read(...args) }
    }
    return statement
  })
  const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
  const { image, wire } = await importPicture(f, session.id)
  const start = (parentNodeId, input, overrides = {}) => f.harness.startRun({ sessionId: session.id, parentNodeId, input, idempotencyKey: input, ...overrides })
  const finish = async accepted => {
    assert.ok(Number.isSafeInteger(accepted.estimatedInputTokens) && accepted.estimatedInputTokens > 0)
    const run = await f.harness.waitRun(accepted.id)
    assert.equal(run.status, 'completed', JSON.stringify(run))
    return run
  }
  const rootReply = answer(chat, 'ROOT-ANSWER')
  rootReply.choices[0].message.reasoning_content = 'private-chat-reasoning'
  state.responses.push(toolResponse(chat), rootReply)
  const root = await finish(await start(null, 'ROOT-QUESTION', { images: [{ assetId: image.assetId }] }))

  nativeReads.length = 0
  state.responses.push(answer(chat, 'A SIBLING ANSWER'), answer(chat, 'A SIBLING ANSWER'))
  const siblings = await Promise.all(['WARM-SIBLING-A', 'WARM-SIBLING-B'].map(async value => finish(await start(root.resultNodeId, value))))
  assert.ok(siblings.every(sibling => sibling.history.parentNodeId === root.resultNodeId))
  assert.ok(!nativeReads.includes(root.id), 'warm admission and cleanup should not load the parent records')
  const warm = state.requests.find(request => JSON.stringify(request).includes('WARM-SIBLING-A'))
  assert.match(JSON.stringify(warm), /private-chat-reasoning/)
  assert.doesNotMatch(JSON.stringify(warm), /WARM-SIBLING-B/)

  await f.harness.selectSessionModel(session.id, 'responses')
  state.responses.push(toolResponse('responses'), answer('responses', 'RESPONSES-ANSWER'))
  const responses = await finish(await start(root.resultNodeId, 'RESPONSES-QUESTION'))
  state.responses.push(answer('anthropic-messages', 'ANTHROPIC-ANSWER'))
  const anthropic = await finish(await start(responses.resultNodeId, 'ANTHROPIC-QUESTION', { modelId: 'anthropic-messages' }))
  assert.equal((await f.harness.getSession(session.id)).modelId, 'responses', 'a Run override does not change Session selection')
  await f.harness.selectSessionModel(session.id, 'gemini-interactions')
  state.responses.push({ ...answer('gemini-interactions', 'GEMINI-ANSWER'), usage: { total_input_tokens: 1730, total_output_tokens: 41 } })
  const gemini = await finish(await start(anthropic.resultNodeId, 'GEMINI-QUESTION'))
  assert.deepEqual(state.transports.slice(4).map(transport => transport.id), ['responses', 'responses', 'anthropic-messages', 'gemini-interactions'])
  for (const request of state.requests.slice(4)) {
    assert.deepEqual(imageUrls(request), [wire])
    assert.match(JSON.stringify(request), /ROOT-QUESTION.*native-tool-result.*ROOT-ANSWER/)
    assert.doesNotMatch(JSON.stringify(request), /WARM-SIBLING|private-chat-reasoning/)
  }
  assert.match(JSON.stringify(state.requests.at(-1)), /RESPONSES-QUESTION.*RESPONSES-ANSWER.*ANTHROPIC-QUESTION.*ANTHROPIC-ANSWER.*GEMINI-QUESTION/)
  const geminiHistory = await f.root.get('harness.session-runs').loadNativeHistory(session.id, gemini.resultNodeId)
  assert.ok(geminiHistory.applicationPrefix.some(event => event.role === 'tool'))
  assert.deepEqual([...new Set(geminiHistory.records.map(record => record.runId))], [gemini.id])

  state.responses.push(answer('gemini-interactions', 'GEMINI-WARM-ANSWER'))
  const mixedWarm = await finish(await start(gemini.resultNodeId, 'GEMINI-NEXT', { idempotencyKey: 'gemini-warm' }))
  assert.ok(mixedWarm.estimatedInputTokens > 1730)
  const mixedWarmRequest = state.requests.at(-1)

  const chatProvider = f.settings.configuredProviders().find(provider => provider.protocolId === chat)
  await f.settings.setApiKey(chatProvider.id, 'rotated-key-for-test', chatProvider.revision)
  state.responses.push(answer(chat, 'ROTATED-ANSWER'))
  const rotated = await finish(await start(root.resultNodeId, 'ROTATE-QUESTION', { modelId: 'default' }))
  assert.equal(rotated.history.parentNodeId, root.resultNodeId)
  assert.equal(state.transports.at(-1).headers.get('authorization'), 'Bearer rotated-key-for-test')
  assert.deepEqual(imageUrls(state.requests.at(-1)), [wire])
  assert.match(JSON.stringify(state.requests.at(-1)), /ROOT-QUESTION.*native-tool-result.*ROOT-ANSWER.*ROTATE-QUESTION/)
  assert.doesNotMatch(JSON.stringify(state.requests.at(-1)), /private-chat-reasoning|RESPONSES-QUESTION|WARM-SIBLING/)
  const rotatedHistory = await f.root.get('harness.session-runs').loadRunResume(rotated.id)
  assert.ok(rotatedHistory.applicationPrefix.some(event => event.role === 'tool'))
  assert.ok((await f.harness.listNodes(session.id, root.resultNodeId)).nodes.some(node => node.id === responses.resultNodeId))

  await f.close()
  f = undefined
  f = await open()
  nativeReads.length = 0
  state.responses.push(answer('gemini-interactions', 'GEMINI-COLD-ANSWER'))
  const cold = await finish(await start(gemini.resultNodeId, 'GEMINI-NEXT', { idempotencyKey: 'gemini-cold' }))
  assert.ok(nativeReads.includes(gemini.id), 'cold admission reads the native suffix')
  assert.deepEqual(state.requests.at(-1), mixedWarmRequest)
  assert.equal(cold.estimatedInputTokens, mixedWarm.estimatedInputTokens)
  assert.equal((await readRunHTTP(f, `/runs/${cold.id}`)).estimatedInputTokens, cold.estimatedInputTokens)

  const activeChatProvider = f.settings.configuredProviders().find(provider => provider.protocolId === chat)
  await f.settings.updateProviderSettings(activeChatProvider.id, { baseUrl: 'https://other-account.invalid/v1' }, activeChatProvider.revision)
  const priorRequestCount = state.requests.length
  await assert.rejects(start(gemini.resultNodeId, 'REJECT-ENDPOINT-CHANGE', { modelId: 'default' }), { code: 'history-incompatible' })
  assert.equal(state.requests.length, priorRequestCount, 'the former scope anywhere in the selected ancestry prevents retargeting')
})

for (const protocolId of Object.keys(factories)) test(`${protocolId}: images persist through tools, restart, regeneration and isolated branches`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-images-history-'))
  const state = { secrets: new Map(), requests: [], responses: [toolResponse(protocolId), answer(protocolId, 'ROOT')] }
  let f = await host(directory, protocolId, state, { images: true })
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const red = await importPicture(f, session.id), blue = await importPicture(f, session.id, 'blue')
    const template = await f.harness.createPrompt('owner', { name: 'Image task', kind: 'task-template', role: 'user', content: 'Inspect:{{input}}' })
    const published = await f.harness.publishPrompt('owner', template.id)
    await f.harness.bindPrompt('owner', 'assistant', published.id)
    const input = { sessionId: session.id, parentNodeId: null, input: '$&{{input}}', images: [{ assetId: red.image.assetId }], idempotencyKey: 'root' }
    const accepted = await f.harness.startRun(input), first = await f.harness.waitRun(accepted.id)
    assert.equal(first.status, 'completed')
    assert.deepEqual(imageUrls(state.requests[0]), [red.wire])
    assert.deepEqual(imageUrls(state.requests[1]), [red.wire])
    assert.equal(requestMessages(state.requests[0]).at(-1).content[0].text, 'Inspect:$&{{input}}')
    const node = await f.harness.getNode(session.id, first.resultNodeId)
    assert.deepEqual(node.images.map(image => image.assetId), [red.image.assetId])
    assert.equal(node.images[0].expiresAt, undefined)
    const originalRecords = await f.harness.getRunRecords(first.id)
    assert.equal(originalRecords[0].formatVersion, 2)
    assert.equal(originalRecords[0].resourceRefs[0].id, red.image.assetId)
    assert.doesNotMatch(JSON.stringify(originalRecords), /data:image|base64/)
    const rows = await f.root.get('local-storage').read(reader => reader.all('SELECT intent_json FROM harness_run_operations'))
    assert.doesNotMatch(JSON.stringify(rows), /data:image|base64/)
    assert.equal((await f.harness.startRun(input)).id, first.id)
    await assert.rejects(f.harness.startRun({ ...input, images: [{ assetId: blue.image.assetId }] }), { code: 'idempotency-conflict' })
    const other = await f.harness.createSession(f.project.id, 'assistant', 'default')
    await assert.rejects(f.harness.startRun({ ...input, sessionId: other.id, idempotencyKey: 'foreign' }), { code: 'asset-missing' })
    state.responses.push(answer(protocolId, 'BLUE-CHILD'))
    const childInput = { ...input, parentNodeId: first.resultNodeId, input: '', images: [{ assetId: blue.image.assetId }], idempotencyKey: 'child' }
    const child = await f.harness.startRun(childInput)
    assert.equal((await f.harness.waitRun(child.id)).status, 'completed')
    assert.deepEqual(imageUrls(state.requests.at(-1)), [red.wire, blue.wire])
    await f.close(); f = await host(directory, protocolId, state)
    state.responses.push(answer(protocolId, 'SIBLING'))
    await run(f, session.id, first.resultNodeId, 'Continue original')
    assert.deepEqual(imageUrls(state.requests.at(-1)), [red.wire])
    state.responses.push(answer(protocolId, 'REGENERATED'))
    const regenerated = await f.harness.startRun({ ...input, idempotencyKey: 'regenerate' })
    assert.equal((await f.harness.waitRun(regenerated.id)).status, 'completed')
    assert.deepEqual(imageUrls(state.requests.at(-1)), [red.wire])
    const ordered = { ...input, images: [{ assetId: red.image.assetId }, { assetId: blue.image.assetId }], idempotencyKey: 'ordered' }
    state.responses.push(answer(protocolId, 'ORDERED'))
    const pair = await f.harness.startRun(ordered); await f.harness.waitRun(pair.id)
    await assert.rejects(f.harness.startRun({ ...ordered, images: [...ordered.images].reverse() }), { code: 'idempotency-conflict' })
    // Hold both transports open to prove concurrent siblings keep independent image paths.
    let release, arrivals = 0
    const gate = new Promise(resolve => { release = resolve }), start = state.requests.length
    state.beforeResponse = () => { if (++arrivals === 2) release(); return gate }
    state.responses.push(answer(protocolId, 'PARALLEL-RED'), answer(protocolId, 'PARALLEL-BLUE'))
    try {
      const siblings = await Promise.all([red, blue].map((picture, index) => f.harness.startRun({
        ...input, parentNodeId: first.resultNodeId, input: `parallel-${index}`, images: [{ assetId: picture.image.assetId }], idempotencyKey: `parallel-${index}`,
      })))
      const outcomes = await Promise.all(siblings.map(sibling => f.harness.waitRun(sibling.id)))
      assert.ok(outcomes.every(outcome => outcome.status === 'completed'))
      assert.equal(arrivals, 2)
      for (const [index, picture] of [red, blue].entries()) {
        const request = state.requests.slice(start).find(request => requestMessages(request).at(-1).content[0].text === `Inspect:parallel-${index}`)
        assert.deepEqual(imageUrls(request), [red.wire, picture.wire])
        const node = await f.harness.getNode(session.id, outcomes[index].resultNodeId)
        assert.equal(node.parentId, first.resultNodeId)
        assert.deepEqual(node.images.map(image => image.assetId), [picture.image.assetId])
      }
    } finally { release(); delete state.beforeResponse }
    assert.deepEqual(await f.harness.getRunRecords(first.id), originalRecords)
    writeFileSync(join(directory, 'sessions.sqlite.images', `${red.image.assetId}.image`), Buffer.alloc(red.bytes.length))
    const before = state.requests.length
    const corrupt = await f.harness.startRun({ ...input, idempotencyKey: 'corrupt' })
    const failed = await f.harness.waitRun(corrupt.id)
    assert.equal(failed.status, 'failed'); assert.equal(failed.resultNodeId, undefined)
    assert.equal(failed.errorCategory, 'resource-unavailable'); assert.equal(state.requests.length, before)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

for (const protocolId of Object.keys(factories)) test(`${protocolId}: v1 text history gains image input without rewriting prior records`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-images-upgrade-'))
  const state = { secrets: new Map(), requests: [], responses: [answer(protocolId, 'BEFORE')] }
  let f = await host(directory, protocolId, state, { images: true, legacy: true })
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const first = await run(f, session.id, null, 'Old text')
    assert.equal(first.modelSnapshot.capabilities.imageInput, false)
    assert.equal(first.protocolBinding.loopVersion, '1.0.0')
    assert.equal(first.protocolBinding.driverVersion, '2.0.0')
    assert.equal(first.protocolBinding.viewSchemaVersion, 1)
    const original = await f.harness.getRunRecords(first.id)
    assert.ok(original.every(record => record.formatVersion === 1))
    await f.close(); f = await host(directory, protocolId, state)
    const picture = await importPicture(f, session.id)
    state.responses.push(answer(protocolId, 'AFTER'))
    const next = await f.harness.startRun({ sessionId: session.id, parentNodeId: first.resultNodeId, input: '', images: [{ assetId: picture.image.assetId }], idempotencyKey: 'after' })
    assert.equal(next.protocolBinding.viewSchemaVersion, 2, 'display version does not prevent native continuation')
    assert.equal((await f.harness.waitRun(next.id)).status, 'completed')
    assert.deepEqual(imageUrls(state.requests.at(-1)), [picture.wire])
    assert.deepEqual(await f.harness.getRunRecords(first.id), original)
    assert.equal((await f.harness.getRun(first.id)).protocolBinding.viewSchemaVersion, 1, 'old bindings are never rewritten')
    assert.ok(projectProtocolRecords(protocolId, original).some(exchange => exchange.blocks.length), 'old native records project into current dedicated content')
    const history = await f.root.get('harness.session-runs').loadNativeHistory(session.id, (await f.harness.getRun(next.id)).resultNodeId)
    assert.deepEqual([...new Set(history.records.map(record => record.formatVersion))], [1, 2])
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

for (const protocolId of Object.keys(factories)) test(`${protocolId}: image capability is required before Run acceptance`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-images-capability-')), state = { secrets: new Map(), requests: [], responses: [] }
  const f = await host(directory, protocolId, state)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default'), picture = await importPicture(f, session.id)
    await assert.rejects(f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: '', images: [{ assetId: picture.image.assetId }], idempotencyKey: 'image' }), { category: 'unsupported-request' })
    assert.equal(state.requests.length, 0); assert.deepEqual(await f.harness.listRuns(session.id), [])
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

for (const protocolId of ['responses', 'anthropic-messages', 'gemini-interactions']) for (const cancel of [false, true]) test(`${protocolId}: accepted images survive ${cancel ? 'cancellation' : 'failure'} without a success node`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-images-failure-'))
  const state = { secrets: new Map(), requests: [], responses: [cancel ? answer(protocolId, 'late') : { error: { message: 'failed' } }] }
  const f = await host(directory, protocolId, state, { images: true })
  let release, enter
  const entered = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { release = resolve })
  if (cancel) state.beforeResponse = () => { enter(); return gate }
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default'), picture = await importPicture(f, session.id)
    const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: '', images: [{ assetId: picture.image.assetId }], idempotencyKey: 'image' })
    assert.equal((await f.harness.listSessions(f.project.id))[0].title, '1 张图片')
    if (cancel) { await entered; await f.harness.cancelRun(accepted.id); release() }
    const settled = await f.harness.waitRun(accepted.id)
    assert.equal(settled.status, cancel ? 'cancelled' : 'failed'); assert.equal(settled.resultNodeId, undefined)
    assert.deepEqual((await f.harness.listNodes(session.id, null)).nodes, [])
    const read = f.harness.getImage(session.id, picture.image.assetId)
    assert.deepEqual(Buffer.from((await read.result).bytes), picture.bytes); await read.done
    const record = (await f.harness.getRunRecords(accepted.id)).find(record => record.kind === 'request')
    assert.equal(record.resourceRefs[0].id, picture.image.assetId)
    assert.doesNotMatch(JSON.stringify(record), /base64|data:image/)
    const view = projectProtocolRecords(protocolId, await f.harness.getRunRecords(accepted.id), settled.promptSnapshots)
    assert.ok(view.some(exchange => exchange.inputs?.some(input => input.role === 'user' && input.text === '')))
    assert.doesNotMatch(JSON.stringify(view), /base64|data:image|private-api-key/)
  } finally { release(); await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

for (const protocolId of Object.keys(factories)) test(`${protocolId}: project file snapshots survive retry, branches and restart without rereading source`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-native-files-'))
  const state = { secrets: new Map(), requests: [], responses: [answer(protocolId, 'file-root'), answer(protocolId, 'file-child'), answer(protocolId, 'file-regenerated')] }
  let f = await host(directory, protocolId, state, { images: true })
  const joinCall = async call => { try { return await call.result } finally { await call.done } }
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    writeFileSync(join(directory, 'source.txt'), 'FILE-CONTENT-MARKER\nsecond line\n')
    const refs = await joinCall(f.harness.prepareProjectFiles(session.id, 'prepare', [{ kind: 'project-file', path: 'source.txt', range: { start: 1, end: 1 } }]))
    writeFileSync(join(directory, 'source.txt'), 'CHANGED-SOURCE-MARKER')
    const input = { sessionId: session.id, parentNodeId: null, input: '', files: refs.map(file => ({ snapshotId: file.snapshotId })), idempotencyKey: 'file-run' }
    const accepted = await f.harness.startRun(input), first = await f.harness.waitRun(accepted.id)
    assert.equal(first.status, 'completed', JSON.stringify(first)); assert.equal(first.nativeInput.schemaVersion, 3)
    assert.equal((await f.harness.startRun(input)).id, first.id)
    assert.throws(() => f.harness.startRun({ ...input, files: [] }), /input must contain/)
    const sent = JSON.stringify(state.requests[0])
    assert.match(sent, /FILE-CONTENT-MARKER/); assert.doesNotMatch(sent, /CHANGED-SOURCE|second line/)
    assert.ok(!sent.includes(directory))
    const records = await f.harness.getRunRecords(first.id)
    assert.match(JSON.stringify(records), /FILE-CONTENT-MARKER/)
    assert.equal(records.find(record => record.kind === 'request').resourceRefs?.length ?? 0, 0)
    const node = await f.harness.getNode(session.id, first.resultNodeId)
    assert.equal(node.files[0].snapshotId, refs[0].snapshotId)
    const image = await joinCall(f.harness.importImage(session.id, (async function* () { yield await sharp({ create: { width: 1, height: 1, channels: 3, background: 'red' } }).png().toBuffer() })()))
    const child = await f.harness.startRun({ sessionId: session.id, parentNodeId: first.resultNodeId, input: 'follow with image', images: [{ assetId: image.assetId }], idempotencyKey: 'child' })
    assert.equal((await f.harness.waitRun(child.id)).status, 'completed')
    assert.equal(JSON.stringify(state.requests[1]).split('FILE-CONTENT-MARKER').length - 1, 1)
    await f.close(); f = await host(directory, protocolId, state, { images: true })
    const restored = await joinCall(f.harness.getFileSnapshot(session.id, refs[0].snapshotId))
    assert.equal(restored.text, 'FILE-CONTENT-MARKER\n'); assert.equal(restored.file.expiresAt, undefined)
    const regenerated = await f.harness.startRun({ ...input, input: 'regenerate with text', images: [{ assetId: image.assetId }], idempotencyKey: 'regenerated' })
    assert.equal((await f.harness.waitRun(regenerated.id)).status, 'completed')
    assert.match(JSON.stringify(state.requests[2]), /FILE-CONTENT-MARKER/)
    const other = await f.harness.createSession(f.project.id, 'assistant', 'default')
    await assert.rejects(f.harness.startRun({ ...input, sessionId: other.id }), { code: 'file-missing' })
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

for (const cancel of [false, true]) test(`project files remain retained after ${cancel ? 'cancellation' : 'failure'} and template expansion never rewrites file text`, async () => {
  const protocolId = 'chat-completions', directory = mkdtempSync(join(tmpdir(), 'anybox-file-failure-'))
  const state = { secrets: new Map(), requests: [], responses: [cancel ? answer(protocolId, 'late') : { error: { message: 'failed' } }] }
  const f = await host(directory, protocolId, state)
  let release, entered
  const gate = new Promise(resolve => { release = resolve }), started = new Promise(resolve => { entered = resolve })
  if (cancel) state.beforeResponse = () => { entered(); return gate }
  try {
    const template = await f.harness.createPrompt('owner', { name: 'Task', kind: 'task-template', role: 'user', content: 'TASK:{{input}}' })
    await f.harness.bindPrompt('owner', 'assistant', (await f.harness.publishPrompt('owner', template.id)).id)
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    writeFileSync(join(directory, 'file'), 'literal {{input}}')
    const call = f.harness.prepareProjectFiles(session.id, 'prepare', [{ kind: 'project-file', path: 'file' }])
    const [ref] = await call.result; await call.done
    const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'question', files: [{ snapshotId: ref.snapshotId }], idempotencyKey: 'run' })
    if (cancel) { await started; await f.harness.cancelRun(accepted.id); release() }
    const settled = await f.harness.waitRun(accepted.id)
    assert.equal(settled.status, cancel ? 'cancelled' : 'failed'); assert.equal(settled.resultNodeId, undefined)
    const sent = state.requests[0].messages.at(-1).content
    assert.match(sent, /^TASK:question/); assert.match(sent, /literal \{\{input\}\}/)
    const view = projectProtocolRecords(protocolId, await f.harness.getRunRecords(accepted.id), settled.promptSnapshots)
    assert.equal(view[0].inputs.find(input => input.role === 'user').text, sent)
    assert.deepEqual(view[0].blocks, [])
    const read = f.harness.getFileSnapshot(session.id, ref.snapshotId)
    const content = await read.result; await read.done
    assert.equal(content.file.expiresAt, undefined); assert.equal(content.text, 'literal {{input}}')
    assert.deepEqual((await f.harness.listNodes(session.id, null)).nodes, [])
  } finally { release(); await f.close(); rmSync(directory, { recursive: true, force: true }) }
})


test('four native protocols retain the selected workspace alias through calls, results and portable history', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-workspace-aliases-'))
  const protocols = Object.keys(factories), state = { secrets: new Map(), requests: [], responses: [] }
  const f = await host(directory, protocols[0], state, { additionalProtocols: protocols.slice(1) })
  t.after(async () => { try { await f.close() } finally { rmSync(directory, { recursive: true, force: true }) } })
  const catalog = createToolEnvironmentCatalog([{ ...computerToolEnvironmentCatalogEntry, contextualTarget: true }])
  const base = catalog.snapshot(['computer'], { computer: ['read_file'] })
  const workspaces = [{ id: 'a', primary: true, computerAttachmentId: 'attachment-a' }, { id: 'b', primary: false, computerAttachmentId: 'attachment-b' }]
  const toolEnvironments = bindComputerWorkspaces(base, workspaces, id => ({ attachmentId: id, unitId: id + '-worker', epoch: 1,
    state: 'approved', unitKind: 'computer', scope: { kind: 'computer', tools: 'all' } }))
  const selected = toolEnvironments.environments[0].tools, tools = selected.map(entry => entry.definition)
  const initialization = { schemaVersion: 3, toolContractVersion: 'tool-environments-v1', tools, prompts: [],
    toolSelection: { schemaVersion: 1, tools: selected }, toolEnvironments }
  const aliases = ['main__read_file', 'workspace2__read_file']
  for (const [index, protocolId] of protocols.entries()) {
    const controller = new AbortController(), runId = 'workspace-' + protocolId
    state.responses.push(toolResponse(protocolId, aliases[0], 'a', { file_path: 'a.txt' }),
      toolResponse(protocolId, aliases[1], 'b', { file_path: 'b.txt' }), answer(protocolId, 'done'))
    const requestIndex = state.requests.length
    const program = await f.root.get('harness.protocol-agents').prepare({ sessionId: 'two-workspaces', runId, modelId: index === 0 ? 'default' : protocolId,
      initialization, input: { schemaVersion: 1, raw: 'inspect both', text: 'inspect both', template: null }, signal: controller.signal,
      managedTools: { functions: tools, async runSend(_exchangeId, start, signal) {
        const transport = start(signal)
        try { return await transport.result } finally { await transport.done }
      } } })
    const observations = [], records = []
    try {
      const result = await program.execute({ signal: controller.signal, publish() {},
        async perform(descriptor, start) {
          const call = start()
          const value = await call.result
          await call.done
          records.push(...descriptor.observe(value).records.map(record => ({ ...record, runId, protocolId })))
          return value
        },
        async executeTools(requests) {
          return requests.map(request => {
            observations.push(request.name)
            return { name: request.name, result: 'observed ' + request.name }
          })
        },
      })
      assert.equal(result.kind, 'completed', JSON.stringify({ protocolId, result, observations, sent: state.requests.length - requestIndex }))
      assert.deepEqual(observations, aliases)
      assert.deepEqual(state.requests[requestIndex].tools.map(tool => tool.function?.name ?? tool.name), aliases)
      const history = portableHistory(records)
      assert.deepEqual(history.filter(event => event.role === 'tool').map(event => event.name), aliases)
      for (const target of protocols) {
        const encoded = JSON.stringify(encodePortableHistory(target, history).items)
        for (const alias of aliases) {
          assert.ok(encoded.includes('"name":"' + alias + '"'))
          assert.ok(encoded.includes('observed ' + alias))
        }
      }
    } finally { try { await program.close() } finally { program.release() } }
  }
})

const userSkill = body => `---
name: review
description: REVIEW-CATALOG-SUMMARY
allowed-tools: Bash
---
${body}`

const declaredName = tool => tool.function?.name ?? tool.name

for (const protocolId of Object.keys(factories)) test(`${protocolId}: an agent creates the first user skill, reads its source and edits it for the next Run`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-agent-writes-skill-'))
  const source = userSkill('Check the changes.'), replacement = userSkill('Check the changes and verify tests.')
  const state = { secrets: new Map(), requests: [], responses: [
    toolResponse(protocolId, 'create_skill', 'create', { source }), answer(protocolId, 'created'),
  ] }
  const f = await host(directory, protocolId, state)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const first = await run(f, session.id, null, 'Create the review skill')
    assert.ok(state.requests[0].tools.map(declaredName).includes('create_skill'))
    const initial = await f.harness.getSkill('review')
    assert.equal(initial.source, source)
    assert.equal(initial.enabled, true)
    assert.ok((await f.harness.getRunEvents(first.id)).some(event => event.kind === 'tool-observed' && event.name === 'create_skill' && !event.result.error))

    state.responses.push(toolResponse(protocolId, 'read_skill', 'read', { name: 'review' }),
      toolResponse(protocolId, 'update_skill', 'edit', { source: replacement, expectedDigest: initial.digest }),
      answer(protocolId, 'edited'), answer(protocolId, 'applied'))
    const edit = await run(f, session.id, first.resultNodeId, 'Update the review skill to verify tests too')
    assert.ok(state.requests[2].tools.map(declaredName).includes('update_skill'))
    const observations = (await f.harness.getRunEvents(edit.id)).filter(event => event.kind === 'tool-observed')
    assert.deepEqual(observations.map(event => event.name), ['read_skill', 'update_skill'])
    assert.equal(observations[0].result.source, source)
    assert.equal(observations[0].result.digest, initial.digest)
    const updated = await f.harness.getSkill('review')
    assert.equal(updated.source, replacement)
    assert.equal(edit.nativeInput.skills.catalog[0].digest, initial.digest)
    const next = await run(f, session.id, edit.resultNodeId, '/review inspect this')
    assert.equal(next.nativeInput.skills.selected.digest, updated.digest)
    assert.equal(next.nativeInput.skills.selected.instructions, updated.instructions)
    assert.equal(await f.root.get('local-storage').read(reader => reader.get('SELECT COUNT(*) AS count FROM harness_computer_operations').count), 0)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('agent writes cannot overwrite duplicate, concurrently changed or disabled skills', async () => {
  const protocol = 'chat-completions', directory = mkdtempSync(join(tmpdir(), 'anybox-agent-skill-conflicts-'))
  const state = { secrets: new Map(), requests: [], responses: [] }
  const f = await host(directory, protocol, state)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const initial = await f.harness.installSkill(userSkill('Original'))
    const disabledSource = userSkill('Disabled original').replace('name: review', 'name: other')
    const disabled = await f.harness.installSkill(disabledSource)
    await f.harness.setSkillEnabled('other', false, disabled.digest)
    const source = userSkill('Agent version'), concurrent = userSkill('Concurrent version')
    state.responses.push(toolResponse(protocol, 'create_skill', 'duplicate', { source }),
      toolResponse(protocol, 'read_skill', 'read', { name: 'review' }),
      toolResponse(protocol, 'update_skill', 'stale', { source, expectedDigest: initial.digest }),
      toolResponse(protocol, 'update_skill', 'disabled', { source: source.replace('name: review', 'name: other'), expectedDigest: disabled.digest }),
      answer(protocol, 'conflict'))
    state.beforeResponse = async () => {
      if (state.requests.length === 3) await f.harness.installSkill(concurrent, initial.digest)
    }
    const result = await run(f, session.id, null, 'Try creating and editing the review skill')
    const observations = (await f.harness.getRunEvents(result.id)).filter(event => event.kind === 'tool-observed')
    assert.equal(observations[0].result.error.code, 'skill-conflict')
    assert.equal(observations[1].result.digest, initial.digest)
    assert.equal(observations[2].result.error.code, 'skill-conflict')
    assert.ok(observations[3].result.error)
    assert.equal((await f.harness.getSkill('review')).source, concurrent)
    assert.equal((await f.harness.getSkill('other')).source, disabledSource)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

for (const protocolId of Object.keys(factories)) test(`${protocolId}: user skills load on demand, pin content, and follow the next Run without rewriting history`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-run-skills-'))
  const state = { secrets: new Map(), requests: [], responses: [
    answer(protocolId, 'initial'), toolResponse(protocolId, 'read_skill', 'skill-call', { name: 'review' }),
    answer(protocolId, 'automatic'), answer(protocolId, 'manual'), answer(protocolId, 'after-disable'),
  ] }
  let f = await host(directory, protocolId, state)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const base = await run(f, session.id, null, '/tmp is a path')
    const before = state.requests[0].tools
    const installed = await f.harness.installSkill(userSkill('FIRST-SKILL-BODY'))
    let update
    state.beforeResponse = async () => {
      delete state.beforeResponse
      update = await f.harness.installSkill(userSkill('SECOND-SKILL-BODY'), installed.digest)
    }
    const automatic = await run(f, session.id, base.resultNodeId, 'inspect this')
    assert.ok(update)
    const [initial, catalog, lookup] = state.requests
    assert.ok(!initial.tools.map(declaredName).includes('read_skill'))
    assert.doesNotMatch(JSON.stringify(initial), /REVIEW-CATALOG/)
    assert.match(JSON.stringify(catalog), /REVIEW-CATALOG-SUMMARY/)
    assert.doesNotMatch(JSON.stringify(catalog), /FIRST-SKILL-BODY|SECOND-SKILL-BODY|allowed-tools/)
    assert.deepEqual(catalog.tools.filter(tool => !['read_skill', 'update_skill'].includes(declaredName(tool))), before)
    assert.ok(catalog.tools.map(declaredName).includes('read_skill'))
    assert.match(JSON.stringify(lookup), /FIRST-SKILL-BODY/)
    assert.doesNotMatch(JSON.stringify(lookup), /SECOND-SKILL-BODY/)
    const events = await f.harness.getRunEvents(automatic.id)
    assert.deepEqual(events.filter(event => event.kind === 'tool-started').map(event => event.call.name), ['read_skill'])
    assert.equal(await f.root.get('local-storage').read(reader => reader.get('SELECT COUNT(*) AS count FROM harness_computer_operations').count), 0)
    const manual = await run(f, session.id, automatic.resultNodeId, '/review follow-up')
    assert.equal(manual.nativeInput.skills.selected.digest, update.digest)
    assert.match(JSON.stringify(state.requests[3]), /SECOND-SKILL-BODY/)
    assert.equal(manual.input, '/review follow-up')
    await f.harness.setSkillEnabled('review', false, update.digest)
    await assert.rejects(f.harness.startRun({ sessionId: session.id, parentNodeId: null,
      input: '/review new', idempotencyKey: 'disabled' }), { code: 'skill-missing' })
    assert.equal((await f.harness.startRun({ sessionId: session.id, parentNodeId: automatic.resultNodeId,
      input: '/review follow-up', idempotencyKey: '/review follow-up' })).id, manual.id)
    await f.close()
    f = await host(directory, protocolId, state)
    await f.harness.removeSkill('review', update.digest)
    const last = await run(f, session.id, manual.resultNodeId, 'history only')
    assert.deepEqual(last.nativeInput.skills?.catalog ?? [], [])
    assert.equal(last.nativeInput.skills?.selected, undefined)
    assert.deepEqual(state.requests[4].tools, before)
    for (const marker of ['FIRST-SKILL-BODY', 'SECOND-SKILL-BODY']) {
      assert.equal(JSON.stringify(state.requests[4]).split(marker).length, 2)
    }
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('a text-only model can use an explicit user skill without changing the raw message or exposing sibling documents', async () => {
  const protocol = 'chat-completions'
  const directory = mkdtempSync(join(tmpdir(), 'anybox-text-skill-'))
  const state = { secrets: new Map(), requests: [], responses: [answer(protocol, 'ordinary'), answer(protocol, 'selected')] }
  const f = await host(directory, protocol, state, { tools: false })
  try {
    await f.harness.installSkill(userSkill('SELECTED-TEXT-ONLY'))
    await f.harness.installSkill(userSkill('UNRELATED-SKILL').replace('name: review', 'name: other'))
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const base = await run(f, session.id, null, '/review/sample is a path')
    const selected = await run(f, session.id, base.resultNodeId, '/review\nFollow these steps')
    assert.equal(selected.nativeInput.raw, '/review\nFollow these steps')
    assert.equal(selected.nativeInput.skills.selected.name, 'review')
    assert.doesNotMatch(JSON.stringify(state.requests[0]), /(?:read|create|update)_skill|SELECTED-TEXT-ONLY|REVIEW-CATALOG/)
    assert.match(JSON.stringify(state.requests[1]), /SELECTED-TEXT-ONLY/)
    assert.doesNotMatch(JSON.stringify(state.requests[1]), /(?:read|create|update)_skill|UNRELATED-SKILL|REVIEW-CATALOG/)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('read_skill is limited to enabled names and cannot access files, disabled siblings or an unpinned revision', async () => {
  const protocol = 'chat-completions'
  const directory = mkdtempSync(join(tmpdir(), 'anybox-only-user-skills-'))
  const state = { secrets: new Map(), requests: [], responses: [
    toolResponse(protocol, 'read_skill', 'no-path', { name: '../other' }),
    toolResponse(protocol, 'read_skill', 'disabled', { name: 'other' }), answer(protocol, 'done'),
  ] }
  const f = await host(directory, protocol, state)
  try {
    const installed = await f.harness.installSkill(userSkill('ENABLED-UNUSED'))
    const disabled = await f.harness.installSkill(userSkill('DISABLED-BODY').replace('name: review', 'name: other').replace('REVIEW-CATALOG-SUMMARY', 'PRIVATE-DESCRIPTION'))
    await f.harness.setSkillEnabled('other', false, disabled.digest)
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const result = await run(f, session.id, null, 'read test')
    assert.match(JSON.stringify(state.requests[2]), /skill-missing/)
    assert.doesNotMatch(JSON.stringify([state.requests, result.nativeInput]), /PRIVATE-DESCRIPTION|DISABLED-BODY|ENABLED-UNUSED/)
    const { readRunSkill, prepareRunSkills } = await import('../packages/app-harness/dist/core/skill/runtime.js')
    await f.harness.installSkill(userSkill('AFTER-RESTART'), installed.digest)
    const docs = await f.root.get('harness.skills').snapshot(new AbortController().signal)
    const request = { id: 'lookup', name: 'read_skill', arguments: { name: 'review' } }
    assert.equal(readRunSkill(result.nativeInput, docs, request).result.error.code, 'skill-version-unavailable')
    const collision = prepareRunSkills(undefined, docs, [{ name: 'read_skill', parameters: {} }], true)
    assert.deepEqual(collision?.catalog ?? [], [])
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('adding a skill to legacy history without a managed tool fingerprint rebuilds the declarations', async () => {
  const protocol = 'chat-completions'
  const directory = mkdtempSync(join(tmpdir(), 'anybox-skills-legacy-'))
  const state = { secrets: new Map(), requests: [], responses: [answer(protocol, 'original'), answer(protocol, 'fresh')] }
  let f = await host(directory, protocol, state)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const first = await run(f, session.id, null, 'legacy input')
    await f.close()
    f = await host(directory, protocol, state)
    // Supply the pre-managed snapshot shape at the read boundary. No persisted records are changed.
    const records = f.root.get('harness.session-runs')
    const load = records.loadNativeHistory.bind(records)
    records.loadNativeHistory = async (...args) => {
      const history = await load(...args)
      const { managedToolFingerprint, ...modelSnapshot } = history.modelSnapshot
      return { ...history, modelSnapshot, checkpoint: { ...history.checkpoint, modelSnapshot } }
    }
    await f.harness.installSkill(userSkill('on demand'))
    await run(f, session.id, first.resultNodeId, 'current input')
    assert.match(JSON.stringify(state.requests[1]), /legacy input/)
    assert.match(JSON.stringify(state.requests[1].tools), /read_skill/)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

async function untilEvent(f, runId, match) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const found = (await f.harness.getRunEvents(runId))?.find(match)
    if (found) return found
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('the Run did not reach the expected event')
}
const asksUser = event => event.kind === 'tool-started' && event.call.name === 'ask_user'

test('Steer waits for an admitted ask_user and skips the next call in its batch', { timeout: 10000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-steer-question-'))
  const protocol = 'chat-completions'
  const mixed = toolResponse(protocol, 'ask_user', 'ask', { question: 'Which database?' })
  mixed.choices[0].message.tool_calls.push(...toolResponse(protocol, 'bash', 'next', { command: 'printf ran > should-not-exist' }).choices[0].message.tool_calls)
  const state = { secrets: new Map(), requests: [], responses: [mixed, answer(protocol, 'chosen')] }
  const f = await host(directory, protocol, state)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const run = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Ask me', idempotencyKey: 'mixed', questions: true })
    const question = await untilEvent(f, run.id, asksUser)
    await f.root.get('harness.session-runs').inbox.submit(session.id, {
      delivery: 'steer', runId: run.id, idempotencyKey: 'steer', input: 'do not write',
    })
    assert.equal(state.requests.length, 1)
    await f.harness.answerQuestion(run.id, { operationId: question.operationId }, 'SQLite')
    assert.equal((await f.harness.waitRun(run.id)).status, 'completed')
    assert.equal(existsSync(join(directory, 'should-not-exist')), false)
    const [answer, skip, steer] = state.requests[1].messages.slice(-3)
    assert.equal(answer.tool_call_id, 'ask')
    assert.deepEqual(JSON.parse(answer.content), { answer: 'SQLite' })
    assert.equal(skip.tool_call_id, 'next')
    assert.equal(JSON.parse(skip.content).error.executed, false)
    assert.deepEqual(steer, { role: 'user', content: 'do not write' })
    assert.deepEqual((await f.harness.getRunEvents(run.id)).filter(event => event.kind === 'tool-started').map(event => event.call.id), ['ask'])
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('a blank built-in ask_user rejects the entire batch before any side effect and accepts a corrected question', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-ask-user-blank-batch-'))
  const protocol = 'chat-completions'
  const mixed = toolResponse(protocol, 'bash', 'companion', { command: 'printf ran > should-not-exist' })
  mixed.choices[0].message.tool_calls.push(...toolResponse(protocol, 'ask_user', 'blank', { question: '   ' }).choices[0].message.tool_calls)
  const state = { secrets: new Map(), requests: [], responses: [mixed,
    toolResponse(protocol, 'ask_user', 'corrected', { question: '  Which database?  ' }), answer(protocol, 'chosen')] }
  const f = await host(directory, protocol, state)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const run = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Ask me', idempotencyKey: 'mixed', questions: true })
    const started = await untilEvent(f, run.id, event => asksUser(event) || event.kind === 'terminal')
    assert.equal(started.call?.id, 'corrected')
    assert.equal(existsSync(join(directory, 'should-not-exist')), false)
    const feedback = state.requests[1].messages.filter(message => message.role === 'tool')
    assert.deepEqual(feedback.map(message => [message.tool_call_id, JSON.parse(message.content).error.reason]),
      [['companion', 'batch-rejected'], ['blank', 'invalid-arguments']])
    assert.ok(feedback.every(message => JSON.parse(message.content).error.executed === false))
    await f.harness.answerQuestion(run.id, 'corrected', 'SQLite')
    assert.equal((await f.harness.waitRun(run.id)).status, 'completed')
    const events = await f.harness.getRunEvents(run.id)
    assert.deepEqual(events.filter(event => event.kind === 'tool-started').map(event => event.call.id), ['corrected'])
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('a whitespace-only built-in ask_user never waits and consumes the normal correction budget', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-ask-user-blank-'))
  const protocol = 'chat-completions'
  const state = { secrets: new Map(), requests: [], responses: ['   ', '\t', '\r\n', '\u3000'].map((question, index) =>
    toolResponse(protocol, 'ask_user', 'blank-' + index, { question })) }
  const f = await host(directory, protocol, state)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const run = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Ask me', idempotencyKey: 'blank', questions: true })
    const event = await untilEvent(f, run.id, event => asksUser(event) || event.kind === 'terminal')
    assert.equal(event.kind, 'terminal')
    assert.equal(event.errorCategory, 'invalid-tool-request')
    assert.equal(state.requests.length, 4)
    for (const request of state.requests.slice(1)) {
      const feedback = JSON.parse(request.messages.at(-1).content).error
      assert.equal(feedback.reason, 'invalid-arguments')
      assert.match(feedback.message, /non-whitespace/)
    }
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('an environment ask_user with the same schema keeps its own whitespace semantics', async () => {
  const calls = [{ id: 'env', name: 'ask_user', arguments: { question: '   ' } }]
  const host = { signal: new AbortController().signal, async executeTools(requests) {
    assert.deepEqual(requests, calls)
    return [{ name: 'ask_user', result: 'environment result' }]
  } }
  const runner = createExchangeRunner({ capabilities: { tools: true } }, host, { runId: 'r', sessionId: 's' },
    [], [], undefined, { allowedTools: [structuredClone(askUserTool)] })
  assert.deepEqual(await runner.tools(calls), [{ name: 'ask_user', result: 'environment result' }])
})

for (const answered of [false, true]) test(`resuming an admitted legacy blank question ${answered ? 'reuses its answer' : 'fails without waiting or requesting a correction'}`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-ask-user-legacy-'))
  const protocol = 'chat-completions', id = 'old-question'
  const call = { id: 'blank', name: 'ask_user', arguments: { question: '   ' } }
  const state = { secrets: new Map(), requests: [], responses: [toolResponse(protocol, call.name, call.id, call.arguments), answer(protocol, 'done')] }
  let f = await host(directory, protocol, state)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const records = f.root.get('harness.session-runs'), initialization = sessionInitialization(session)
    const access = { agentId: session.agentId, functions: [] }
    const input = { sessionId: session.id, parentNodeId: null, input: 'Choose', idempotencyKey: id, questions: true }
    const program = await f.root.get('harness.protocol-agents').prepare({ sessionId: session.id, runId: id, modelId: 'default',
      initialization, signal: new AbortController().signal, managedTools: managedModelTools(f.root.get('harness.execution-environments'), id, access, initialization),
      input: { schemaVersion: 3, raw: input.input, text: input.input, template: null, images: [], files: [], questions: { version: 1 } } })
    try {
      await records.registerRun(id, input, 'now', [], program.modelSnapshot, { binding: program.binding, initialization, input: program.input,
        parentContextRef: null, access, selectionVersion: session.environmentSelection.version })
      // Save a real protocol response, then reproduce the previous owner's admitted batch through the ledger ports.
      await program.execute({ signal: program.signal, publish() {}, async perform(descriptor, start) {
        await records.startOperation(id, descriptor, 'now', 1)
        const model = start()
        const reply = await model.result.finally(() => model.done)
        await records.observeOperation(id, descriptor.id, { kind: 'value', ...descriptor.observe(reply) }, 'now', 1)
        const operationId = `${id}:tool:${reply.exchangeId}:0`
        await records.saveRunResume(id, 1, { batch: { id: reply.exchangeId, requests: [call], operationIds: [operationId] } }, 'now')
        await records.startOperation(id, { id: operationId, kind: 'tool', tool: call,
          intent: { name: call.name, requestId: call.id, arguments: call.arguments } }, 'now', 1)
        if (answered) await records.observeOperation(id, operationId, { kind: 'value', tool: { name: call.name, result: { answer: 'SQLite' } } }, 'now', 1)
        throw new Error('previous owner exited')
      } })
    } finally { try { await program.close() } finally { program.release() } }
    const original = await f.harness.getRunEvents(id)
    assert.equal(original.at(-1).kind, answered ? 'tool-observed' : 'tool-started')
    await f.close()
    f = await host(directory, protocol, state)
    const terminal = await untilEvent(f, id, event => event.kind === 'terminal')
    assert.equal(terminal.status, answered ? 'completed' : 'failed')
    assert.equal(terminal.errorCategory, answered ? undefined : 'invalid-tool-request')
    assert.equal(state.requests.length, answered ? 2 : 1)
    if (answered) assert.deepEqual(JSON.parse(state.requests[1].messages.at(-1).content), { answer: 'SQLite' })
    const events = await f.harness.getRunEvents(id)
    assert.deepEqual(events.slice(0, original.length), original)
    assert.equal(events.filter(asksUser).length, 1)
    assert.deepEqual(events.filter(event => event.kind === 'tool-failed').map(event => event.category), answered ? [] : ['invalid-tool-request'])
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

for (const protocolId of Object.keys(factories)) test(`${protocolId}: ask_user waits for the user's answer and returns it to the model`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-ask-user-'))
  const question = { question: 'Which database should the service use?', options: ['SQLite', 'PostgreSQL'] }
  const state = { secrets: new Map(), requests: [], responses: [answer(protocolId, 'plain'),
    toolResponse(protocolId, 'ask_user', 'ask', question), answer(protocolId, 'chosen')] }
  const f = await host(directory, protocolId, state)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    // A client that has not declared it can answer never receives the tool.
    const plain = await run(f, session.id, null, 'No question here')
    assert.ok(!state.requests[0].tools.map(declaredName).includes('ask_user'))
    assert.equal(plain.nativeInput.questions, undefined)

    const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: plain.resultNodeId, input: 'Pick the database with me',
      idempotencyKey: 'question', questions: true })
    const started = await untilEvent(f, accepted.id, asksUser)
    assert.ok(state.requests[1].tools.map(declaredName).includes('ask_user'))
    assert.deepEqual(started.call.arguments, question)
    assert.equal(state.requests.length, 2, 'the Run waits without another model request')
    // A retry joins the first answer; a different concurrent answer loses.
    const [first, retry, other] = await Promise.allSettled([f.harness.answerQuestion(accepted.id, 'ask', '  PostgreSQL  '),
      f.harness.answerQuestion(accepted.id, 'ask', 'PostgreSQL'), f.harness.answerQuestion(accepted.id, 'ask', 'SQLite')])
    assert.deepEqual(first.value, { requestId: 'ask', answer: 'PostgreSQL' })
    assert.deepEqual(retry.value, { requestId: 'ask', answer: 'PostgreSQL' })
    assert.equal(other.reason.code, 'question-answered')
    const settled = await f.harness.waitRun(accepted.id)
    assert.equal(settled.status, 'completed', JSON.stringify(settled))
    assert.deepEqual(settled.nativeInput.questions, { version: 1 })
    assert.match(JSON.stringify(state.requests[2]), /PostgreSQL/)
    const observed = (await f.harness.getRunEvents(accepted.id)).filter(event => event.kind === 'tool-observed')
    assert.deepEqual(observed.map(event => [event.name, event.result]), [['ask_user', { answer: 'PostgreSQL' }]])
    await assert.rejects(f.harness.answerQuestion(accepted.id, 'ask', 'PostgreSQL'), { code: 'question-not-pending' })
    await assert.rejects(f.harness.answerQuestion('missing-run', 'ask', 'PostgreSQL'), { code: 'run-not-found' })
    assert.equal(await f.root.get('local-storage').read(reader => reader.get('SELECT COUNT(*) AS count FROM harness_computer_operations').count), 0)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('a model without tool support never receives ask_user even when the client can answer', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-ask-user-no-tools-'))
  const state = { secrets: new Map(), requests: [], responses: [answer('chat-completions', 'plain')] }
  const f = await host(directory, 'chat-completions', state, { tools: false })
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Hello', idempotencyKey: 'plain', questions: true })
    const settled = await f.harness.waitRun(accepted.id)
    assert.equal(settled.status, 'completed')
    assert.equal(settled.nativeInput.questions, undefined)
    assert.ok(!(state.requests[0].tools ?? []).map(declaredName).includes('ask_user'))
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('cancelling a Run while ask_user waits settles it without a tool result and refuses a late answer', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-ask-user-cancel-'))
  const state = { secrets: new Map(), requests: [], responses: [toolResponse('chat-completions', 'ask_user', 'ask', { question: 'Proceed?' })] }
  const f = await host(directory, 'chat-completions', state)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Ask first', idempotencyKey: 'cancel', questions: true })
    await untilEvent(f, accepted.id, asksUser)
    await f.harness.cancelRun(accepted.id)
    const settled = await f.harness.waitRun(accepted.id)
    assert.equal(settled.status, 'cancelled')
    const events = await f.harness.getRunEvents(accepted.id)
    assert.ok(events.some(event => event.kind === 'tool-failed' && event.name === 'ask_user' && event.category === 'tool-cancelled'))
    assert.ok(!events.some(event => event.kind === 'tool-observed'))
    await assert.rejects(f.harness.answerQuestion(accepted.id, 'ask', 'yes'), { code: 'question-not-pending' })
    assert.equal(state.requests.length, 1, 'no model request follows a cancelled question')
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('closing the service while ask_user waits stops the Run instead of waiting for an answer', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-ask-user-close-'))
  const state = { secrets: new Map(), requests: [], responses: [toolResponse('chat-completions', 'ask_user', 'ask', { question: 'Proceed?' })] }
  let f = await host(directory, 'chat-completions', state)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default')
    const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Ask first', idempotencyKey: 'close', questions: true })
    await untilEvent(f, accepted.id, asksUser)
    await f.close()
    f = await host(directory, 'chat-completions', state)
    const stored = await f.harness.getRun(accepted.id)
    assert.equal(stored.status, 'cancelled')
    await assert.rejects(f.harness.answerQuestion(accepted.id, 'ask', 'yes'), { code: 'question-not-pending' })
    assert.equal(state.requests.length, 1)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})
