import { originalComputerNames } from '../run/domain.js'
import { encodeFileContents } from '../project-files/domain.js'
import { skillContext } from '../skill/runtime.js'
import { withRunTools } from '../run/builtin-tools.js'
import { runQuestions } from '../run/questions.js'
import { scriptContext } from '../run/scripts.js'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Component } from '@nya/core'
import { modelsServiceKey, modelsProtocolsServiceKey, modelsSettingsServiceKey, nativeImageResourceUri, modelsError, isModelsError } from '@anybox/models'
import type { JsonValue, ModelsService, ModelsProtocolsService, ModelsSettingsService, NativeExecution, NativeModelSnapshot, NativeObject, NativeProtocolLease, NativeRestoreState, NativeImageResourceRef, NativeResourceResolver } from '@anybox/models'
import { protocolAgentServiceKey, inputImages, inputFiles } from '../run/program.js'
import { imageAssetsServiceKey } from '../image/port.js'
import type { ImageAssetsPort } from '../image/port.js'
import type { NativeInitialization, PreparedRunProgram, PrepareRunInput, ProgramExitReport, ProtocolAgentPort, ProtocolBindingSnapshot } from '../run/program.js'
import { modelFailure, normalizeModelFailure } from '../run/model.js'
import { RunFailure } from '../run/domain.js'
import { treeError } from '../session/domain.js'
import { bashToolDefinition } from '@anybox/computer-tools/contracts'
import { applyPatchToolDefinition } from '@anybox/computer-tools/contracts'
import { validateToolSelection } from '../tool/catalog.js'
import { parseToolEnvironmentSnapshot } from '../tool-environments/domain.js'
import { createExchangeRunner, initialMessages, maxToolRequestCorrections, serializable, toNativeRecord, toProtocolRecord } from './shared.js'
import type { ExchangeRunner } from './shared.js'
import type { ProtocolConclusion } from '../run/program.js'
import { runResponses } from './responses.js'
import { runAnthropic } from './anthropic.js'
import { runChat } from './chat.js'
import { runGemini } from './gemini.js'
import { encodePortableHistory } from './portable-history.js'
import { estimateNativeIntent, estimateNativePrefix } from './context-estimate.js'
import { validateApplicationHistoryScope } from '../run/history-scope.js'

export const supportedProtocolIds = Object.freeze(['responses', 'anthropic-messages', 'chat-completions', 'gemini-interactions'])
type Loop = (runner: ExchangeRunner, initial: NativeObject) => Promise<ProtocolConclusion>
const loops: Readonly<Record<string, Loop>> = Object.freeze({ responses: runResponses, 'anthropic-messages': runAnthropic,
  'chat-completions': runChat, 'gemini-interactions': runGemini })
interface Owner { readonly abort: AbortController; readonly done: Promise<void>; release(): void }
interface Entry { readonly id: string; readonly protocolId: string; readonly driverGenerationId: string; readonly loop: Loop;
  readonly controller: AbortController; readonly owners: Set<Owner>; accepting: boolean; closing?: Promise<void> }
export interface ProtocolAgentRegistry extends ProtocolAgentPort {
  register(protocolId: string, driver: NativeProtocolLease): { readonly generationId: string; unregister(): Promise<void> }
}

function validateInitialization(initialization: NativeInitialization): void {
  if (initialization.schemaVersion === 3) {
    if (initialization.toolContractVersion !== 'tool-environments-v1') throw modelFailure('unsupported-request')
    try {
      const snapshot = parseToolEnvironmentSnapshot(initialization.toolEnvironments)
      const selection = { schemaVersion: 1, tools: snapshot.environments.flatMap(environment => environment.tools) }
      // Run admission can narrow the Session's declarations to the tools it could authorize.
      const names = new Set(initialization.tools.map(tool => tool.name))
      const declared = selection.tools.filter(tool => names.has(tool.definition.name)).map(tool => tool.definition)
      if (!isDeepStrictEqual(selection, initialization.toolSelection) ||
        !isDeepStrictEqual(initialization.tools, declared)) throw modelFailure('unsupported-request')
    } catch { throw modelFailure('unsupported-request') }
    return
  }
  if (initialization.schemaVersion === 2) {
    if (initialization.toolContractVersion !== 'tool-library-v1') throw modelFailure('unsupported-request')
    try { validateToolSelection(initialization.toolSelection) } catch { throw modelFailure('unsupported-request') }
    if (initialization.tools.length && !isDeepStrictEqual(initialization.tools, initialization.toolSelection.tools.map(tool => tool.definition))) {
      throw modelFailure('unsupported-request')
    }
    return
  }
  if (initialization.schemaVersion !== 1 || initialization.toolContractVersion !== 'known-tools-v1') throw modelFailure('unsupported-request')
  const names = new Set<string>()
  for (const tool of initialization.tools) {
    const known = [bashToolDefinition, applyPatchToolDefinition].find(item => item.name === tool.name)
    if (!known || names.has(tool.name) || JSON.stringify(known) !== JSON.stringify(tool)) throw modelFailure('unsupported-request')
    names.add(tool.name)
  }
}

function encodeInitial(protocolId: string, input: PrepareRunInput, includeInitialization: boolean, prefix?: readonly NativeObject[]): NativeObject {
  const images = prefix ? [] : inputImages(input.input)
  const contents = prefix ? [] : input.fileContents ?? []
  const withoutExpiry = ({ expiresAt: _expiry, ...file }: import('../project-files/domain.js').FileRef) => file
  if (!prefix && !isDeepStrictEqual(contents.map(value => withoutExpiry(value.file)), inputFiles(input.input).map(withoutExpiry))) throw modelFailure('unsupported-request')
  const fileText = encodeFileContents(contents)
  const text = [input.input.text, prefix ? '' : skillContext(input.input), prefix ? '' : scriptContext(input.input), fileText].filter(Boolean).join('\n\n')
  const prompts = includeInitialization ? initialMessages(input.initialization) : []
  const tools = withRunTools(input.initialization.tools, input.input)
  const withTools = (encoded: readonly NativeObject[]): NativeObject => includeInitialization ? { tools: encoded } : {}
  const declaration = (tool: typeof tools[number]) => ({ name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }), parameters: tool.parameters })
  if (protocolId === 'responses') return { input: [...prompts, ...(prefix ?? [{ role: 'user', content: images.length
    ? [...(text ? [{ type: 'input_text', text }] : []),
      ...images.map(image => ({ type: 'input_image', image_url: nativeImageResourceUri(image.assetId) }))] : text }])],
    ...withTools(tools.map(tool => ({ type: 'function', ...declaration(tool), strict: false }))) }
  if (protocolId === 'chat-completions') {
    const content = images.length ? [...(text ? [{ type: 'text', text }] : []),
      ...images.map(image => ({ type: 'image_url', image_url: { url: nativeImageResourceUri(image.assetId) } }))] : text
    return { messages: [...prompts, ...(prefix ?? [{ role: 'user', content }])],
      ...withTools(tools.map(tool => ({ type: 'function', function: declaration(tool) }))) }
  }
  const instructions = prompts.filter(prompt => prompt.role === 'system' || prompt.role === 'developer').map(prompt => String(prompt.content))
  if (protocolId === 'anthropic-messages') return {
    messages: [...prompts.filter(prompt => prompt.role === 'user').map(prompt => ({ role: 'user', content: [{ type: 'text', text: prompt.content }] })),
      ...(prefix ?? [{ role: 'user', content: [...(!images.length || text ? [{ type: 'text', text }] : []),
        ...images.map(image => ({ type: 'image', source: { type: 'url', url: nativeImageResourceUri(image.assetId) } }))] }])],
    ...(instructions.length ? { system: instructions.map(text => ({ type: 'text', text })) } : {}),
    ...withTools(tools.map(tool => ({ name: tool.name, ...(tool.description === undefined ? {} : { description: tool.description }), input_schema: tool.parameters }))),
  }
  if (protocolId === 'gemini-interactions') return {
    input: [...prompts.filter(prompt => prompt.role === 'user').map(prompt => ({ type: 'user_input', content: [{ type: 'text', text: prompt.content }] })),
      ...(prefix ?? [{ type: 'user_input', content: [...(!images.length || text ? [{ type: 'text', text }] : []),
        ...images.map(image => ({ type: 'image', uri: nativeImageResourceUri(image.assetId) }))] }])],
    ...(instructions.length ? { system_instruction: instructions.join('\n\n') } : {}),
    ...withTools(tools.map(tool => ({ type: 'function', ...declaration(tool) }))),
  }
  throw modelFailure('unsupported-request')
}

/** Stable registry. Entries own only preparation/Run leases, never a second execution context. */
export function createProtocolAgentsComponent(): Component.Object<void, {
  [modelsServiceKey]: ModelsService; [modelsProtocolsServiceKey]: ModelsProtocolsService; [modelsSettingsServiceKey]: ModelsSettingsService
  [imageAssetsServiceKey]: ImageAssetsPort
}> {
  return { name: 'harness-protocol-agents', inject: [modelsServiceKey, modelsProtocolsServiceKey, modelsSettingsServiceKey, imageAssetsServiceKey], apply(ctx, _config, deps) {
    const entries = new Map<string, Entry>(), retired = new Set<Entry>()
    let accepting = true
    const stop = (entry: Entry): void => {
      entry.accepting = false
      entry.controller.abort('protocol-revoked')
      for (const owner of entry.owners) owner.abort.abort('protocol-revoked')
    }
    const unregister = (entry: Entry): Promise<void> => {
      if (entry.closing) return entry.closing
      stop(entry)
      if (entries.get(entry.protocolId) === entry) entries.delete(entry.protocolId)
      retired.add(entry)
      entry.closing = Promise.all([...entry.owners].map(owner => owner.done)).then(() => { retired.delete(entry) })
      return entry.closing
    }
    ctx.effect(() => async () => {
      accepting = false
      await Promise.all([...new Set([...entries.values(), ...retired])].map(unregister))
    }, 'revoke and join protocol Run leases')
    const service: ProtocolAgentRegistry = {
      register(protocolId, driver) {
        if (!accepting || driver.signal.aborted || !loops[protocolId] || driver.protocolId !== protocolId) throw modelFailure('dependency-unavailable')
        const old = entries.get(protocolId)
        if (old) { stop(old); retired.add(old) }
        const entry: Entry = { id: randomUUID(), protocolId, driverGenerationId: driver.generationId, loop: loops[protocolId]!,
          controller: new AbortController(), owners: new Set(), accepting: true }
        const revoked = () => stop(entry)
        driver.signal.addEventListener('abort', revoked, { once: true })
        entries.set(protocolId, entry)
        return { generationId: entry.id, unregister() {
          return unregister(entry).finally(() => { driver.signal.removeEventListener('abort', revoked) })
        } }
      },
      protocolForModel(modelId) {
        const model = deps[modelsServiceKey].get(modelId)
        if (!model) throw modelFailure('model-unavailable')
        return model.parameters.protocolId
      },
      prepareResume({ resume, signal, managedTools }) {
        const run = resume.run
        if (!run.protocolBinding || run.modelSnapshot?.schemaVersion !== 3 || !run.nativeInput || !run.modelId ||
          resume.state.protocolCursor === undefined || resume.state.stage === 'model-pending') throw modelFailure('unsupported-request')
        const snapshot = run.modelSnapshot
        const history = { contextRef: resume.history?.contextRef ?? `active:${run.id}`, initialization: resume.initialization,
          modelSnapshot: snapshot, binding: run.protocolBinding, records: [...(resume.history?.records ?? []), ...resume.records],
          applicationPrefix: resume.applicationPrefix ?? resume.history?.applicationPrefix,
          checkpoint: serializable({ protocolId: snapshot.protocolId, recordFormatVersion: run.protocolBinding.recordFormatVersion, modelSnapshot: snapshot }) }
        return service.prepare({ runId: run.id, sessionId: run.sessionId, modelId: run.modelId, signal,
          initialization: resume.initialization, input: run.nativeInput, history, resume, managedTools })
      },
      async prepare(input) {
        const protocolId = service.protocolForModel(input.modelId), entry = entries.get(protocolId)
        if (!accepting || !entry?.accepting) throw modelFailure('dependency-unavailable')
        validateInitialization(input.initialization)
        const declarations = withRunTools(input.initialization.tools, input.input)
        // Keep the managed send and its grants. Built-in declarations come from the accepted Run.
        const managedTools = input.managedTools && { ...input.managedTools,
          functions: withRunTools(input.managedTools.functions, input.input) }
        const history = input.history
        const newRun = !input.resume
        const restoringParent = newRun && (history !== undefined || input.continuation !== undefined)
        if (history) {
          validateInitialization(history.initialization)
          if (history.binding.protocolId !== protocolId ||
            history.binding.protocolId !== history.modelSnapshot.protocolId ||
            history.records.some(record => record.protocolId !== protocolId) ||
            !['1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.4.0', '1.5.0'].includes(history.binding.loopVersion) ||
            ![1, 2].includes(history.binding.recordFormatVersion)) throw modelFailure('unsupported-request')
          const checkpoint = history.checkpoint
          if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) throw modelFailure('unsupported-request')
          const metadata = checkpoint as NativeObject
          if (metadata.protocolId !== history.binding.protocolId || metadata.recordFormatVersion !== history.binding.recordFormatVersion ||
            history.binding.driverVersion !== history.modelSnapshot.protocolVersion ||
            !isDeepStrictEqual(metadata.modelSnapshot, history.modelSnapshot)) throw modelFailure('unsupported-request')
        }
        const driver = deps[modelsProtocolsServiceKey].acquire(protocolId)
        if (driver.generationId !== entry.driverGenerationId) { driver.release(); throw modelFailure('dependency-unavailable') }
        let resolve!: () => void, released = false
        const owner: Owner = { abort: new AbortController(), done: new Promise<void>(yes => { resolve = yes }), release() {
          if (released) return
          released = true; entry.owners.delete(owner); driver.release(); resolve()
        } }
        entry.owners.add(owner)
        const signal = AbortSignal.any([input.signal, owner.abort.signal, entry.controller.signal, driver.signal])
        let execution: NativeExecution | undefined
        try {
          signal.throwIfAborted()
          const restore: NativeRestoreState | undefined = history ? { protocolId, recordFormatVersion: history.binding.recordFormatVersion as 1 | 2,
            modelSnapshot: history.modelSnapshot, records: history.records.map(record => toNativeRecord(record.protocolId, record)) } : undefined
          const applicationPrefix = history?.applicationPrefix ?? (!history ? input.applicationHistory?.events : undefined)
          const encoded = applicationPrefix && encodePortableHistory(protocolId, applicationPrefix)
          const historyPrefix = encoded && { state: encodeInitial(protocolId, input, true, encoded.items), resourceRefs: encoded.resourceRefs }
          const currentImages = new Map<string, NativeImageResourceRef>()
          for (const image of inputImages(input.input)) {
            const ref = { id: image.assetId, sha256: image.sha256, byteLength: image.byteLength, mimeType: image.mediaType }
            const previous = currentImages.get(ref.id)
            if (previous && !isDeepStrictEqual(previous, ref)) throw modelFailure('invalid-resource')
            currentImages.set(ref.id, ref)
          }
          const imageRefs = [...currentImages.values()]
          const permitted = new Map<string, NativeImageResourceRef>()
          for (const resource of [...(input.continuation?.resourceRefs ?? []), ...(historyPrefix?.resourceRefs ?? []),
            ...(restore?.records.flatMap(record => record.resourceRefs ?? []) ?? []), ...imageRefs]) {
            const previous = permitted.get(resource.id)
            if (previous && !isDeepStrictEqual(previous, resource)) throw modelFailure('invalid-resource')
            permitted.set(resource.id, resource)
          }
          const resources: NativeResourceResolver = { read(resource, { signal }) {
            if (!isDeepStrictEqual(permitted.get(resource.id), resource)) throw modelsError('resource-unavailable')
            const call = deps[imageAssetsServiceKey].readImage(input.sessionId, resource.id, signal)
            const result = call.result.catch(() => { throw modelsError('resource-unavailable') })
            const done = call.done.catch(() => { throw modelsError('cleanup-failure') })
            void result.catch(() => {}); void done.catch(() => {})
            return { result, done, cancel: () => call.cancel('model-resource-cancelled') }
          } }
          try {
            execution = await deps[modelsServiceKey].openNative({ managedTools, modelId: input.modelId, lease: driver, signal,
              resources, continuation: input.continuation, captureContinuation: newRun, requirements: {
                ...(permitted.size ? { imageInput: true } : {}),
                ...(applicationPrefix?.some(event => event.role === 'tool') ? { tools: true } : {}),
              }, ...(restore ? { restore } : {}), ...(historyPrefix ? { historyPrefix } : {}) })
          } catch (error) {
            if (restoringParent && !signal.aborted && isModelsError(error) &&
              (error.code === 'invalid-config' || error.code === 'capability-unsupported')) throw treeError('history-incompatible')
            throw error
          }
          signal.throwIfAborted()
          if (newRun && input.applicationHistory) {
            validateApplicationHistoryScope(deps[modelsSettingsServiceKey], input.applicationHistory.modelSnapshots, execution.snapshot)
          }
          if (declarations.length && !execution.capabilities.tools) throw modelFailure('unsupported-request')
          const initial = newRun ? encodeInitial(protocolId, input, !history && !historyPrefix && !input.continuation) : {}, owned = execution
          const prefixTokens = !newRun ? undefined : input.continuation ? input.continuationInputTokens :
            estimateNativePrefix(protocolId, history?.records ?? [],
              () => historyPrefix ? estimateNativeIntent(historyPrefix.state, historyPrefix.resourceRefs) : 0)
          const estimatedInputTokens = prefixTokens === undefined ? undefined :
            Math.min(prefixTokens + estimateNativeIntent(initial, imageRefs), Number.MAX_SAFE_INTEGER)
          let replay: import('@anybox/models').NativeReply | undefined
          let toolRequestCorrections = 0
          if (input.resume) {
            const savedCursor = input.resume.state.protocolCursor
            if (!savedCursor || typeof savedCursor !== 'object' || Array.isArray(savedCursor)) throw modelFailure('unsupported-request')
            const cursor = savedCursor as NativeObject
            if (cursor.schemaVersion !== 1 || cursor.protocolId !== protocolId ||
              typeof cursor.exchangeId !== 'string') throw modelFailure('unsupported-request')
            if (cursor.toolRequestCorrections !== undefined) {
              if (typeof cursor.toolRequestCorrections !== 'number' || !Number.isSafeInteger(cursor.toolRequestCorrections) ||
                cursor.toolRequestCorrections < 0 || cursor.toolRequestCorrections > maxToolRequestCorrections) throw modelFailure('unsupported-request')
              toolRequestCorrections = cursor.toolRequestCorrections
            }
            const record = input.resume.records.at(-1)
            if (!record || record.kind !== 'response' || record.exchangeId !== cursor.exchangeId || record.protocolId !== protocolId ||
              !record.payload || typeof record.payload !== 'object' || Array.isArray(record.payload)) throw modelFailure('unsupported-request')
            replay = { exchangeId: cursor.exchangeId, response: record.payload as NativeObject,
              records: input.resume.records.filter(item => item.exchangeId === cursor.exchangeId).map(item => toNativeRecord(protocolId, item)) }
          }
          const acceptedSnapshot = input.resume?.run.modelSnapshot as import('@anybox/models').NativeModelSnapshot | undefined
          const binding: ProtocolBindingSnapshot = { protocolId, generationId: entry.id + ':' + driver.generationId,
            driverVersion: owned.snapshot.protocolVersion, loopVersion: '1.5.0', recordFormatVersion: owned.recordFormatVersion, viewSchemaVersion: 2 }
          let closing: Promise<ProgramExitReport> | undefined, executed = false
          const program: PreparedRunProgram = { binding, modelSnapshot: acceptedSnapshot ?? owned.snapshot, initialization: input.initialization, input: input.input,
            signal, estimatedInputTokens,
            async execute(host) {
              if (executed) throw modelFailure('invalid-response')
              executed = true
              try {
                const runner = createExchangeRunner(owned, host, { sessionId: input.sessionId, runId: input.runId },
                  imageRefs, input.initialization.prompts, refs => {
                    for (const ref of refs) {
                      const prior = permitted.get(ref.id)
                      if (prior && !isDeepStrictEqual(prior, ref)) throw modelFailure('invalid-resource')
                      permitted.set(ref.id, ref)
                    }
                  }, { allowedTools: declarations, aliases: originalComputerNames(input.initialization),
                    questions: runQuestions(input.input), admittedBatchId: input.resume?.state.batch?.id }, replay, toolRequestCorrections)
                let conclusion = await entry.loop(runner, initial)
                // Keep the exact execution, conversation and correction budget. Only the final response owns the result.
                while (await runner.continueAfter(conclusion)) conclusion = await entry.loop(runner, {})
                return conclusion
              } catch (error) {
                if (host.signal.aborted || program.signal.aborted) throw error
                const failure = error instanceof RunFailure ? error : normalizeModelFailure(error)
                return { kind: 'failed', category: failure.category, error: failure.message }
              }
            },
            close() {
              closing ??= owned.close().then(report => {
                const records = report.records.map(toProtocolRecord)
                return {
                  records, continuation: report.continuation,
                  // What a following Run would send, for every clean exit of a new Run, with or without a reusable continuation.
                  estimatedContinuationTokens: report.cleanup === 'succeeded' && report.restoreState && prefixTokens !== undefined ?
                    estimateNativePrefix(protocolId, records, () => prefixTokens) : undefined,
                  checkpoint: serializable(report.restoreState ? { ...report.restoreState, ...(acceptedSnapshot ? { modelSnapshot: acceptedSnapshot } : {}) }
                    : input.resume && report.cleanup === 'succeeded' && !report.records.length ? {
                      protocolId, recordFormatVersion: input.resume.run.protocolBinding!.recordFormatVersion, modelSnapshot: acceptedSnapshot,
                    } : null),
                  cleanup: report.cleanup === 'succeeded' ? 'completed' : 'failed',
                }
              })
              return closing
            },
            release: () => owner.release(),
          }
          return program
        } catch (error) {
          try {
            if (execution && (await execution.close()).cleanup === 'failed') throw modelFailure('cleanup-failure')
          } finally { owner.release() }
          if (newRun && error instanceof Error && 'code' in error && error.code === 'history-incompatible') throw error
          throw normalizeModelFailure(error)
        }
      },
    }
    ctx.provide(protocolAgentServiceKey, service)
  } }
}

/** One component pins one concrete driver/Loop pair; replacing it joins only its Runs. */
export function createProtocolAgentBindingComponent(protocolId: string): Component.Object<void, {
  [protocolAgentServiceKey]: ProtocolAgentRegistry; [modelsProtocolsServiceKey]: ModelsProtocolsService
}> {
  return { name: 'harness-protocol-agent-' + protocolId, inject: [protocolAgentServiceKey, modelsProtocolsServiceKey], apply(ctx, _config, deps) {
    const lease = deps[modelsProtocolsServiceKey].acquire(protocolId)
    let registration: ReturnType<ProtocolAgentRegistry['register']>
    try { registration = deps[protocolAgentServiceKey].register(protocolId, lease) } catch (error) { lease.release(); throw error }
    ctx.effect(() => async () => { try { await registration.unregister() } finally { lease.release() } }, 'unregister and join protocol agent binding')
  } }
}
