import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Context, FiberState } from '@nya/core'
import { migrateLegacyParameters } from '../dist/legacy-parameters.js'
import { createModelsComponent } from '../dist/component.js'
import { modelsError } from '../dist/errors.js'

export const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
export const tick = () => new Promise(resolve => setImmediate(resolve))
export const code = expected => error => error?.code === expected
export const complete = (text = 'answer', toolCalls = []) => ({ status: 'completed', text, toolCalls })
export const capabilities = overrides => ({
  tools: { support: 'supported' }, streaming: { support: 'supported' },
  imageInput: { support: 'unknown' }, reasoning: { support: 'unknown' }, ...overrides,
})

/** Transactions are atomic; this fake is independent of SQLite and runtime queues. */
export function memoryStore() {
  const maps = { providers: new Map(), models: new Map(), configuredProviders: new Map(), configuredModels: new Map() }
  const histories = Object.fromEntries(Object.keys(maps).map(key => [key, new Map()]))
  const intents = new Map(), sources = new Map(), syncStates = new Map()
  const port = { failCommit: undefined,
    intents: () => structuredClone([...intents.values()]),
    sources: () => structuredClone([...sources.values()]),
    syncState: id => structuredClone(syncStates.get(id)),
    runtimeModelSettings: runtimeId => structuredClone([...maps.configuredModels.values()].find(record => record.runtimeModelId === runtimeId)),
    modelRuntimeIdExists: runtimeId => [...histories.configuredModels.values()].some(versions => versions.some(record => record.runtimeModelId === runtimeId)),
    async commit(change) {
      if (this.failCommit) throw this.failCommit
      if (change.deleteProviderSettings) {
        const current = maps.configuredProviders.get(change.deleteProviderSettings.id)
        if (!current) throw modelsError('not-found')
        if (current.revision !== change.deleteProviderSettings.expectedRevision) throw modelsError('conflict')
      }
      for (const guard of change.syncGuards ?? []) if ((syncStates.get(guard.providerId)?.targetSourceVersion ?? null) !== guard.targetSourceVersion) throw modelsError('conflict')
      const groups = [['providers', change.providers ?? []], ['models', change.models ?? []], ['configuredProviders', change.providerSettings ? [change.providerSettings] : []], ['configuredModels', change.modelSettings ?? []]]
      for (const [kind, changes] of groups) for (const item of changes) {
        const current = maps[kind].get(item.record.id)
        if ((current?.revision ?? null) !== item.expectedRevision) throw modelsError('conflict')
        if (!current && kind === 'configuredModels' && this.modelRuntimeIdExists(item.record.runtimeModelId)) throw modelsError('conflict')
        if (!current && (kind === 'providers' || kind === 'models') && histories[kind].has(item.record.id)) throw modelsError('conflict')
      }
      for (const [kind, changes] of groups) for (const item of changes) {
        const copy = structuredClone(item.record); maps[kind].set(copy.id, copy)
        histories[kind].set(copy.id, [...(histories[kind].get(copy.id) ?? []), copy])
      }
      for (const state of change.sources ?? []) sources.set(state.sourceId, structuredClone(state))
      for (const state of change.syncStates ?? []) syncStates.set(state.providerId, structuredClone(state))
      for (const intent of change.addIntents ?? []) intents.set(intent.id, structuredClone(intent))
      for (const id of change.removeIntentIds ?? []) intents.delete(id)
      if (change.deleteProviderSettings) {
        const { id } = change.deleteProviderSettings
        for (const [modelId, value] of maps.configuredModels) if (value.providerId === id) maps.configuredModels.delete(modelId)
        syncStates.delete(id); maps.configuredProviders.delete(id)
      }
    },
  }
  for (const [kind, one] of [['providers', 'provider'], ['models', 'model'], ['configuredProviders', 'providerSettings'], ['configuredModels', 'modelSettings']]) {
    port[kind] = () => structuredClone([...maps[kind].values()])
    port[one] = id => structuredClone(maps[kind].get(id))
    port[`${one}History`] = id => structuredClone(histories[kind].get(id) ?? [])
  }
  return port
}

export async function addProviderSettings(settings, input) {
  const { id = randomUUID(), ...values } = input
  const definition = await settings.createProvider({ id, name: values.name, connectionHints: { protocolIds: [values.protocolId], baseUrl: values.baseUrl } })
  return settings.createProviderSettings({ ...values, providerId: definition.id })
}
export async function addModelSettings(settings, input) {
  const { id, providerId, remoteModelId, defaults = {}, parameters, enabled, ...metadata } = input
  const connection = settings.configuredProviders().find(value => value.id === providerId)
  const definition = await settings.createModel({ ...metadata, id, providerId, remoteModelId,
    controls: { temperature: 'unknown' }, modalities: { input: ['text'], output: ['text'] }, limits: {}, connectionHints: { protocolIds: [connection.protocolId] } })
  return settings.createModelSettings({ modelId: definition.id, name: input.name, enabled, parameters: parameters ?? (!['responses', 'chat-completions', 'anthropic-messages', 'gemini-interactions'].includes(connection.protocolId) ? params(connection.protocolId, defaults) : migrateLegacyParameters(connection.protocolId, defaults)), capabilities: input.capabilities })
}

export function memoryVault() {
  const secrets = new Map(), operations = [], reads = []
  return {
    secrets, operations, reads,
    failWrite: undefined, failDelete: undefined, holdReads: false,
    async read(slotId, signal) {
      const read = { slotId, signal, release: deferred(), aborted: deferred() }
      reads.push(read); operations.push({ kind: 'read', slotId })
      if (signal?.aborted) read.aborted.resolve()
      else signal?.addEventListener('abort', () => read.aborted.resolve(), { once: true })
      if (this.holdReads) await read.release.promise
      if (signal?.aborted) throw modelsError('cancelled')
      return secrets.get(slotId)
    },
    async write(slotId, value) {
      operations.push({ kind: 'write', slotId })
      // Failure may happen after an external store has already written the slot.
      secrets.set(slotId, value)
      if (this.failWrite) throw this.failWrite
    },
    async delete(slotId) {
      operations.push({ kind: 'delete', slotId })
      if (this.failDelete) throw this.failDelete
      secrets.delete(slotId)
    },
    release() { for (const read of reads) read.release.resolve() },
  }
}

export const params = (protocolId = 'test', value = {}) => ({ protocolId, formatVersion: 1, value })
export function exchange(execution, intent, onEvent) {
  const operation = execution.prepareExchange(intent).start(onEvent)
  return { ...operation, result: operation.result.then(reply => reply.response) }
}
export function fakeProtocol(id = 'test', version = '1') {
  const calls = [], operations = [], queued = []
  function operation(input, kind = 'exchange') {
    const result = deferred(), done = deferred(), aborted = deferred()
    const record = { input, kind, result, done, aborted, cancellations: [],
      succeed(value = kind === 'exchange' ? complete() : kind === 'discover' ? [] : undefined) { result.resolve(value); done.resolve() } }
    if (input.signal.aborted) aborted.resolve()
    else input.signal.addEventListener('abort', () => aborted.resolve(), { once: true })
    operations.push(record); if (kind === 'exchange') calls.push(record)
    const action = queued.shift(); if (action) action(record); else queueMicrotask(() => record.succeed())
    return { result: result.promise, done: done.promise, cancel(reason) { record.cancellations.push(reason); aborted.resolve() } }
  }
  const commit = ({ state, intent, response }) => ({ messages: [...(state.messages ?? []), ...(intent.messages ?? []), { role: 'assistant', content: response.text ?? '' }], response })
  return { calls, operations, next(action = () => {}) { queued.push(action) }, release() { for (const item of operations) item.succeed() },
    descriptor: { id, version, name: `Protocol ${id}`, connectionFields: [], modelFields: [], supportsDiscovery: true, supportsCheck: true },
    validateProvider() {}, validateParameters(options) { if (options.protocol && Object.keys(options.protocol).length) throw modelsError('invalid-config') },
    effectiveCapabilities(declared) { return { tools: declared.tools.support === 'supported', streaming: declared.streaming.support === 'supported', imageInput: false, webSearch: false, reasoning: declared.reasoning } },
    restore(records) { let state = {}; for (let at = 0; at < records.length; at += 2) state = commit({state, intent: records[at].payload, response: records[at + 1].payload}); return state },
    prepare({ state, intent, parameters, remoteModelId }) { if (Object.keys(intent).some(key => key !== 'messages' && key !== 'tools')) throw modelsError('invalid-config'); return { model: remoteModelId, parameters, messages: [...(state.messages ?? []), ...intent.messages], newMessages: intent.messages, ...(state.response ? { previousResponse: state.response } : {}), ...(intent.tools ? { tools: intent.tools } : {}) } },
    exchange: input => operation(input), commit,
    discover: input => operation(input, 'discover'), check: input => operation(input, 'check'),
  }
}

export async function fixture({ store = memoryStore(), vault = memoryVault(), protocols = [fakeProtocol()], requireManagedTools = false, retryDelaysMs = [] } = {}) {
  const root = new Context()
  const ports = root.installComponent({ name: 'test-models-ports', apply(ctx) { ctx.provide('models.store', store); ctx.provide('models.vault', vault) } })
  await ports
  const component = root.installComponent(createModelsComponent({ requireManagedTools, retryDelaysMs }))
  await component
  assert.equal(component.state, FiberState.ACTIVE)
  const models = root.get('models'), settings = root.get('models.settings'), registry = root.get('models.protocols')
  const registrations = protocols.map(protocol => registry.register(protocol))
  return {
    root, component, models, settings, registry, store, vault, protocols, registrations,
    open(input) { const config = settings.modelSettings().find(value => value.runtimeModelId === input.modelId); if (!config) return Promise.reject(modelsError('not-found')); const connection = settings.configuredProviders().find(value => value.id === config.providerId); return models.openNative({ ...input, lease: registry.acquire(connection.protocolId) }); },
    sourceData: root.get('models.source-data'),
    addProviderSettings: input => addProviderSettings(settings, input), addModelSettings: input => addModelSettings(settings, input),
    async add({ providerId = 'provider', modelId = 'model', protocolId = protocols[0]?.descriptor.id ?? 'absent', key, timeoutMs = 10000, defaults = {}, capabilityDeclarations = capabilities() } = {}) {
      const provider = await addProviderSettings(settings, {
        id: providerId, name: providerId, enabled: true, protocolId, baseUrl: 'https://example.invalid/v1',
        auth: key === undefined ? 'none' : 'api-key', timeoutMs, ...(key === undefined ? {} : { apiKey: key }),
      })
      const model = await addModelSettings(settings, { id: modelId, name: modelId, enabled: true, providerId, remoteModelId: 'same-remote-model', capabilities: capabilityDeclarations, defaults })
      return { provider, model }
    },
    async close() { vault.release?.(); for (const protocol of protocols) protocol.release(); await root.fiber.dispose() },
  }
}
