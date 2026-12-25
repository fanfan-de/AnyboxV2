import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Context } from '@nya/core'
import { createModelsComponent, createModelsStoreComponent, createModelsVaultComponent, unknownCapabilities,
  createResponsesProtocol, createAnthropicMessagesProtocol, createChatCompletionsProtocol, createGeminiInteractionsProtocol } from '@anybox/models'
import { createLocalSqliteComponent } from '../../packages/storage-sqlite/dist/sqlite.js'
import { createImageAssetsComponent } from '../../packages/app-harness/dist/core/image/component.js'
import { createLocalComputerWorkerComponent } from '../../packages/app-harness/dist/core/computer/worker-client.js'
import { createTestHarnessServerCore, nodeScriptRuntime } from './harness-server-core.mjs'
import { createFixtureApplicationApiComponent } from './application-api.mjs'
import { createHostAccessComponent, hostAccessServiceKey } from '../../packages/host/dist/access.js'

export const nativeProtocolIds = ['responses', 'anthropic-messages', 'chat-completions', 'gemini-interactions']
const factories = { responses: createResponsesProtocol, 'anthropic-messages': createAnthropicMessagesProtocol,
  'chat-completions': createChatCompletionsProtocol, 'gemini-interactions': createGeminiInteractionsProtocol }
export const jsonResponse = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

function usage(protocolId, inputTokens) {
  if (inputTokens === undefined) return {}
  if (protocolId === 'chat-completions') return { usage: { prompt_tokens: inputTokens, completion_tokens: 1 } }
  if (protocolId === 'gemini-interactions') return { usage: { total_input_tokens: inputTokens, total_output_tokens: 1 } }
  return { usage: { input_tokens: inputTokens, output_tokens: 1 } }
}

/** A completed text answer in each protocol's native terminal shape, optionally with a measured input size. */
export function nativeAnswer(protocolId, text, inputTokens) {
  const measured = usage(protocolId, inputTokens)
  if (protocolId === 'responses') return { id: `response-${text}`, status: 'completed', ...measured, output: [
    { type: 'message', id: `message-${text}`, role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text, annotations: [] }] }] }
  if (protocolId === 'anthropic-messages') return { id: `message-${text}`, type: 'message', role: 'assistant', stop_reason: 'end_turn', ...measured, content: [{ type: 'text', text }] }
  if (protocolId === 'gemini-interactions') return { id: `interaction-${text}`, status: 'completed', ...measured, steps: [{ type: 'model_output', content: [{ type: 'text', text }] }] }
  return { ...measured, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }] }
}

/** Text the model receives, in request order, for assertions that do not depend on a protocol's item shape. */
export function requestTexts(protocolId, body) {
  const items = protocolId === 'anthropic-messages' || protocolId === 'chat-completions' ? body.messages : body.input
  const text = value => typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(part => typeof part?.text === 'string' ? [part.text] : []) : []
  return items.flatMap(item => [...text(item.content), ...(typeof item.output === 'string' ? [item.output] : [])])
}

/**
 * One Models root with real protocol drivers over a scripted transport, and the harness server core on top.
 * `state.responses` is consumed in order; `state.requests` records every provider request body.
 * `state.route(body, protocolId)` may answer a request itself; returning undefined falls back to the queue.
 */
export async function nativeHarness(directory, state, { protocolId = 'chat-completions', models = [{ id: 'default' }], streaming = false,
  timeoutMs = 5000, http = false, authenticated = false, agentModelId = models[0].id, agent = {}, core = {}, useLoopTools = true, imageInput = false, workerDirectory, scripts = false, retryDelaysMs = [] } = {}) {
  state.requests ??= []; state.responses ??= []; state.secrets ??= new Map()
  const root = new Context()
  await root.installComponent(createModelsStoreComponent({ path: join(directory, 'models.sqlite') }))
  await root.installComponent(createModelsVaultComponent({ namespace: 'native-harness-test', openEntry(_namespace, id) {
    return { async getPassword() { return state.secrets.get(id) }, async setPassword(value) { state.secrets.set(id, value) }, async deleteCredential() { return state.secrets.delete(id) } }
  } }))
  await root.installComponent(createModelsComponent({ requireManagedTools: true, retryDelaysMs }))
  const protocols = [...new Set(models.map(model => model.protocolId ?? protocolId))]
  const transport = id => async (url, init) => {
    const body = JSON.parse(init.body)
    state.requests.push(body)
    state.transports?.push({ id, url: String(url) })
    const gate = state.gate?.(body, id)
    if (gate) await Promise.race([gate, new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }))])
    // A route answers by request content when background work makes the request order nondeterministic.
    const routed = await state.route?.(body, id)
    if (routed === undefined) assert.ok(state.responses.length, 'unexpected provider request')
    const response = routed ?? state.responses.shift()
    const value = typeof response === 'function' ? await response(body, id) : response
    return value instanceof Response ? value : jsonResponse(value)
  }
  for (const id of protocols) root.get('models.protocols').register(factories[id]({ fetch: transport(id) }))
  const settings = root.get('models.settings')
  if (!settings.configuredProviders().length) {
    const capabilities = { ...unknownCapabilities(), tools: { support: 'supported' }, streaming: { support: streaming ? 'supported' : 'unsupported' },
      ...(imageInput ? { imageInput: { support: 'supported' } } : {}) }
    for (const id of protocols) {
      const provider = await settings.createProvider({ id: `${id}-provider`, name: `${id} provider`, connectionHints: { protocolIds: [id] } })
      await settings.createProviderSettings({ providerId: provider.id, name: `${id} connection`, enabled: true,
        protocolId: id, baseUrl: `https://${id}.invalid/v1`, auth: 'api-key', apiKey: 'private-api-key', timeoutMs })
    }
    for (const model of models) {
      const id = model.protocolId ?? protocolId
      // A saved hosted search tool is part of the model's parameters, as the settings UI stores it.
      const declared = model.search ? { ...capabilities, webSearch: { support: 'supported' } } : capabilities
      const hosted = !model.search ? {} : { tools: id === 'responses' ? [{ type: 'web_search' }] : [{ type: 'web_search_20250305', name: 'web_search' }] }
      const definition = await settings.createModel({ id: model.id, name: model.id, providerId: `${id}-provider`, remoteModelId: `remote-${model.id}`, capabilities: declared,
        controls: { temperature: 'unknown' }, modalities: { input: ['text', ...(imageInput ? ['image'] : [])], output: ['text'] },
        limits: model.context === undefined ? {} : { context: model.context }, connectionHints: { protocolIds: [id] } })
      await settings.createModelSettings({ modelId: definition.id, name: model.id, enabled: true, capabilities: declared,
        parameters: { protocolId: id, formatVersion: 1, value: { ...(id === 'anthropic-messages' ? { max_tokens: 4096 } : {}), ...hosted } } })
    }
  }
  await root.installComponent(createLocalSqliteComponent(join(directory, 'sessions.sqlite')))
  // An authenticated host issues one device token, as a paired client would hold.
  let access, token
  if (authenticated) {
    await root.installComponent(createHostAccessComponent('Test device'))
    access = root.get(hostAccessServiceKey); token = await access.issue('Browser device')
  }
  await root.installComponent(createImageAssetsComponent({ directory: join(directory, 'sessions.sqlite') + '.images' }))
  // A worker the caller opened in `workerDirectory` outlives this harness; without one, tools run inside the fixture.
  if (workerDirectory) await root.installComponent(createLocalComputerWorkerComponent({ directory: workerDirectory, autoStart: false }))
  const harness = await createTestHarnessServerCore(root, { ...(scripts ? { scriptRuntime: nodeScriptRuntime } : {}), ...core, agents: [{ id: 'assistant', instructions: 'Root instructions', modelId: agentModelId, ...agent }] }, { useLoopTools })
  const project = await harness.openProject(directory)
  if (http || authenticated) await root.installComponent(createFixtureApplicationApiComponent(root, harness.listAgents(), 0, authenticated ? { authenticated: true } : {}))
  return { root, harness, project, settings, state, ...(http || authenticated ? { web: root.get('host.http') } : {}), ...(authenticated ? { access, token } : {}), close: () => harness.close(),
    get compaction() { return root.get('harness.context-compaction') },
    createSession: modelId => harness.createSession(project.id, 'assistant', modelId),
    /** Start a Run, wait for settlement and require success. */
    async run(sessionId, parentNodeId, input, extra = {}) {
      const accepted = await harness.startRun({ sessionId, parentNodeId, input, idempotencyKey: extra.key ?? input, ...(extra.modelId ? { modelId: extra.modelId } : {}),
        ...(extra.questions ? { questions: true } : {}) })
      const settled = await harness.waitRun(accepted.id)
      assert.equal(settled.status, 'completed', JSON.stringify(settled))
      return settled
    },
  }
}
