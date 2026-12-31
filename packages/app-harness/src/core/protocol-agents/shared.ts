import { nativeImageResourceUri, type JsonValue, type NativeExecution, type NativeObject, type NativeRecordDraft, type NativeReply, type NativeImageResourceRef } from '@anybox/models'
import type { NativeInitialization, ProtocolConclusion, ProtocolRecord, RunHost } from '../run/program.js'
import type { SteerInput } from '../run/inbox.js'
import { modelFailure } from '../run/model.js'
import { RunFailure, validateToolBatch } from '../run/domain.js'
import { askUserTool, validateQuestionText, type RunQuestions } from '../run/questions.js'
import type { ToolObservation, ValidatedToolRequest } from '../run/domain.js'
import type { ProtocolViewExchange, ProtocolViewSnapshot } from '../view/types.js'
import { boundProtocolView, projectNativeRequest, projectNativeExchange } from './projection.js'
import { createStreamBatch } from './stream-batch.js'
import { encodePortableHistory } from './portable-history.js'
import type { PromptSnapshot } from '../prompt/domain.js'
import type { ToolDefinition } from '@anybox/tool-api'
import { validateImageBatch } from '../image/limits.js'

export function nativeObject(value: unknown): NativeObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw modelFailure('invalid-response')
  return value as NativeObject
}
export function nativeArray(value: unknown): readonly JsonValue[] {
  if (!Array.isArray(value)) throw modelFailure('invalid-response')
  return value
}
export function nativeString(value: unknown): string {
  if (typeof value !== 'string') throw modelFailure('invalid-response')
  return value
}
export function nonempty(value: unknown): string {
  const text = nativeString(value)
  if (!text.trim()) throw modelFailure('invalid-response')
  return text
}
export function jsonArguments(value: unknown): NativeObject {
  try { return nativeObject(JSON.parse(nativeString(value))) } catch { throw modelFailure('invalid-response') }
}
export function toProtocolRecord(record: NativeRecordDraft): ProtocolRecord {
  return { id: record.id, exchangeId: record.exchangeId, kind: record.kind, formatVersion: record.recordFormatVersion, payload: record.payload,
    ...(record.resourceRefs === undefined ? {} : { resourceRefs: record.resourceRefs }) }
}
export function toNativeRecord(protocolId: string, record: ProtocolRecord): NativeRecordDraft {
  if (!record.exchangeId || (record.formatVersion !== 1 && record.formatVersion !== 2) || !['request', 'response', 'diagnostic'].includes(record.kind)) throw modelFailure('unsupported-request')
  return { id: record.id, exchangeId: record.exchangeId, protocolId, recordFormatVersion: record.formatVersion,
    kind: record.kind as NativeRecordDraft['kind'], payload: record.payload,
    ...(record.resourceRefs === undefined ? {} : { resourceRefs: record.resourceRefs }) }
}
export function serializable(value: unknown): JsonValue { return JSON.parse(JSON.stringify(value)) as JsonValue }

export interface NativeToolCall {
  readonly id: string
  readonly name: string
  readonly arguments: NativeObject
}
export interface RejectedToolObservation {
  readonly name: string
  readonly rejected: true
  readonly result: NativeObject
}
export type ProtocolToolObservation = ToolObservation | RejectedToolObservation
export const maxToolRequestCorrections = 3

export interface ExchangeRunner {
  call(intent: NativeObject): Promise<NativeReply>
  tools(calls: readonly NativeToolCall[]): Promise<readonly ProtocolToolObservation[]>
  continueAfter(conclusion: ProtocolConclusion): Promise<boolean>
}

/** Keep all tool results (including image inputs) in order. Each correction is an ordinary
 * user message of its own, never a tool output, initialization prompt or templated task. */
function appendSteers(protocolId: string, intent: NativeObject, steers: readonly SteerInput[]): NativeObject {
  const field = protocolId === 'chat-completions' || protocolId === 'anthropic-messages' ? 'messages' : 'input'
  const { items } = encodePortableHistory(protocolId, steers.map(({ input }) => ({ role: 'user', parts: [{ type: 'text', text: input }] })))
  return { ...intent, [field]: [...nativeArray(intent[field] ?? []), ...items] }
}

interface ExchangeTools {
  readonly allowedTools?: readonly ToolDefinition[]
  readonly aliases?: ReadonlyMap<string, string>
  readonly questions?: RunQuestions
  readonly admittedBatchId?: string
}

/** Common resource plumbing contains no protocol flow decisions. */
export function createExchangeRunner(execution: NativeExecution, host: RunHost, identity: { sessionId: string; runId: string },
  initialResources: readonly NativeImageResourceRef[] = [], prompts?: readonly PromptSnapshot[],
  acceptResources?: (refs: readonly NativeImageResourceRef[]) => void, { allowedTools, aliases, questions, admittedBatchId }: ExchangeTools = {},
  replay?: NativeReply, toolRequestCorrections = 0): ExchangeRunner {
  let initial = replay === undefined, replayReply = replay, latestExchangeId: string | undefined
  let nextResources: readonly NativeImageResourceRef[] = []
  let afterTools = false, followUp: readonly SteerInput[] | undefined
  let exchanges: readonly ProtocolViewExchange[] = []
  let revision = 0
  const update = (exchange: ProtocolViewExchange) => {
    const index = exchanges.findIndex(item => item.id === exchange.id)
    const next = [...exchanges]
    if (index < 0) next.push(exchange); else next[index] = { ...next[index]!, ...exchange }
    exchanges = boundProtocolView(next)
  }
  const publish = (exchangeId: string) => {
    const snapshot: ProtocolViewSnapshot = { envelopeVersion: 1, protocolId: execution.snapshot.protocolId, viewSchemaVersion: 2,
      ...identity, viewRevision: ++revision, status: 'provisional', exchanges }
    host.publish({ protocolId: snapshot.protocolId, schemaVersion: 2, exchangeId, payload: serializable(snapshot) })
  }
  return {
    async continueAfter(conclusion) {
      if (conclusion.kind !== 'completed' || !host.readSteers) return false
      // The decision to seal or continue must be atomic with accepting a concurrent Steer.
      followUp = await host.readSteers(conclusion)
      return followUp.length > 0
    },
    async call(intent) {
      host.signal.throwIfAborted()
      if (replayReply) {
        const reply = replayReply
        replayReply = undefined
        latestExchangeId = reply.exchangeId
        update({ id: reply.exchangeId, ...projectNativeExchange(execution.snapshot.protocolId, reply.response) })
        publish(reply.exchangeId)
        return reply
      }
      // In particular, never change the original first request, a replay, or a native pause_turn continuation.
      const steers = followUp ?? (afterTools ? await host.readSteers?.() : undefined)
      followUp = undefined
      afterTools = false
      host.signal.throwIfAborted()
      const resources = initial ? initialResources : nextResources
      const next = steers?.length ? appendSteers(execution.snapshot.protocolId, intent, steers) : intent
      const prepared = execution.prepareExchange(next, resources.length ? { resourceRefs: resources } : undefined)
      nextResources = []
      const inputs = projectNativeRequest(execution.snapshot.protocolId, prepared.record.payload, initial ? prompts : undefined)
      initial = false
      update({ id: prepared.exchangeId, ...(inputs.length ? { inputs } : {}), blocks: [] })
      publish(prepared.exchangeId)
      const batch = createStreamBatch(execution.snapshot.protocolId, host.signal,
        () => exchanges.find(item => item.id === prepared.exchangeId) ?? { id: prepared.exchangeId, blocks: [] },
        exchange => { update(exchange); publish(prepared.exchangeId) })
      let reply: NativeReply
      try {
        reply = await host.perform({ id: prepared.exchangeId, kind: 'model', intent: serializable(prepared.request),
          ...(steers?.length ? { steerIds: steers.map(steer => steer.id) } : {}),
          records: [toProtocolRecord(prepared.record)], observe: reply => ({ records: reply.records.map(toProtocolRecord),
            protocolCursor: { schemaVersion: 1, protocolId: execution.snapshot.protocolId, exchangeId: reply.exchangeId, toolRequestCorrections } }) },
        () => prepared.start(batch.push))
      } catch (error) {
        batch.flush()
        throw error
      } finally {
        // A complete response supersedes unpublished deltas, including protocol corrections.
        batch.close()
      }
      update({ id: prepared.exchangeId, ...projectNativeExchange(execution.snapshot.protocolId, reply.response) })
      publish(prepared.exchangeId)
      latestExchangeId = reply.exchangeId
      return reply
    },
    async tools(calls) {
      host.signal.throwIfAborted()
      if (!execution.capabilities.tools) throw modelFailure('unsupported-request')
      afterTools = true
      // Feedback must remain unambiguously paired with the original native calls.
      const ids = new Set<string>()
      if (!calls.length || calls.some(call => {
        if (typeof call.id !== 'string' || !call.id.trim() || call.id.length > 256 || call.id.includes('\0') || ids.has(call.id) ||
          typeof call.name !== 'string' || !call.name.trim() || call.name.length > 256 || call.name.includes('\0')) return true
        ids.add(call.id)
        return false
      })) throw new RunFailure('invalid-tool-request')
      // An already admitted batch may have executed other calls. Only Runtime can recover their actual observations.
      const checkQuestions = questions?.version === 1 && (admittedBatchId === undefined || admittedBatchId !== latestExchangeId)
      const preflight = (requests: readonly NativeToolCall[]) => {
        const batch = validateToolBatch(requests, allowedTools, aliases)
        if (checkQuestions) for (const call of batch) {
          if (call.name === askUserTool.name) validateQuestionText(call.arguments.question)
        }
        return batch
      }
      let validated: readonly ValidatedToolRequest[]
      try { validated = preflight(calls) }
      catch (error) {
        if (!(error instanceof RunFailure) || error.category !== 'invalid-tool-request') throw error
        host.signal.throwIfAborted()
        if (toolRequestCorrections >= maxToolRequestCorrections) throw error
        toolRequestCorrections++
        const availableTools = (allowedTools ?? []).map(tool => tool.name)
        // Reject the whole batch before invoking Runtime or acquiring any tool resource.
        return calls.map(call => {
          const selected = allowedTools?.find(tool => tool.name === call.name)
          let reason: 'unknown-tool' | 'invalid-arguments' | 'batch-rejected' = 'unknown-tool'
          if (selected) {
            try { preflight([call]); reason = 'batch-rejected' }
            catch (error) {
              if (!(error instanceof RunFailure) || error.category !== 'invalid-tool-request') throw error
              reason = 'invalid-arguments'
            }
          }
          const message = reason === 'unknown-tool' ? 'Unknown or unselected tool. Use an exact name from availableTools.'
            : reason === 'invalid-arguments' && checkQuestions && call.name === askUserTool.name
              ? 'Check the declared schema and include non-whitespace text in question. Submit a corrected call.'
            : reason === 'invalid-arguments' ? 'Tool arguments do not match the declared schema. Correct the arguments and submit a new call.'
              : 'No calls in this batch were executed because another call was invalid. Submit a corrected batch.'
          return { name: call.name, rejected: true as const, result: { error: { code: 'invalid-tool-request', reason, message,
            executed: false, availableTools, ...(reason === 'invalid-arguments' && selected ? { schema: serializable(selected.parameters) } : {}) } } }
        })
      }
      host.signal.throwIfAborted()
      const observations = await host.executeTools(validated, 'serial', latestExchangeId)
      const results = observations.map<ProtocolToolObservation>(value => 'skipped' in value ? {
        name: value.name, rejected: true, result: { error: { code: 'user-steered', executed: false,
          message: 'The user provided new instructions. Reconsider this call after reading them.' } },
      } : value)
      const images = results.flatMap(result => 'images' in result ? result.images ?? [] : [])
      validateImageBatch(images)
      nextResources = [...new Map(images.map(image => [image.assetId, { id: image.assetId, sha256: image.sha256,
        byteLength: image.byteLength, mimeType: image.mediaType }])).values()]
      // Runtime returns only after the Session observation and retain transaction commits.
      if (nextResources.length) acceptResources?.(nextResources)
      return results
    },
  }
}

export function completed(reply: NativeReply, output: string): ProtocolConclusion {
  const ids = reply.records.filter(record => record.kind === 'response').map(record => record.id)
  if (!ids.length) throw modelFailure('invalid-response')
  return { kind: 'completed', output, resultRecordIds: ids }
}

export function initialMessages(initialization: NativeInitialization): readonly NativeObject[] {
  return initialization.prompts.map(prompt => ({ role: prompt.role, content: prompt.content }))
}
export function toolResult(value: ProtocolToolObservation): string { return JSON.stringify(value.result) }

/** Image tool observations use the already-supported native user-image shapes.
 * The tool result carries correlation; raw bytes are resolved privately at operation start. */
export function toolImageInputs(protocolId: string, results: readonly ProtocolToolObservation[]): readonly NativeObject[] {
  return results.flatMap(result => ('images' in result ? result.images ?? [] : []).map((image): NativeObject => {
    const text = `Image returned by tool ${result.name}: ${image.assetId}`
    const uri = nativeImageResourceUri(image.assetId)
    if (protocolId === 'responses') return { role: 'user', content: [{ type: 'input_text', text }, { type: 'input_image', image_url: uri }] }
    if (protocolId === 'chat-completions') return { role: 'user', content: [{ type: 'text', text }, { type: 'image_url', image_url: { url: uri } }] }
    if (protocolId === 'anthropic-messages') return { role: 'user', content: [{ type: 'text', text }, { type: 'image', source: { type: 'url', url: uri } }] }
    return { type: 'user_input', content: [{ type: 'text', text }, { type: 'image', uri }] }
  }))
}
