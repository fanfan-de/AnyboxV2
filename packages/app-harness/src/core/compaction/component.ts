import type { Component } from '@nya/core'
import { isModelsError, modelsServiceKey, modelsSettingsServiceKey } from '@anybox/models'
import type { GenerateTextResult, ModelsService, ModelsSettingsService, NativeModelSnapshot } from '@anybox/models'
import type { RuntimeInputs } from '../contracts.js'
import type { AgentDefinition } from '../agent/domain.js'
import { sessionRunServiceKey, sessionServiceKey } from '../session/port.js'
import type { SessionPort, SessionRunPort } from '../session/port.js'
import type { ContextCompaction } from '../session/domain.js'
import { validSummary } from '../session/history-boundary.js'
import { validateApplicationHistoryScope } from '../run/history-scope.js'
import { compactionChangedEvent, compactionFailure, contextCompactionServiceKey, isCompactionFailure } from './port.js'
import type { CompactionFailureCategory, CompactionRequest, CompactionStatus, ContextCompactionPort } from './port.js'
import { estimateTextTokens, maxTranscriptParts, planTranscript, summaryInput, summaryInstruction, summaryInstructionVersion } from './transcript.js'

const maxConcurrentCompactions = 2
const maxRememberedFailures = 256
const sessionErrors: readonly string[] = ['session-archived', 'legacy-session-readonly', 'node-not-found', 'invalid-history', 'history-incompatible']

interface Flight {
  readonly startedAt: string
  readonly controller: AbortController
  readonly result: Promise<ContextCompaction>
  /** Settles after every model call of this generation has actually exited. */
  readonly done: Promise<void>
}

function categoryOf(error: unknown, signal: AbortSignal): CompactionFailureCategory {
  if (isCompactionFailure(error)) return error.category
  if (isModelsError(error)) {
    switch (error.code) {
      case 'cleanup-failure': return 'cleanup-failure'
      case 'refused-response': case 'incomplete-response': case 'invalid-response': case 'timeout': case 'provider-failure':
      case 'authentication': case 'insufficient-balance': case 'rate-limited': case 'provider-unavailable': case 'connection-failed':
      case 'context-window-exceeded': case 'credential-missing': case 'credential-unavailable': return signal.aborted ? 'cancelled' : error.code
      // A tool call or a hosted tool in the reply is a request this summary cannot make.
      case 'capability-unsupported': case 'invalid-config': return 'unsupported-request'
      case 'cancelled': return 'cancelled'
      case 'closed': case 'protocol-unavailable': return signal.aborted ? 'cancelled' : 'dependency-unavailable'
      default: return 'model-unavailable'
    }
  }
  if (signal.aborted) return 'cancelled'
  if (error instanceof Error && 'code' in error && sessionErrors.includes(String(error.code))) return error.code as CompactionFailureCategory
  if (error instanceof Error && /^unknown session /.test(error.message)) return 'node-not-found'
  return 'dependency-unavailable'
}

/**
 * Owns in-flight summary generations. Session stores the completed records and every history rule;
 * Run admission only consumes completed summaries and decides when one is needed.
 */
export function createContextCompactionComponent(inputs: RuntimeInputs, agents: readonly AgentDefinition[]): Component.Object<void, {
  [sessionServiceKey]: SessionPort
  [sessionRunServiceKey]: SessionRunPort
  [modelsServiceKey]: ModelsService
  [modelsSettingsServiceKey]: ModelsSettingsService
}> {
  return {
    name: 'harness-context-compaction',
    inject: [sessionServiceKey, sessionRunServiceKey, modelsServiceKey, modelsSettingsServiceKey],
    apply(ctx, _config, deps) {
      const sessions = deps[sessionServiceKey], records = deps[sessionRunServiceKey]
      const models = deps[modelsServiceKey], settings = deps[modelsSettingsServiceKey]
      const flights = new Map<string, Flight>()
      const failures = new Map<string, { readonly category: CompactionFailureCategory; readonly failedAt: string }>()
      const queued: (() => void)[] = []
      let accepting = true, active = 0, cleanupFailed = false
      const keyOf = (sessionId: string, nodeId: string) => JSON.stringify([sessionId, nodeId])
      const changed = (sessionId: string, nodeId: string, state: CompactionStatus['state']) => {
        try { ctx.emit(compactionChangedEvent, Object.freeze({ sessionId, nodeId, state })) } catch { /* Observers cannot fail a generation. */ }
      }

      const acquire = (signal: AbortSignal): Promise<void> => {
        if (active < maxConcurrentCompactions) { active++; return Promise.resolve() }
        return new Promise((resolve, reject) => {
          const grant = () => { signal.removeEventListener('abort', abort); active++; resolve() }
          const abort = () => { const index = queued.indexOf(grant); if (index >= 0) queued.splice(index, 1); reject(compactionFailure('cancelled')) }
          queued.push(grant)
          signal.addEventListener('abort', abort, { once: true })
        })
      }
      const release = () => { active--; queued.shift()?.() }

      /** One managed model call. It returns only after the transport has actually exited. */
      const summarize = async (modelId: string, input: string, snapshots: readonly NativeModelSnapshot[],
        responseMode: 'stream' | 'complete', signal: AbortSignal): Promise<GenerateTextResult> => {
        let refused = false
        const operation = models.generateText({ modelId, instruction: summaryInstruction, input, responseMode, signal,
          // The summary model reads this history under the same account and endpoint rule as a Run that re-encodes it.
          admit(snapshot) { try { validateApplicationHistoryScope(settings, snapshots, snapshot) } catch (error) { refused = true; throw error } } })
        let value: GenerateTextResult | undefined, failure: unknown, failed = false
        try { value = await operation.result } catch (error) { failed = true; failure = error }
        try { await operation.done } catch { cleanupFailed = true; throw compactionFailure('cleanup-failure') }
        if (refused) throw compactionFailure('history-incompatible')
        if (failed) throw failure
        return value!
      }

      const generate = async (sessionId: string, nodeId: string, request: CompactionRequest, signal: AbortSignal): Promise<ContextCompaction> => {
        await acquire(signal)
        try {
          if (signal.aborted) throw compactionFailure('cancelled')
          const session = await sessions.getSession(sessionId)
          if (!session) throw compactionFailure('node-not-found')
          if (session.historyMode !== 'native-local-v1') throw compactionFailure('legacy-session-readonly')
          if (session.archivedAt !== null) throw compactionFailure('session-archived')
          const existing = await records.findContextCompaction(sessionId, nodeId)
          if (existing) return existing
          const source = await records.loadCompactionSource(sessionId, nodeId)
          const modelId = request.modelId ?? session.modelId ?? agents.find(agent => agent.id === session.agentId)?.modelId
          const model = modelId === undefined ? undefined : models.get(modelId)
          if (!modelId || !model?.available) throw compactionFailure('model-unavailable')
          const plan = planTranscript(source.events, source.priorSummary, model.limits?.context)
          if (!plan.parts.length) throw compactionFailure('invalid-history')
          if (plan.parts.length > maxTranscriptParts) throw compactionFailure('context-window-exceeded')
          const protocol = settings.protocols().find(value => value.id === model.parameters.protocolId)
          const responseMode = model.effectiveCapabilities?.streaming && protocol?.responseModes?.includes('stream') ? 'stream' : 'complete'
          let summary = source.priorSummary, generated: GenerateTextResult | undefined
          for (const [index, blocks] of plan.parts.entries()) {
            if (signal.aborted) throw compactionFailure('cancelled')
            generated = await summarize(modelId, summaryInput(blocks, summary, index + 1, plan.parts.length), source.modelSnapshots, responseMode, signal)
            summary = generated.text.trim()
            // An intermediate summary is the next call's input and obeys the same limit as the stored one.
            if (!validSummary(summary)) throw compactionFailure('invalid-response')
          }
          if (signal.aborted) throw compactionFailure('cancelled')
          const requested = request.tokensBefore
          const { compaction } = await records.saveContextCompaction({ id: inputs.newId(), sessionId, coveredNodeId: nodeId,
            coveredContextRef: source.contextRef, summary: summary!, instructionVersion: summaryInstructionVersion,
            modelId: generated!.modelId, modelRevision: generated!.modelRevision, protocolId: generated!.protocolId,
            tokensBefore: typeof requested === 'number' && Number.isSafeInteger(requested) && requested >= 0 ? requested : plan.tokens,
            tokensAfter: estimateTextTokens(summary!), createdAt: inputs.now() })
          return compaction
        } catch (error) { throw compactionFailure(categoryOf(error, signal)) }
        finally { release() }
      }

      /** Registers the generation before its first asynchronous step; a second caller joins it. */
      const begin = (sessionId: string, nodeId: string, request: CompactionRequest): Flight => {
        const key = keyOf(sessionId, nodeId), joined = flights.get(key)
        if (joined) return joined
        if (!accepting) throw compactionFailure('closing')
        const controller = new AbortController()
        const result = Promise.resolve().then(() => generate(sessionId, nodeId, request, controller.signal))
        const done = result.then(() => {
          flights.delete(key)
          changed(sessionId, nodeId, 'completed')
        }, error => {
          flights.delete(key)
          const category = isCompactionFailure(error) ? error.category : 'dependency-unavailable'
          // A cancelled generation leaves no failure to report; the node simply has no summary.
          if (category !== 'cancelled') {
            failures.delete(key)
            failures.set(key, { category, failedAt: inputs.now() })
            if (failures.size > maxRememberedFailures) failures.delete(failures.keys().next().value!)
          }
          changed(sessionId, nodeId, category === 'cancelled' ? 'none' : 'failed')
        })
        const flight: Flight = { startedAt: inputs.now(), controller, result, done }
        void result.catch(() => {})
        flights.set(key, flight)
        failures.delete(key)
        changed(sessionId, nodeId, 'running')
        return flight
      }

      const status = async (sessionId: string, nodeId: string): Promise<CompactionStatus> => {
        const compaction = await sessions.findContextCompaction(sessionId, nodeId)
        if (compaction) return { state: 'completed', compaction }
        const flight = flights.get(keyOf(sessionId, nodeId))
        if (flight) return { state: 'running', startedAt: flight.startedAt }
        const failure = failures.get(keyOf(sessionId, nodeId))
        return failure ? { state: 'failed', ...failure } : { state: 'none' }
      }

      ctx.effect(() => async () => {
        accepting = false
        const owned = [...flights.values()]
        for (const flight of owned) flight.controller.abort()
        await Promise.all(owned.map(flight => flight.done))
        failures.clear()
        if (cleanupFailed) throw compactionFailure('cleanup-failure')
      }, 'cancel and join summary generations')

      const service: ContextCompactionPort = {
        async start(sessionId, nodeId, request = {}) {
          const current = await status(sessionId, nodeId)
          if (current.state === 'completed' || current.state === 'running') return current
          // Validation that needs no model runs first, so an invalid request does not leave a failed flight behind.
          const session = await sessions.getSession(sessionId)
          if (!session) throw new Error(`unknown session ${sessionId}`)
          if (session.historyMode !== 'native-local-v1') throw compactionFailure('legacy-session-readonly')
          if (session.archivedAt !== null) throw compactionFailure('session-archived')
          const node = await records.getCompletedContextRef(sessionId, nodeId)
          if (node === undefined) throw compactionFailure('node-not-found')
          const flight = begin(sessionId, nodeId, request)
          return { state: 'running', startedAt: flight.startedAt }
        },
        async compact(sessionId, nodeId, request = {}) {
          const { signal, ...options } = request
          if (signal?.aborted) throw compactionFailure('cancelled')
          const flight = begin(sessionId, nodeId, options)
          if (!signal) return flight.result
          let stop!: () => void
          const aborted = new Promise<never>((_resolve, reject) => {
            stop = () => reject(compactionFailure('cancelled'))
            signal.addEventListener('abort', stop, { once: true })
          })
          try { return await Promise.race([flight.result, aborted]) }
          finally { signal.removeEventListener('abort', stop) }
        },
        status,
        async cancel(sessionId, nodeId) {
          const flight = flights.get(keyOf(sessionId, nodeId))
          if (flight) { flight.controller.abort(); await flight.done }
          return status(sessionId, nodeId)
        },
      }
      ctx.provide(contextCompactionServiceKey, service)
    },
  }
}
