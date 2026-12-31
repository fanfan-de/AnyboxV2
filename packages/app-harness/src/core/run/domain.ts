import { validateSnapshotIds } from '../project-files/domain.js'
import type { FileRef } from '../project-files/domain.js'
/** harness server domain values and transitions are independent of Nya and providers. */
import type { NativeModelSnapshot } from '@anybox/models'
import type { LegacyExecutionSnapshot } from './legacy-snapshot.js'
import type { ProtocolBindingSnapshot, NativeRunInput, NativeInitialization, ProtocolRecord } from './program.js'
import type { ModelFailureCategory } from './model.js'
import { nonEmpty } from '../validation.js'
import type { ImageRef } from '../image/port.js'
import { imageLimits } from '../image/limits.js'
import type { PromptSnapshot } from '../prompt/domain.js'
import type { JsonValue } from '@anybox/models'
import type { ToolDefinition } from '@anybox/tool-api'
import type { RunUnitBindings } from '../unit/domain.js'
import { validateToolArguments, type ToolRequest } from '@anybox/tool-api'
import { getToolByName } from '../tool/catalog.js'
import { validateComputerToolArguments, computerToolOutputBytes } from '@anybox/computer-tools/contracts'
import { isDeepStrictEqual } from 'node:util'

export type RunHistory =
  | { readonly kind: 'tree'; readonly parentNodeId: string | null }
  | { readonly kind: 'legacy-unknown' }

export interface RunQuery { readonly active?: boolean; readonly parentNodeId?: string | null }

export interface RunSummaryQuery extends RunQuery { readonly limit?: number; readonly cursor?: string }
export interface RunSummary extends Pick<Run, 'id' | 'sessionId' | 'status' | 'history' | 'revision' | 'createdAt' | 'updatedAt' |
  'resultNodeId' | 'modelId' | 'requestedModelId' | 'estimatedInputTokens' | 'compactionId' | 'errorCategory'> {
  /** A branch label only. Execution and editing always use the original input. */
  readonly inputPreview: string
  readonly protocolBinding?: Pick<ProtocolBindingSnapshot, 'protocolId' | 'viewSchemaVersion'>
}
export interface RunSummaryPage { readonly runs: readonly RunSummary[]; readonly nextCursor?: string }

export type RunStatus = 'running' | 'cancelling' | 'completed' | 'cancelled' | 'failed' | 'interrupted'

export type RunFailureCategory = ModelFailureCategory |
  'invalid-tool-request' | 'limit-exceeded' | 'tool-unavailable' | 'computer-worker-upgrade-required' | 'tool-timeout' | 'tool-cancelled' | 'tool-cleanup-failure' | 'state-write-failure'

export class RunFailure extends Error {
  constructor(readonly category: Exclude<RunFailureCategory, ModelFailureCategory>) {
    super({
      'invalid-tool-request': 'model tool request is invalid',
      'limit-exceeded': 'run limit was exceeded',
      'tool-unavailable': 'tool is unavailable',
      'computer-worker-upgrade-required': 'Upgrade and restart the Computer worker on this workspace’s device to run tools in a multi-workspace session.',
      'tool-timeout': 'tool call timed out',
      'tool-cancelled': 'tool call was cancelled',
      'tool-cleanup-failure': 'tool cleanup failed',
      'state-write-failure': 'run state could not be persisted',
    }[category])
    this.name = 'RunFailure'
  }
}

export const runLimits = Object.freeze({
  finalBytes: 65_536,
})

export type ValidatedToolRequest = ToolRequest

export interface ToolObservation {
  readonly name: string
  readonly result: JsonValue
  readonly images?: readonly ImageRef[]
}

function freezeToolValue<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeToolValue(child)
    Object.freeze(value)
  }
  return value
}

/** Validate the complete batch envelope before acquiring any tool resource.
 * Patch syntax is an execution observation so the model can correct it. */
export function originalComputerNames(initialization: NativeInitialization): ReadonlyMap<string, string> | undefined {
  if (initialization.schemaVersion !== 3 || initialization.toolEnvironments.schemaVersion !== 3) return undefined
  const computer = initialization.toolEnvironments.environments.find(entry => entry.environmentId === 'computer')
  return new Map(computer?.tools.flatMap(tool => tool.originalName ? [[tool.definition.name, tool.originalName] as const] : []))
}

export function validateToolBatch(calls: unknown, allowed?: readonly ToolDefinition[], aliases?: ReadonlyMap<string, string>): readonly ValidatedToolRequest[] {
  if (!Array.isArray(calls) || calls.length === 0) throw new RunFailure('invalid-tool-request')
  const ids = new Set<string>()
  return Object.freeze(calls.map((call: unknown): ValidatedToolRequest => {
    if (!call || typeof call !== 'object' || Array.isArray(call) ||
      !('id' in call) || typeof call.id !== 'string' || !call.id.trim() || call.id.length > 256 || call.id.includes('\0') ||
      ids.has(call.id) || !('name' in call) || !('arguments' in call) ||
      typeof call.name !== 'string' || !call.name.trim() || call.name.length > 256 || call.name.includes('\0') ||
      !call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments) ||
      allowed !== undefined && !allowed.some(tool => tool.name === call.name)) throw new RunFailure('invalid-tool-request')
    ids.add(call.id)
    try {
      // Historical envelopes remain readable when their environment is not currently inserted.
      // Live calls always supply the Session's exact admitted declarations.
      const definition = allowed?.find(tool => tool.name === call.name) ?? {
        name: call.name, parameters: { type: 'object', additionalProperties: true },
      }
      const args = validateToolArguments(definition, call.arguments)
      const originalName = aliases?.get(definition.name) ?? definition.name
      const original = originalName === definition.name ? definition : { ...definition, name: originalName }
      const builtin = allowed && getToolByName(originalName)
      // Only exact built-in definitions use the additional Computer argument checks.
      if (builtin && isDeepStrictEqual(builtin.definition, original)) validateComputerToolArguments(originalName, args)
      return Object.freeze({ id: call.id, name: definition.name, arguments: freezeToolValue(structuredClone(args)) })
    } catch { throw new RunFailure('invalid-tool-request') }
  }))
}

export function toolOutputBytes(observation: ToolObservation): number {
  return computerToolOutputBytes(observation.name, observation.result)
}

export interface Run {
  readonly id: string
  readonly sessionId: string
  readonly input: string
  readonly images: readonly ImageRef[]
  readonly files: readonly FileRef[]
  readonly idempotencyKey: string
  readonly status: RunStatus
  readonly history: RunHistory
  readonly contextVersion: 'dialogue-v1' | 'native-local-v1' | null
  readonly resultNodeId?: string
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly promptVersionIds: readonly string[]
  /** Accepted historical prompts; public transports expose only an explicit display projection. */
  readonly promptSnapshots?: readonly PromptSnapshot[]
  readonly modelId: string | null
  /** The caller's explicit selection; null means Session/Agent defaults were resolved. */
  readonly requestedModelId: string | null
  readonly modelSnapshot: LegacyExecutionSnapshot | NativeModelSnapshot | null
  readonly protocolBinding?: ProtocolBindingSnapshot
  readonly estimatedInputTokens?: number
  /** The Run started from this compaction's summary instead of its parent's history. */
  readonly compactionId?: string
  readonly nativeInput?: NativeRunInput
  readonly initialization?: NativeInitialization
  /** Unit attachments fixed by the acceptance transaction; absent only for Runs accepted before the ledger existed. */
  readonly units?: RunUnitBindings
  /** Historical metadata only; no retired profile can be executed. */
  readonly legacyModelSnapshot?: Readonly<{ profileId: string; configVersion: string }>
  readonly errorCategory?: RunFailureCategory
  readonly output?: string
  readonly error?: string
}

export interface RunInput {
  /** Recheck this position when a client intended to send into an idle conversation. */
  readonly onlyIfIdle?: boolean
  readonly modelId?: string
  readonly sessionId: string
  readonly parentNodeId: string | null
  readonly input: string
  readonly images?: readonly { readonly assetId: string }[]
  readonly files?: readonly { readonly snapshotId: string }[]
  readonly idempotencyKey: string
  /** The submitting client can answer ask_user for this Run. */
  readonly questions?: boolean
}

export type RunOutcome = (
  | { readonly kind: 'completed'; readonly output: string; readonly resultRecordIds?: readonly string[]; readonly records?: readonly ProtocolRecord[]; readonly checkpoint?: import('@anybox/models').JsonValue }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'cleanup-failed'; readonly error: string; readonly category: RunFailureCategory }
  | { readonly kind: 'failed'; readonly error: string; readonly category: RunFailureCategory }
) & { readonly records?: readonly ProtocolRecord[]; readonly checkpoint?: import('@anybox/models').JsonValue }

export function validateRunInput(input: RunInput): RunInput {
  if (input?.onlyIfIdle !== undefined && typeof input.onlyIfIdle !== 'boolean') throw new TypeError('onlyIfIdle must be a boolean')
  return Object.freeze({
    ...validateRunContent(input),
    ...(input.onlyIfIdle ? { onlyIfIdle: true } : {}),
    sessionId: nonEmpty(input?.sessionId, 'sessionId'),
    parentNodeId: input?.parentNodeId === null ? null : nonEmpty(input?.parentNodeId, 'parentNodeId'),
  })
}

export type RunContent = Omit<RunInput, 'sessionId' | 'parentNodeId' | 'onlyIfIdle'>

export function validateRunContent(input: RunContent): RunContent {
  if (input && ('modelProfileId' in input || 'model' in input || 'selection' in input || 'llmPlan' in input)) {
    throw new TypeError('RunInput accepts only a modelId for model selection')
  }
  const rawFiles = input?.files ?? []
  if (!Array.isArray(rawFiles) || rawFiles.some(file => !file || typeof file !== 'object' || Array.isArray(file) || Object.keys(file).some(key => key !== 'snapshotId'))) throw new TypeError('invalid input files')
  const files = validateSnapshotIds(rawFiles.map(file => file.snapshotId))
  const images = input?.images ?? []
  if (!Array.isArray(images) || images.length > imageLimits.maxImages || images.some(image => !image || typeof image !== 'object' ||
    Array.isArray(image) || Object.keys(image).some(key => key !== 'assetId') || typeof image.assetId !== 'string' || !image.assetId.trim())) {
    throw new TypeError('invalid input images')
  }
  if (typeof input?.input !== 'string' || (!input.input.trim() && !images.length && !files.length)) throw new TypeError('input must contain text, images or files')
  if (input.questions !== undefined && typeof input.questions !== 'boolean') throw new TypeError('questions must be a boolean')
  return Object.freeze({
    ...(input.questions ? { questions: true } : {}),
    ...(input?.modelId === undefined ? {} : { modelId: nonEmpty(input.modelId, 'modelId') }),
    input: input.input.trim(),
    files: Object.freeze(files.map(snapshotId => Object.freeze({ snapshotId }))),
    images: Object.freeze(images.map(image => Object.freeze({ assetId: nonEmpty(image.assetId, 'assetId') }))),
    idempotencyKey: nonEmpty(input?.idempotencyKey, 'idempotencyKey'),
  })
}

export function sameRunInput(left: RunInput, right: RunInput): boolean {
  return left.input === right.input && left.parentNodeId === right.parentNodeId && left.modelId === right.modelId &&
    JSON.stringify((left.images ?? []).map(image => image.assetId)) === JSON.stringify((right.images ?? []).map(image => image.assetId)) &&
    JSON.stringify((left.files ?? []).map(file => file.snapshotId)) === JSON.stringify((right.files ?? []).map(file => file.snapshotId))
}

export function requestCancellation(run: Run, now: string): Run {
  return run.status === 'running' ? Object.freeze({ ...run, status: 'cancelling', updatedAt: now }) : run
}

export function settleRun(run: Run, outcome: RunOutcome, now: string): Run {
  if (run.status !== 'running' && run.status !== 'cancelling') return run
  // Infrastructure failure must remain visible even if cancellation was already requested.
  if (outcome.kind === 'cleanup-failed' || (outcome.kind === 'failed' && outcome.category === 'state-write-failure')) {
    return Object.freeze({ ...run, status: 'failed', error: outcome.error, errorCategory: outcome.category, updatedAt: now })
  }
  if (run.status === 'cancelling') return Object.freeze({ ...run, status: 'cancelled', updatedAt: now })
  if (outcome.kind === 'completed') {
    return Object.freeze({ ...run, status: 'completed', output: outcome.output, updatedAt: now })
  }
  if (outcome.kind === 'failed') {
    return Object.freeze({ ...run, status: 'failed', error: outcome.error, errorCategory: outcome.category, updatedAt: now })
  }
  return Object.freeze({ ...run, status: 'cancelled', updatedAt: now })
}
