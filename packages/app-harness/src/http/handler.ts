import { functionVersion, type RunEnvironmentAccess } from '@anybox/execution-environments/bindings'
import { grantUpdate, preferenceUpdate } from '@anybox/execution-environments/management'
import type { EnvironmentManagement, EnvironmentSelection, SelectionUpdate } from '@anybox/execution-environments/management'
import type { McpEnvironmentPort } from '@anybox/mcp-environment'
import type { ActivityLease, ProductActivityPort } from '@anybox/application-api/contracts'
import type { ApplicationHttpPort, ApplicationHttpContext } from '@anybox/application-api/node'
import type { SessionView, RunView, ProcessExitView } from '../core/api.js'
import { handleModelsApi } from './models-api.js'
import { handleSkillsApi, type SkillCommands } from './skills-api.js'
import { isSkillError } from '../core/skill/port.js'
import { failure, json, requestObject } from '@anybox/application-api/node'
import { promptRevision } from './validation.js'
import type { SessionPort } from '../core/session/port.js'
import { validateFilePath, validateFileSelections, validateSnapshotIds, validateFileTreePath, validId } from '../core/project-files/domain.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnedCall } from '../core/contracts.js'
import { computerCleanupTargets } from '../core/tool-environments/history.js'
import type { ImageRef } from '../core/image/port.js'
import { imageLimits } from '../core/image/limits.js'
import type { Run } from '../core/run/domain.js'
import type { InboxAction, InboxInput } from '../core/run/inbox.js'
import type { Session, SessionDefaults } from '../core/session/domain.js'
import { computerToolTarget } from '@anybox/computer-protocol'
import { listTools } from '../core/tool/catalog.js'
import type { ForwardedCommands } from '../core/commands.js'
import type { RunEvent } from '../core/run/execution.js'
import type { ValidatedToolRequest } from '../core/run/domain.js'
import { isModelsError } from '@anybox/models'
import { isModelFailure } from '../core/run/model.js'
import type { ModelsSettingsService, ModelsCatalogService, RunnableModelSummary, ProviderTemplate } from '@anybox/models'
import { isProjectUnavailableError } from '../core/project/component.js'
import type { Project } from '../core/project/component.js'
import type { DirectoryBrowseOptions, DirectoryCreated } from '../core/project/directories.js'
import { DirectoryPickerFailure } from '@anybox/directory-picker'
import { openRunChangeStream } from './run-change-stream.js'
import type { RunChangeStream } from './run-change-stream.js'
import type { RunChange } from '../core/run/notifications.js'
import type { ActivityOverview, ActivityStagePage, ProtocolViewFrame, ProtocolViewSnapshot } from '../core/view/types.js'
import type { ActivityQuery } from '../core/protocol-agents/activity-overview.js'
import type { PromptBinding, PromptCreateInput, PromptDocument, PromptEditInput,
  PromptSnapshot, PromptVersion } from '../core/prompt/domain.js'
import type { AttachCodeInput, AttachRequest, UnitAttachment, UnitKind, UnitScope } from '../core/unit/port.js'
import { isUnitError, validateUnitKind, validateUnitScope } from '../core/unit/domain.js'
import { isTransportError, parseUnitCapabilitiesHeader, transportLimits, unitCapabilitiesHeader, validateUnitRegistration } from '../core/unit/transport-domain.js'
import type { UnitRegistration, UnitReply, UnitRequest } from '../core/unit/transport-domain.js'
import type { JsonValue } from '@anybox/models'
import type { ComputerEnvironments } from '../core/computer/environments.js'
import { isCompactionFailure } from '../core/compaction/port.js'
import type { CompactionChange, CompactionStatus } from '../core/compaction/port.js'
import type { ContextCompaction } from '../core/session/domain.js'
import type { projectHistoryPage, projectHistoryPart } from '../core/protocol-agents/history.js'

type RunHistoryQuery =
  | ({ readonly activity: true } & ActivityQuery)
  | { readonly before?: number; readonly end?: number; readonly sub?: number }
  | { readonly record: number; readonly block: number; readonly part: number; readonly offset: number }

// An embedded HTTP adapter can omit capabilities that its composition cannot own.
type OptionalCommands = 'submitInbox' | 'getInbox' | 'findInboxMessage' | 'updateInbox' | 'openProject' | 'getRunEnvironmentAccess' | 'answerQuestion'
export interface HarnessServerApiCommands extends Omit<ForwardedCommands, OptionalCommands>, Partial<Pick<ForwardedCommands, OptionalCommands>> {
  listAgents(): readonly { readonly id: string }[]
  environmentManagement: EnvironmentManagement
  skills?: SkillCommands
  mcpConnections?: Pick<McpEnvironmentPort, 'connections' | 'createConnection' | 'refreshConnection' | 'disableConnection'>
  listTools(): ReturnType<typeof listTools>
  directoryPickerSupported(): boolean
  localDirectorySelectionSupported?(): boolean
  directoryBrowsingSupported(): boolean
  directoryCreationSupported(): boolean
  pickProject(signal: AbortSignal): Promise<Project | null>
  createSession(projectId: string, agentId: string, modelId?: string, workspaces?: import('../core/session/domain.js').SessionWorkspaceSelection): Promise<Session>
  setSessionDefaults(agentId: string, modelId: string | null, expectedRevision: number): Promise<SessionDefaults>
  selectSessionModel(sessionId: string, modelId: string): Promise<Session>
  getRunView(id: string, signal: AbortSignal): Promise<ProtocolViewSnapshot | undefined>
  getRunHistory(id: string, query: RunHistoryQuery, signal: AbortSignal): Promise<ActivityOverview | ActivityStagePage | ReturnType<typeof projectHistoryPage> | ReturnType<typeof projectHistoryPart> | undefined>
  startContextCompaction(sessionId: string, nodeId: string): Promise<CompactionStatus>
  getContextCompactionStatus(sessionId: string, nodeId: string): Promise<CompactionStatus>
  cancelContextCompaction(sessionId: string, nodeId: string): Promise<CompactionStatus>
  readonly modelsSettings: ModelsSettingsService
  readonly modelsCatalog: ModelsCatalogService
  listModels(): readonly RunnableModelSummary[]
  modelTemplates(): readonly ProviderTemplate[]
  listPrompts(): readonly PromptDocument[]
  getPrompt(id: string): PromptDocument | undefined
  createPrompt(input: PromptCreateInput): Promise<PromptDocument>
  editPrompt(id: string, revision: number, patch: PromptEditInput): Promise<PromptDocument>
  publishPrompt(id: string, revision: number): Promise<PromptVersion>
  getPromptVersions(id: string): readonly PromptVersion[]
  getAgentPrompts(id: string): readonly PromptSnapshot[]
  bindPrompt(id: string, versionId: string): Promise<PromptBinding>
  listComputerEnvironments?(): Promise<ComputerEnvironments>
  listUnitAttachments(): Promise<readonly UnitAttachment[]>
  createUnitAttachCode(input: AttachCodeInput): Promise<{ readonly attachment: UnitAttachment; readonly code: string }>
  revokeUnitAttachment(attachmentId: string): Promise<UnitAttachment>
  /** This harness server's instance identity, or null without an identity integration. */
  instanceId(): string | null
  attachUnit(input: AttachRequest): Promise<{ readonly attachment: UnitAttachment; readonly credential: string }>
  authenticateUnit(authorization: string | undefined): Promise<UnitAttachment>
  pollUnit(attachmentId: string, registration: UnitRegistration, signal: AbortSignal): Promise<readonly UnitRequest[]>
  replyUnit(attachmentId: string, replies: readonly UnitReply[]): void
  listLocalComputerAttachments(): Promise<readonly JsonValue[]>
  attachLocalComputer(input: { readonly harnessUrl: string; readonly code: string; readonly ceiling: JsonValue }): Promise<JsonValue>
  revokeLocalComputerAttachment(attachmentId: string): Promise<JsonValue>
}

export interface HarnessServerHttpHandler extends ApplicationHttpPort {
  notifyInboxChange(sessionId: string): void
  notifyRunChange(change: RunChange): void
  notifyProtocolView(progress: ProtocolViewFrame): void
  notifyCompactionChange(change: CompactionChange): void
  close(): Promise<void>
}

interface HttpFailure extends Error {
  readonly status: number
  readonly code: string
  /** The fixed model-side reason of a failed context compaction. */
  readonly category?: string
}



function isFailure(error: unknown): error is HttpFailure {
  return error instanceof Error && 'status' in error && 'code' in error
}

function knownFailure(error: unknown): HttpFailure {
  if (isSkillError(error)) {
    const { code } = error
    return failure(code === 'skill-invalid' ? 400 : code === 'skill-missing' ? 404 : code === 'skill-conflict' ? 409
      : code === 'skill-too-large' || code === 'skill-limit' ? 413 : 503, code)
  }
  if (isFailure(error)) return error
  if (error instanceof URIError) return failure(400, 'invalid-input')
  if (error instanceof TypeError) return failure(400, 'invalid-input')
  if (isModelsError(error)) {
    const status = error.code === 'conflict' || error.code === 'busy' ? 409
      : error.code === 'not-found' ? 404
      : error.code === 'invalid-config' || error.code === 'capability-unsupported' ? 400
      : error.code === 'context-window-exceeded' ? 413
      : error.code === 'timeout' ? 504 : 503
    return failure(status, error.code)
  }
  if (isModelFailure(error)) return failure(error.category === 'model-unavailable' ? 409
    : error.category === 'unsupported-request' ? 400 : error.category === 'context-window-exceeded' ? 413
    : error.category === 'timeout' ? 504 : 503, error.category)
  if (isCompactionFailure(error)) {
    const { category } = error
    if (category === 'node-not-found') return failure(404, 'node-not-found')
    if (category === 'session-archived' || category === 'legacy-session-readonly') return failure(409, category)
    if (category === 'closing') return failure(503, 'service-unavailable')
    return Object.assign(failure(409, 'context-compaction-failed'), { category })
  }
  if (isProjectUnavailableError(error)) return failure(409, 'project-unavailable')
  if (error instanceof DirectoryPickerFailure) {
    if (error.code === 'busy') return failure(409, 'picker-busy')
    if (error.code === 'unsupported') return failure(503, 'picker-unsupported')
    return failure(503, 'picker-unavailable')
  }
  if (error instanceof Error) {
    if (error.name === 'DirectoryBrowseFailure' && 'code' in error) {
      const code = String(error.code)
      return failure(code === 'directory-permission-denied' ? 403 : code === 'directory-missing' ? 404
        : ['directory-browse-expired', 'directory-browse-conflict', 'directory-exists'].includes(code) ? 409
        : ['directory-browse-invalid', 'directory-not-directory', 'directory-link-loop', 'directory-name-invalid'].includes(code) ? 400 : 503, code)
    }
    if (error.name === 'ProjectFileError' && 'code' in error) {
      const code = String(error.code)
      return failure(code === 'file-too-large' || code === 'file-tree-truncated' ? 413 : code === 'file-missing' ? 404
        : ['file-expired', 'file-changed', 'file-preparation-conflict', 'file-tree-expired', 'file-tree-conflict', 'file-tree-busy'].includes(code) ? 409
        : ['file-invalid', 'file-range-invalid', 'file-unsupported', 'file-corrupt'].includes(code) ? 400 : 503, code)
    }
    if (error.name === 'ImageAssetError' && 'code' in error) {
      const code = String(error.code)
      return failure(code === 'asset-too-large' ? 413 : code === 'asset-missing' ? 404 : code === 'asset-expired' ? 409
        : ['asset-invalid', 'asset-unsupported', 'asset-corrupt'].includes(code) ? 400 : 503, code)
    }
    if (isUnitError(error) || (error.name === 'ComputerWorkerError' && 'code' in error && String(error.code).startsWith('unit-'))) {
      const code = String((error as { code: string }).code)
      return failure(code === 'unit-attachment-missing' ? 404 : ['unit-invalid', 'unit-scope-exceeded', 'unit-kind-mismatch'].includes(code) ? 400
        : code === 'unit-credential-invalid' ? 401 : code === 'unit-attachments-closed' ? 503 : 409, code)
    }
    if (isTransportError(error)) return failure(error.code === 'unit-transport-invalid' ? 400 : 503, error.code)
    if (error.name === 'ComputerWorkerError' && 'code' in error) {
      const code = String(error.code)
      return failure(['worker-attachment-invalid', 'worker-invalid'].includes(code) ? 400 : code === 'worker-attachment-missing' ? 404
        : ['worker-attachment-local', 'worker-attachment-conflict'].includes(code) ? 409 : /^worker-attach-/.test(code) ? 502 : 503, code)
    }
    if (/^unknown (agent|session|project|prompt) /.test(error.message)) return failure(404, 'not-found')
    if (error.message === 'prompt draft revision conflict') return failure(409, 'prompt-conflict')
    if (error.message === 'prompt draft has no unpublished changes') return failure(409, 'prompt-publication-conflict')
    if (error.message === 'prompt access denied' || error.message === 'agent configuration access denied') {
      return failure(403, 'prompt-forbidden')
    }
    if ('code' in error && error.code === 'node-not-found') return failure(404, 'node-not-found')
    if ('code' in error && error.code === 'invalid-history') return failure(409, 'invalid-history')
    if ('code' in error && error.code === 'session-defaults-conflict') return failure(409, 'session-defaults-conflict')
    if ('code' in error && error.code === 'agent-tools-conflict') return failure(409, 'agent-tools-conflict')
    if ('code' in error && ['session-archived', 'session-has-active-runs', 'legacy-session-readonly', 'protocol-mismatch', 'history-incompatible', 'native-history-unavailable'].includes(String(error.code))) return failure(409, String(error.code))
    if (/idempotency key already used/.test(error.message)) {
      return failure(409, 'conflict')
    }
    if (/service is unavailable|harness server is closing|service is closing|prompt storage is closing|agent prompt bindings are closing/.test(error.message)) {
      return failure(503, 'service-unavailable')
    }
  }
  return failure(500, 'internal-error')
}



function sessionView(session: Session): SessionView {
  return {
    id: session.id, title: session.title, projectId: session.projectId, agentId: session.agentId, createdAt: session.createdAt,
    modelId: session.modelId, archivedAt: session.archivedAt, toolSelection: session.toolSelection,
    ...(session.workspaceBindings ? { workspaceBindings: session.workspaceBindings } : {}),
    ...(session.toolEnvironments ? { toolEnvironments: session.toolEnvironments } : {}),
    protocolId: session.protocolId, historyMode: session.historyMode,
  }
}

function runView(run: Run): RunView {
  return {
    id: run.id, sessionId: run.sessionId, input: run.input, images: run.images ?? [], files: run.files ?? [], status: run.status,
    createdAt: run.createdAt, updatedAt: run.updatedAt, revision: run.revision, history: run.history,
    modelId: run.modelId, requestedModelId: run.requestedModelId, modelSnapshot: run.modelSnapshot,
    ...(run.protocolBinding ? { protocolBinding: run.protocolBinding } : {}),
    ...(run.estimatedInputTokens === undefined ? {} : { estimatedInputTokens: run.estimatedInputTokens }),
    ...(run.compactionId === undefined ? {} : { compactionId: run.compactionId }),
    ...(run.legacyModelSnapshot ? { legacyModelSnapshot: run.legacyModelSnapshot } : {}),
    ...(run.resultNodeId ? { resultNodeId: run.resultNodeId } : {}),
    ...(run.output === undefined ? {} : { output: run.output }),
    ...(run.error === undefined ? {} : { error: run.error }),
    ...(run.errorCategory === undefined ? {} : { errorCategory: run.errorCategory }),
  }
}

/** The covered context reference stays internal; the summary text is returned only by its own route. */
function compactionView(compaction: ContextCompaction, summary = false): object {
  const { id, sessionId, coveredNodeId, instructionVersion, modelId, modelRevision, protocolId, tokensBefore, tokensAfter, createdAt } = compaction
  return { id, sessionId, coveredNodeId, instructionVersion, modelId, modelRevision, protocolId, tokensBefore, tokensAfter, createdAt,
    ...(summary ? { summary: compaction.summary } : {}) }
}

function compactionStatusView(status: CompactionStatus): object {
  if (status.state === 'completed') return { state: status.state, compaction: compactionView(status.compaction) }
  if (status.state === 'failed') return { state: status.state, code: 'context-compaction-failed', category: status.category, failedAt: status.failedAt }
  return status
}

function promptView(document: PromptDocument): object {
  const { revision, kind, role, content } = document.draft
  return { id: document.id, name: document.name, description: document.description,
    draft: { revision, kind, role, content }, versionIds: document.versionIds,
    ...(document.publishedDraftRevision === undefined ? {} : { publishedDraftRevision: document.publishedDraftRevision }) }
}

function promptVersionView(version: PromptVersion): object {
  const { id, documentId, kind, role, content, createdAt } = version
  return { id, documentId, kind, role, content, createdAt }
}



function outputSummary(value: string): { readonly text: string; readonly truncated: boolean } {
  const parts: string[] = []
  let bytes = 0
  for (const character of value) {
    const size = Buffer.byteLength(character, 'utf8')
    if (bytes + size > 2_048) return { text: parts.join(''), truncated: true }
    parts.push(character)
    bytes += size
  }
  return { text: value, truncated: false }
}

const computerVersions = new Map(listTools().map(tool => [tool.toolId, functionVersion(tool)]))

function builtinComputerTool(name: string, grant?: RunEnvironmentAccess['functions'][number]['grant']): boolean {
  if (!grant) return true
  const tool = grant.tool
  return tool.environmentId === 'computer' && tool.toolId === name && computerVersions.get(name) === tool.version
}

function toolCallView(call: ValidatedToolRequest, access?: RunEnvironmentAccess, units?: Run['units']): object {
  const grant = access?.functions.find(route => route.name === call.name)?.grant
  const member = grant?.tool.environmentId === 'computer' ? units?.workspaces?.find(item => computerToolTarget(item.unit) === grant.tool.targetId) : undefined
  const alias = member && /^(?:main|workspace\d+)__(.+)$/.exec(call.name)?.[1]
  const originalName = alias && builtinComputerTool(alias, grant) ? alias : undefined
  const binding = grant ? { environmentTool: grant.tool, ...(member && originalName ? {
    workspace: { name: member.name, path: member.path, originalName },
  } : {}) } : {}
  if (call.name === 'bash' && builtinComputerTool(call.name, grant) && typeof call.arguments.command === 'string') return { ...binding, id: call.id, name: call.name, command: call.arguments.command }
  if (originalName === 'apply_patch' && typeof call.arguments.patch === 'string') {
    const patch = outputSummary(call.arguments.patch)
    return { ...binding, id: call.id, name: call.name, arguments: { patch: patch.text }, patchTruncated: patch.truncated }
  }
  if (call.name !== 'apply_patch' || !builtinComputerTool(call.name, grant) || typeof call.arguments.patch !== 'string') return { ...binding, id: call.id, name: call.name, arguments: call.arguments }
  const patch = outputSummary(call.arguments.patch)
  return { ...binding, id: call.id, name: call.name, patch: patch.text, patchTruncated: patch.truncated }
}

function runEventView(event: RunEvent, access?: RunEnvironmentAccess, units?: Run['units']): object {
  const base = { seq: event.seq, at: event.at, kind: event.kind,
    ...('operationId' in event && event.operationId !== undefined ? { operationId: event.operationId } : {}) }
  switch (event.kind) {
    case 'operation-started': return { ...base, operationKind: event.operationKind,
      ...(event.operationKind === 'model' && access?.search ? { hostedSearch: access.search.tool } : {}) }
    case 'operation-observed': return { ...base, ...processExitProjection(event.result, Boolean(units?.workspaces)) }
    case 'operation-failed': return { ...base, category: event.category, ...processExitProjection(event.result, Boolean(units?.workspaces)) }
    case 'model-started': return base
    case 'model-tool-calls': return { ...base, calls: event.calls.map(call => toolCallView(call, access, units)) }
    case 'tool-skipped': return { ...base, ...toolCallView(event.call, access, units), requestId: event.call.id }
    case 'tool-started': return { ...base, ...toolCallView(event.call, access, units), requestId: event.call.id,
      ...(event.parentRequestId === undefined ? {} : { parentRequestId: event.parentRequestId }) }
    case 'tool-observed': {
      const grant = access?.functions.find(route => route.name === event.name)?.grant
      const result = event.result && typeof event.result === 'object' && !Array.isArray(event.result)
        ? event.result as Readonly<Record<string, JsonValue>> : undefined
      const bashAlias = units?.workspaces && grant && builtinComputerTool('bash', grant)
      if (bashAlias && typeof result?.stdout === 'string' && typeof result.stderr === 'string') {
        const stdout = outputSummary(result.stdout), stderr = outputSummary(result.stderr)
        return { ...base, name: event.name, requestId: event.requestId, result: { exitCode: result.exitCode, signal: result.signal,
          stdout: stdout.text, stderr: stderr.text, truncated: result.truncated === true || stdout.truncated || stderr.truncated } }
      }
      if (event.name !== 'bash' || !builtinComputerTool(event.name, grant) || typeof result?.stdout !== 'string' || typeof result.stderr !== 'string') return { ...base, name: event.name, requestId: event.requestId, result: event.result,
        ...('images' in event && event.images?.length ? { images: event.images } : {}) }
      const stdout = outputSummary(result.stdout)
      const stderr = outputSummary(result.stderr)
      return { ...base, name: event.name, requestId: event.requestId, exitCode: result.exitCode,
        signal: result.signal, stdout: stdout.text, stderr: stderr.text,
        truncated: result.truncated || stdout.truncated || stderr.truncated }
    }
    case 'tool-failed': return { ...base, name: event.name, requestId: event.requestId, category: event.category,
      ...(event.result === undefined ? {} : { result: event.result }), ...(event.images?.length ? { images: event.images } : {}) }
    case 'terminal': return { ...base, status: event.status,
      ...(event.errorCategory ? { errorCategory: event.errorCategory } : {}) }
    case 'interrupted': return { ...base, previousPhase: event.previousPhase }
  }
}

function processExitProjection(value: import('@anybox/models').JsonValue | undefined, includeTargets: boolean): { readonly processes?: readonly ProcessExitView[] } {
  const processes: ProcessExitView[] = []
  for (const { targetId, receipt } of computerCleanupTargets(value)) {
    if (!Array.isArray(receipt.processes)) continue
    for (const raw of receipt.processes.slice(0, 64)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const item = raw as Readonly<Record<string, import('@anybox/models').JsonValue>>
      if (typeof item.session_id !== 'number' || !Number.isSafeInteger(item.session_id) || item.session_id < 1 ||
        (item.exit_code !== null && (typeof item.exit_code !== 'number' || !Number.isSafeInteger(item.exit_code))) ||
        (item.signal !== null && typeof item.signal !== 'string') || typeof item.output !== 'string') continue
      const output = outputSummary(item.output)
      processes.push({ ...(includeTargets && targetId ? { targetId } : {}), sessionId: item.session_id, exitCode: item.exit_code, signal: item.signal, output: output.text,
        truncated: item.truncated === true || output.truncated, terminated: item.terminated === true, timedOut: item.timed_out === true,
        ...(typeof item.error === 'string' ? { error: outputSummary(item.error).text } : {}) })
    }
  }
  return processes.length ? { processes } : {}
}



/** Unit replies carry tool observations; bytes of images travel separately. */
const unitReplyBytes = 32 * 1024 * 1024

function integerQuery(url: URL, key: string, fallback: number, min: number, max: number): number {
  const raw = url.searchParams.get(key)
  const value = raw === null ? fallback : /^\d+$/.test(raw) ? Number(raw) : NaN
  if (!Number.isSafeInteger(value) || value < min || value > max) throw failure(400, 'invalid-input')
  return value
}

function runHistoryQuery(url: URL): RunHistoryQuery | undefined {
  const params = url.searchParams
  if (!params.size) return undefined
  const number = (key: string, min = 0) => integerQuery(url, key, NaN, min, Number.MAX_SAFE_INTEGER)
  if (params.get('activity') === '1') {
    if (params.size === 1) return { activity: true }
    if (params.size === 2 && params.has('before')) return { activity: true, before: number('before', 1) }
    if (params.get('stages') === '1') {
      const query = { activity: true, stages: true } as const
      if (params.size === 2) return query
      if (params.size === 3) {
        if (params.has('before')) return { ...query, before: number('before', 1) }
        if (params.has('offset')) return { ...query, offset: number('offset') }
        if (params.has('call')) return { ...query, call: number('call') }
      }
    }
    throw failure(400, 'invalid-input')
  }
  if (params.get('history') === '1') {
    if (params.size === 1) return {}
    const before = number('before', 1)
    if (params.size === 2) return { before }
    if (params.size === 4) return { before, end: number('end'), sub: number('sub') }
  } else if (params.size === 4) {
    return { record: number('record', 1), block: number('block'), part: number('part'), offset: number('offset') }
  }
  throw failure(400, 'invalid-input')
}

/** Hosts model management DTOs and harness server commands; secret reads remain private to Models. */
export interface HarnessServerHttpOptions {
  readonly activity?: ProductActivityPort
  readonly currentCommands?: () => HarnessServerApiCommands
  readonly onRevoked?: (listener: (id: string) => void | Promise<void>) => (() => void)
}
export function createHarnessServerHttpHandler(initialCommands: HarnessServerApiCommands, options: HarnessServerHttpOptions = {}): HarnessServerHttpHandler {
  const signals = new WeakMap<ServerResponse, AbortSignal>()
  const cancelledByHost = (response: ServerResponse, cancel: () => void) => {
    const signal = signals.get(response)
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    return () => signal?.removeEventListener('abort', cancel)
  }
  const commands = initialCommands
  let closing = false
  const pickerRequests = new Set<AbortController>()
  const cancellableRequests = new Map<AbortController, Promise<unknown>>()
  const imageRequests = new Map<AbortController, Promise<unknown>>()
  const unitRequests = new Map<AbortController, Promise<unknown>>()
  const directoryRequests = new Map<AbortController, Promise<unknown>>()
  const treeRequests = new Map<AbortController, Promise<unknown>>()
  const resourceRequestOwners = new Map<AbortController, string>()
  const trees = new Map<string, { owner: string; sessionId: string;
    page: (page: number, signal: AbortSignal) => ReturnType<SessionPort['readProjectFileTreePage']>;
    close: () => Promise<void>; lease?: ActivityLease; unsubscribe?: () => void }>()
  const treeCleanups = new Set<Promise<void>>()
  const closeTree = (owner: string, sessionId: string, cursorId: string): Promise<void> => {
    const tree = trees.get(cursorId), matches = tree?.owner === owner && tree.sessionId === sessionId
    const task = matches ? tree.close() : (options.currentCommands?.() ?? commands).closeProjectFileTree(sessionId, owner, cursorId)
    treeCleanups.add(task)
    void task.then(() => {
      if (matches && trees.get(cursorId) === tree) { trees.delete(cursorId); tree.unsubscribe?.(); tree.lease?.release() }
    }, () => { if (matches) tree.lease?.release() }).finally(() => treeCleanups.delete(task)).catch(() => {})
    return task
  }
  const directoryBrowses = new Map<string, { owner: string;
    create: (name: string, signal: AbortSignal) => OwnedCall<DirectoryCreated>;
    close: () => Promise<void>; lease?: ActivityLease; unsubscribe?: () => void }>()
  const directoryCleanups = new Set<Promise<void>>()
  const closeDirectoryBrowse = (owner: string, browseId: string): Promise<void> => {
    const browse = directoryBrowses.get(browseId)
    const task = browse?.owner === owner ? browse.close() : (options.currentCommands?.() ?? commands).closeDirectoryBrowse(owner, browseId)
    directoryCleanups.add(task)
    void task.then(() => { if (directoryBrowses.get(browseId)?.owner === owner) { directoryBrowses.delete(browseId); browse?.unsubscribe?.(); browse?.lease?.release() } }, () => { browse?.lease?.release() })
      .finally(() => directoryCleanups.delete(task))
    return task
  }
  const imageRequest = async <T>(request: IncomingMessage, response: ServerResponse, work: (signal: AbortSignal) => Promise<T>, requests = imageRequests, owner?: string): Promise<T> => {
    if (closing) throw failure(503, 'service-unavailable')
    const abort = new AbortController()
    const disconnected = () => { if (!response.writableEnded) abort.abort() }
    const stopReading = () => { if (!request.complete) request.destroy() }
    response.once('close', disconnected)
    abort.signal.addEventListener('abort', stopReading, { once: true })
    const unsubscribe = cancelledByHost(response, () => abort.abort())
    if (response.destroyed) abort.abort()
    const task = Promise.resolve().then(() => work(abort.signal))
    requests.set(abort, task)
    if (owner !== undefined) resourceRequestOwners.set(abort, owner)
    try { return await task }
    finally { unsubscribe(); requests.delete(abort); resourceRequestOwners.delete(abort); response.off('close', disconnected); abort.signal.removeEventListener('abort', stopReading) }
  }
  const joinImageCall = async <T>(call: OwnedCall<T>, signal: AbortSignal, kind: 'image' | 'file' | 'directory' = 'image'): Promise<T> => {
    const cancel = () => call.cancel('Web resource request cancelled')
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    // A replacement service may fail during exit without ever settling result.
    // Observe both promises now; a done failure must not leave HTTP shutdown waiting forever.
    const exited = call.done.then(() => undefined, () => ({ error: failure(503, kind === 'directory' ? 'directory-browse-cleanup-failed' : kind === 'file' ? 'file-cleanup-failed' : 'asset-cleanup-failed') }))
    const exitFailure = exited.then(exit => {
      if (exit) { call.cancel('image resource cleanup failed'); throw exit.error }
      return new Promise<never>(() => {})
    })
    try { return await Promise.race([call.result, exitFailure]) }
    catch (error) { call.cancel('image request failed'); throw error }
    finally {
      const failure = await exited
      signal.removeEventListener('abort', cancel)
      if (failure) throw failure.error
    }
  }
  const cancellableRequest = async <T>(response: ServerResponse, work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    if (closing) throw failure(503, 'service-unavailable')
    const controller = new AbortController()
    const disconnected = () => { if (!response.writableEnded) controller.abort() }
    response.once('close', disconnected)
    const unsubscribe = cancelledByHost(response, () => controller.abort())
    if (response.destroyed) controller.abort()
    // Register before invoking any asynchronous service work.
    const task = Promise.resolve().then(() => work(controller.signal))
    cancellableRequests.set(controller, task)
    try { return await task }
    finally { unsubscribe(); cancellableRequests.delete(controller); response.off('close', disconnected) }
  }
  const waitRequests = new Set<() => void>()
  const changeStreams = new Set<RunChangeStream>()
  const unsubscribe = options.onRevoked?.(async id => {
    const requests: Promise<unknown>[] = [], cleanups: Promise<void>[] = []
    for (const [controller, owner] of resourceRequestOwners) if (owner === id) {
      controller.abort('authentication revoked')
      const request = treeRequests.get(controller) ?? directoryRequests.get(controller) ?? imageRequests.get(controller)
      if (request) requests.push(request)
    }
    for (const [browseId, browse] of directoryBrowses) if (browse.owner === id) cleanups.push(closeDirectoryBrowse(browse.owner, browseId))
    for (const [cursorId, tree] of trees) if (tree.owner === id) cleanups.push(closeTree(tree.owner, tree.sessionId, cursorId))
    // Cancelled requests may publish a cursor only while their exit is being joined; their handlers close it.
    await Promise.allSettled(requests)
    const exits = await Promise.allSettled(cleanups)
    const failures = exits.flatMap(exit => exit.status === 'rejected' ? [exit.reason] : [])
    if (failures.length) throw new AggregateError(failures, 'revoked directory cleanup failed')
  })
  const handlers = new Set<Promise<void>>(), bodies = new Set<IncomingMessage>()
  const handle = (request: IncomingMessage, response: ServerResponse, relative: URL, context: ApplicationHttpContext): Promise<void> => {
    signals.set(response, context.signal)
    bodies.add(request)
    request.once('end', () => bodies.delete(request)); request.once('close', () => bodies.delete(request))
    const handler = (async () => {
      if (closing || context.signal.aborted) throw failure(503, 'service-unavailable')
      const method = request.method ?? 'GET'
      const url = new URL(relative)
      url.pathname = '/api/v1' + (relative.pathname === '/' ? '' : relative.pathname)
      const path = url.pathname
      const commands = options.currentCommands?.() ?? initialCommands
      const directoryOwner = context.actorId, productId = context.appId
      // The listener dispatches unit routes separately; the application authenticates their unit credentials.
      const unitRoute = path === '/api/v1/units/unit' || path.startsWith('/api/v1/units/unit/')
      if (context.principal === 'unit' || unitRoute) {
        if (context.principal !== 'unit' || !unitRoute) throw failure(404, 'not-found')
        if (method === 'POST' && path === '/api/v1/units/unit/attach') {
          const body = await requestObject(request, ['code', 'unitKind', 'unitId', 'contractVersion', 'capabilities', 'ceiling'], transportLimits.maxAttachBodyBytes)
          let unitKind: UnitKind, ceiling: UnitScope
          try { unitKind = validateUnitKind(body.unitKind); ceiling = validateUnitScope(body.ceiling) } catch { throw failure(400, 'invalid-input') }
          if (typeof body.code !== 'string' || typeof body.unitId !== 'string' || typeof body.contractVersion !== 'string') throw failure(400, 'invalid-input')
          const result = await commands.attachUnit({ code: body.code, unitKind, unitId: body.unitId, contractVersion: body.contractVersion, ceiling,
            ...(body.capabilities === undefined ? {} : { capabilities: body.capabilities as JsonValue }) })
          json(response, 201, { attachment: result.attachment, credential: result.credential, instanceId: commands.instanceId() })
          return
        }
        const attachment = await commands.authenticateUnit(request.headers.authorization)
        const instanceId = commands.instanceId()
        if (instanceId !== null && request.headers['x-anybox-instance-id'] !== instanceId) throw failure(409, 'instance-mismatch')
        if ((method === 'GET' || method === 'POST') && path === '/api/v1/units/unit/poll') {
          const params = Object.fromEntries(url.searchParams)
          const report = method === 'POST' ? await requestObject(request, ['computerTools'], transportLimits.maxPollBodyBytes) : undefined
          let registration: UnitRegistration
          try {
            if ('capabilities' in params || params.unitId !== attachment.unitId || (report && (attachment.unitKind !== 'computer' ||
                request.headers[unitCapabilitiesHeader] !== undefined || !report.computerTools || typeof report.computerTools !== 'object' ||
                !('schemaVersion' in report.computerTools) || report.computerTools.schemaVersion !== 2))) throw failure(400, 'invalid-input')
            const capabilities = report ?? parseUnitCapabilitiesHeader(request.headers[unitCapabilitiesHeader])
            registration = validateUnitRegistration({ ...params, ...(params.waitMs === undefined ? {} : { waitMs: Number(params.waitMs) }),
              ...(capabilities === undefined ? {} : { capabilities }) })
          } catch { throw failure(400, 'invalid-input') }
          const requests = await imageRequest(request, response, signal => commands.pollUnit(attachment.attachmentId, registration, signal), unitRequests)
          json(response, 200, { requests }); return
        }
        if (method === 'POST' && path === '/api/v1/units/unit/bytes') {
          // Byte channel: the unit pushes an image's raw bytes into the Session's draft assets and gets the receipt it must quote.
          const scope = url.searchParams.get('scope')
          if (!scope || scope.length > 1024 || /[\0-\x1f\x7f]/.test(scope) || [...url.searchParams.keys()].some(key => key !== 'scope')) throw failure(400, 'invalid-input')
          const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
          if (!imageLimits.acceptedMediaTypes.includes(contentType as ImageRef['mediaType'])) throw failure(415, 'image-required')
          const sha256 = request.headers['x-anybox-sha256'], byteLength = Number(request.headers['x-anybox-byte-length'])
          if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isSafeInteger(byteLength) || byteLength < 1 || byteLength > imageLimits.maxBytes) throw failure(400, 'invalid-input')
          if (Number(request.headers['content-length']) > imageLimits.maxBytes) throw failure(413, 'asset-too-large')
          const image = await imageRequest(request, response, async signal => {
            async function* bytes() {
              let length = 0
              for await (const chunk of request) {
                if (signal.aborted) throw failure(503, 'asset-cancelled')
                const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
                length += data.byteLength
                if (length > imageLimits.maxBytes) throw failure(413, 'asset-too-large')
                yield data
              }
            }
            return joinImageCall(commands.importImage(scope, bytes(), signal), signal)
          }, unitRequests)
          if (image.sha256 !== sha256 || image.byteLength !== byteLength) throw failure(409, 'bytes-mismatch')
          json(response, 201, { assetId: image.assetId, sha256: image.sha256, byteLength: image.byteLength, mimeType: image.mediaType }); return
        }
        if (method === 'POST' && path === '/api/v1/units/unit/replies') {
          const body = await requestObject(request, ['bootId', 'replies'], unitReplyBytes)
          if (!Array.isArray(body.replies)) throw failure(400, 'invalid-input')
          commands.replyUnit(attachment.attachmentId, body.replies as UnitReply[])
          json(response, 200, { ok: true }); return
        }
        if (method === 'POST' && path === '/api/v1/units/unit/revoke') {
          await requestObject(request, [])
          json(response, 200, await commands.revokeUnitAttachment(attachment.attachmentId)); return
        }
        throw failure(404, 'not-found')
      }
      if (method === 'POST' && path === '/api/v1/projects/directories/browse') {
        if (!commands.directoryBrowsingSupported?.()) throw failure(503, 'directory-browse-unsupported')
        if (url.search) throw failure(400, 'invalid-input')
        const body = await requestObject(request, ['action', 'path', 'query', 'showHidden', 'browseId', 'page'])
        const result = await imageRequest(request, response, async signal => {
          if (body.action === 'open') {
            if (body.browseId !== undefined || body.page !== undefined ||
                body.path !== undefined && typeof body.path !== 'string' || body.query !== undefined && typeof body.query !== 'string' ||
                body.showHidden !== undefined && typeof body.showHidden !== 'boolean') throw failure(400, 'invalid-input')
            const input: DirectoryBrowseOptions = {
              ...(body.path === undefined ? {} : { path: body.path as string }),
              ...(body.query === undefined ? {} : { query: body.query as string }),
              ...(body.showHidden === undefined ? {} : { showHidden: body.showHidden as boolean }),
            }
            const opened = await joinImageCall(commands.openDirectoryBrowse(directoryOwner, input, signal), signal, 'directory')
            const browse = { owner: directoryOwner,
              create: (name: string, signal: AbortSignal) => commands.createDirectory(directoryOwner, opened.browseId, name, signal),
              close: () => commands.closeDirectoryBrowse(directoryOwner, opened.browseId), lease: undefined as ActivityLease | undefined, unsubscribe: undefined as (() => void) | undefined }
            directoryBrowses.set(opened.browseId, browse)
            const unlisten = cancelledByHost(response, () => { void closeDirectoryBrowse(directoryOwner, opened.browseId).catch(() => {}) })
            browse.lease = options.activity?.enter(productId, { blocking: false, cancel: () => { void closeDirectoryBrowse(directoryOwner, opened.browseId).catch(() => {}) } })
            const retired = commands.onDirectoryBrowseRetired?.(id => {
              if (id === opened.browseId && directoryBrowses.get(id) === browse) { directoryBrowses.delete(id); browse.lease?.release(); browse.unsubscribe?.() }
            })
            browse.unsubscribe = () => { unlisten(); retired?.() }
            if (closing || signal.aborted) {
              await closeDirectoryBrowse(directoryOwner, opened.browseId)
              throw failure(503, 'directory-browse-cancelled')
            }
            return opened
          }
          if (body.action !== 'page' || body.path !== undefined || body.query !== undefined || body.showHidden !== undefined ||
              typeof body.browseId !== 'string' || !body.browseId || body.browseId.length > 200 ||
              typeof body.page !== 'number' || !Number.isSafeInteger(body.page) || body.page < 0) throw failure(400, 'invalid-input')
          return joinImageCall(commands.readDirectoryPage(directoryOwner, body.browseId, body.page, signal), signal, 'directory')
        }, directoryRequests, directoryOwner)
        json(response, 200, result); return
      }
      if (method === 'POST' && path === '/api/v1/projects/directories/close') {
        if (!commands.directoryBrowsingSupported?.()) throw failure(503, 'directory-browse-unsupported')
        if (url.search) throw failure(400, 'invalid-input')
        const body = await requestObject(request, ['browseId'])
        if (typeof body.browseId !== 'string' || !body.browseId || body.browseId.length > 200) throw failure(400, 'invalid-input')
        await imageRequest(request, response, () => closeDirectoryBrowse(directoryOwner, body.browseId as string), directoryRequests, directoryOwner)
        json(response, 200, { ok: true }); return
      }
      if (method === 'POST' && path === '/api/v1/projects/directories/create') {
        if (!commands.directoryCreationSupported?.()) throw failure(503, 'directory-create-unsupported')
        if (url.search) throw failure(400, 'invalid-input')
        const body = await requestObject(request, ['browseId', 'name'])
        if (typeof body.browseId !== 'string' || !body.browseId || body.browseId.length > 200 ||
            typeof body.name !== 'string') throw failure(400, 'invalid-input')
        const browse = directoryBrowses.get(body.browseId)
        if (!browse || browse.owner !== directoryOwner) throw failure(409, 'directory-browse-expired')
        const result = await imageRequest(request, response,
          signal => joinImageCall(browse.create(body.name as string, signal), signal, 'directory'), directoryRequests, directoryOwner)
        json(response, 201, result); return
      }
      const projectWorkspaces = /^\/api\/v1\/projects\/([^/]+)\/workspaces$/.exec(path)
      if (projectWorkspaces && method === 'GET') {
        json(response, 200, await commands.listProjectWorkspaces(decodeURIComponent(projectWorkspaces[1]))); return
      }
      if (projectWorkspaces && method === 'POST') {
        const body = await requestObject(request, ['requestId', 'expectedRevision', 'name', 'path', 'computerAttachmentId'])
        json(response, 200, await commands.addProjectWorkspace(decodeURIComponent(projectWorkspaces[1]), {
          requestId: body.requestId as string, expectedRevision: body.expectedRevision as number,
          name: body.name as string, path: body.path as string, computerAttachmentId: body.computerAttachmentId as string,
        })); return
      }
      const editWorkspace = /^\/api\/v1\/projects\/([^/]+)\/workspaces\/([^/]+)\/(rename|remove)$/.exec(path)
      if (editWorkspace && method === 'POST') {
        const rename = editWorkspace[3] === 'rename'
        const body = await requestObject(request, rename ? ['requestId','expectedRevision','name'] : ['requestId','expectedRevision'])
        const project = decodeURIComponent(editWorkspace[1]), member = decodeURIComponent(editWorkspace[2])
        const input = { requestId: body.requestId as string, expectedRevision: body.expectedRevision as number }
        const result = rename ? await commands.renameProjectWorkspace(project, member, { ...input, name: body.name as string })
          : await commands.removeProjectWorkspace(project, member, input)
        json(response, 200, result); return
      }
      if (method === 'POST' && path === '/api/v1/projects') {
        const body = await requestObject(request, ['path', 'computerAttachmentId'])
        if (!commands.openProject) throw failure(503, 'service-unavailable')
        if (body.computerAttachmentId !== undefined && (typeof body.computerAttachmentId !== 'string' || !body.computerAttachmentId.trim())) throw failure(400, 'invalid-input')
        json(response, 200, await commands.openProject(body.path as string, body.computerAttachmentId === undefined ? undefined : { computerAttachmentId: body.computerAttachmentId as string })); return
      }
      if (method === 'GET' && path === '/api/v1/changes') {
        const ids = url.searchParams.getAll('sessionId')
        if (ids.length < 1 || ids.length > 4 || new Set(ids).size !== ids.length ||
            ids.some(id => !id.trim() || id.length > 1024) ||
            [...url.searchParams.keys()].some(key => key !== 'sessionId')) throw failure(400, 'invalid-input')
        for (const id of ids) if (!await commands.getSession(id)) throw failure(404, 'not-found')
        // Validation yields: shutdown/disconnection may have happened before stream admission.
        if (closing || context.signal.aborted) throw failure(503, 'service-unavailable')
        if (response.destroyed) return
        if (changeStreams.size >= 64) throw failure(503, 'service-unavailable')
        const stream = openRunChangeStream(response, new Set(ids))
        changeStreams.add(stream)
        const unsubscribe = cancelledByHost(response, () => stream.close())
        try { await stream.done } finally { unsubscribe(); changeStreams.delete(stream) }
        return
      }
      if (method === 'GET' && path === '/api/v1/computer-environments') {
        if (url.search) throw failure(400, 'invalid-input')
        if (!commands.listComputerEnvironments) throw failure(503, 'service-unavailable')
        json(response, 200, await commands.listComputerEnvironments()); return
      }
      if (method === 'GET' && path === '/api/v1/units/attachments') {
        json(response, 200, await commands.listUnitAttachments())
        return
      }
      if (method === 'POST' && path === '/api/v1/units/attach-codes') {
        const body = await requestObject(request, ['unitKind', 'scope', 'ttlMs'])
        let unitKind: UnitKind, scope: UnitScope
        try { unitKind = validateUnitKind(body.unitKind); scope = validateUnitScope(body.scope) } catch { throw failure(400, 'invalid-input') }
        if (body.ttlMs !== undefined && (typeof body.ttlMs !== 'number' || !Number.isSafeInteger(body.ttlMs))) throw failure(400, 'invalid-input')
        json(response, 201, await commands.createUnitAttachCode({ unitKind, scope, ...(body.ttlMs === undefined ? {} : { ttlMs: body.ttlMs as number }) }))
        return
      }
      const unitRevokeMatch = /^\/api\/v1\/units\/attachments\/([^/]+)\/revoke$/.exec(path)
      if (method === 'POST' && unitRevokeMatch) {
        await requestObject(request, [])
        json(response, 200, await commands.revokeUnitAttachment(decodeURIComponent(unitRevokeMatch[1])))
        return
      }
      // The device owner's control of this harness server's own worker: consume codes from other harness servers, list, revoke.
      if (method === 'GET' && path === '/api/v1/units/local-computer/attachments') {
        json(response, 200, await commands.listLocalComputerAttachments()); return
      }
      if (method === 'POST' && path === '/api/v1/units/local-computer/attachments') {
        const body = await requestObject(request, ['harnessUrl', 'code', 'ceiling'])
        if (typeof body.harnessUrl !== 'string' || typeof body.code !== 'string' || body.ceiling === undefined) throw failure(400, 'invalid-input')
        json(response, 201, await commands.attachLocalComputer({ harnessUrl: body.harnessUrl, code: body.code, ceiling: body.ceiling as JsonValue })); return
      }
      const localRevokeMatch = /^\/api\/v1\/units\/local-computer\/attachments\/([^/]+)\/revoke$/.exec(path)
      if (method === 'POST' && localRevokeMatch) {
        await requestObject(request, [])
        json(response, 200, await commands.revokeLocalComputerAttachment(decodeURIComponent(localRevokeMatch[1]))); return
      }
      if (method === 'GET' && path === '/api/v1/agents') {
        json(response, 200, commands.listAgents())
        return
      }
      if (path === '/api/v1/skills' || path.startsWith('/api/v1/skills/')) {
        const skills = commands.skills
        if (!skills) throw failure(503, 'skill-unavailable')
        const result = await imageRequest(request, response, signal => handleSkillsApi(request, url, skills, signal), imageRequests, context.actorId)
        json(response, 200, result)
        return
      }
      if (path === '/api/v1/mcp-connections' && commands.mcpConnections) {
        if (method === 'GET') {
          json(response, 200, commands.mcpConnections.connections()); return
        }
        if (method === 'POST') {
          const input = await requestObject(request, ['name', 'transport', 'endpoint', 'command', 'args', 'cwd'])
          if (closing || context.signal.aborted) throw failure(503, 'service-unavailable')
          const created = commands.mcpConnections.createConnection(input)
          context.retainUntil(created)
          json(response, 201, await created); return
        }
      }
      const mcpConnection = /^\/api\/v1\/mcp-connections\/([^/]+)\/(refresh|disable)$/.exec(path)
      if (method === 'POST' && mcpConnection && commands.mcpConnections) {
        await requestObject(request, [])
        if (closing || context.signal.aborted) throw failure(503, 'service-unavailable')
        const id = decodeURIComponent(mcpConnection[1])
        const changed = mcpConnection[2] === 'refresh' ? commands.mcpConnections.refreshConnection(id) : commands.mcpConnections.disableConnection(id)
        context.retainUntil(changed)
        json(response, 200, await changed); return
      }
      if (method === 'GET' && path === '/api/v1/tool-environments') {
        json(response, 200, await commands.environmentManagement.targets()); return
      }
      const access = /^\/api\/v1\/agents\/([^/]+)\/environment-access(?:\/(grants|preferences|changes\/([^/]+)))?$/.exec(path)
      if (access) {
        const agentId = decodeURIComponent(access[1]), action = access[2]
        if (method === 'GET' && !action) {
          json(response, 200, await commands.environmentManagement.view(agentId)); return
        }
        if (method === 'GET' && access[3]) {
          json(response, 200, await commands.environmentManagement.observe(agentId, decodeURIComponent(access[3]))); return
        }
        if (method === 'POST' && action === 'grants') {
          const input = grantUpdate(await requestObject(request, ['expectedRevision', 'requestId', 'tools'], 1_048_576))
          if (closing || context.signal.aborted) throw failure(503, 'service-unavailable')
          json(response, 200, await commands.environmentManagement.setGrants(agentId, input)); return
        }
        if (method === 'POST' && action === 'preferences') {
          const input = preferenceUpdate(await requestObject(request, ['expectedVersion', 'environmentIds', 'toolIdsByEnvironment', 'toolIdsByTarget'], 1_048_576))
          if (closing || context.signal.aborted) throw failure(503, 'service-unavailable')
          json(response, 200, await commands.environmentManagement.setPreference(agentId, input)); return
        }
      }
      if (method === 'GET' && path === '/api/v1/tools') {
        json(response, 200, commands.listTools()); return
      }
      const agentToolsMatch = /^\/api\/v1\/agents\/([^/]+)\/tools$/.exec(path)
      if (agentToolsMatch && method === 'GET') {
        json(response, 200, await commands.getAgentTools(decodeURIComponent(agentToolsMatch[1]))); return
      }
      if (agentToolsMatch && method === 'POST') {
        const body = await requestObject(request, ['toolIds', 'expectedRevision'])
        if (!Array.isArray(body.toolIds) || body.toolIds.some(id => typeof id !== 'string' || !id.trim()) ||
          typeof body.expectedRevision !== 'number' || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0) throw failure(400, 'invalid-input')
        json(response, 200, await commands.setAgentTools(decodeURIComponent(agentToolsMatch[1]), {
          toolIds: body.toolIds as string[], expectedRevision: body.expectedRevision,
        })); return
      }
      const sessionDefaultsMatch = /^\/api\/v1\/agents\/([^/]+)\/session-defaults$/.exec(path)
      if (sessionDefaultsMatch && method === 'GET') {
        json(response, 200, await commands.getSessionDefaults(decodeURIComponent(sessionDefaultsMatch[1])))
        return
      }
      if (sessionDefaultsMatch && method === 'POST') {
        const body = await requestObject(request, ['modelId', 'expectedRevision'])
        if (body.modelId !== null && (typeof body.modelId !== 'string' || !body.modelId.trim()) ||
            typeof body.expectedRevision !== 'number' || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0) {
          throw failure(400, 'invalid-input')
        }
        json(response, 200, await commands.setSessionDefaults(decodeURIComponent(sessionDefaultsMatch[1]),
          body.modelId as string | null, body.expectedRevision))
        return
      }
      const promptFields = ['name', 'description', 'kind', 'role', 'content']
      if (path === '/api/v1/prompts' && method === 'GET') {
        json(response, 200, commands.listPrompts().map(promptView))
        return
      }
      if (path === '/api/v1/prompts' && method === 'POST') {
        const body = await requestObject(request, promptFields, 1_048_576)
        json(response, 200, promptView(await commands.createPrompt(body as unknown as PromptCreateInput)))
        return
      }
      const promptMatch = /^\/api\/v1\/prompts\/([^/]+)$/.exec(path)
      if (promptMatch && method === 'GET') {
        const document = commands.getPrompt(decodeURIComponent(promptMatch[1]))
        if (!document) throw failure(404, 'not-found')
        json(response, 200, promptView(document))
        return
      }
      if (promptMatch && method === 'POST') {
        const { expectedRevision, ...patch } = await requestObject(request, [...promptFields, 'expectedRevision'], 1_048_576)
        json(response, 200, promptView(await commands.editPrompt(decodeURIComponent(promptMatch[1]),
          promptRevision(expectedRevision), patch as PromptEditInput)))
        return
      }
      const versionsMatch = /^\/api\/v1\/prompts\/([^/]+)\/versions$/.exec(path)
      if (versionsMatch && method === 'GET') {
        json(response, 200, commands.getPromptVersions(decodeURIComponent(versionsMatch[1])).map(promptVersionView))
        return
      }
      const publishMatch = /^\/api\/v1\/prompts\/([^/]+)\/publish$/.exec(path)
      if (publishMatch && method === 'POST') {
        const body = await requestObject(request, ['expectedRevision'])
        json(response, 200, promptVersionView(await commands.publishPrompt(decodeURIComponent(publishMatch[1]),
          promptRevision(body.expectedRevision))))
        return
      }
      const agentPromptsMatch = /^\/api\/v1\/agents\/([^/]+)\/prompts$/.exec(path)
      if (agentPromptsMatch && method === 'GET') {
        json(response, 200, commands.getAgentPrompts(decodeURIComponent(agentPromptsMatch[1])))
        return
      }
      if (agentPromptsMatch && method === 'POST') {
        const body = await requestObject(request, ['versionId'])
        if (typeof body.versionId !== 'string' || !body.versionId.trim()) throw failure(400, 'invalid-input')
        const binding = await commands.bindPrompt(decodeURIComponent(agentPromptsMatch[1]), body.versionId)
        json(response, 200, { kind: binding.kind, versionId: binding.versionId })
        return
      }
      if (method === 'GET' && path === '/api/v1/projects') {
        json(response, 200, await commands.listProjects())
        return
      }
      if (method === 'GET' && path === '/api/v1/projects/picker') {
        json(response, 200, { supported: commands.localDirectorySelectionSupported?.() !== false && commands.directoryPickerSupported() })
        return
      }
      if (method === 'POST' && path === '/api/v1/projects/pick') {
        await requestObject(request, [])
        if (commands.localDirectorySelectionSupported?.() === false) throw failure(503, 'picker-unsupported')
        const controller = new AbortController()
        const disconnected = () => { if (!response.writableEnded) controller.abort() }
        response.once('close', disconnected)
        const unsubscribe = cancelledByHost(response, () => controller.abort())
        pickerRequests.add(controller)
        try { json(response, 200, await commands.pickProject(controller.signal)) }
        finally {
          unsubscribe(); pickerRequests.delete(controller)
          response.off('close', disconnected)
        }
        return
      }
      const projectSessionsMatch = /^\/api\/v1\/projects\/([^/]+)\/sessions$/.exec(path)
      if (method === 'GET' && projectSessionsMatch) {
        json(response, 200, (await commands.listSessions(decodeURIComponent(projectSessionsMatch[1]))).map(sessionView))
        return
      }
      if (await handleModelsApi(commands, request, response, url, cancellableRequest)) return
      if (method === 'GET' && path === '/api/v1/sessions/archived') {
        json(response, 200, (await commands.listArchivedSessions()).map(sessionView)); return
      }
      const sessionArchiveMatch = /^\/api\/v1\/sessions\/([^/]+)\/(archive|restore)$/.exec(path)
      if (method === 'POST' && sessionArchiveMatch) {
        const id = decodeURIComponent(sessionArchiveMatch[1])
        const session = await (sessionArchiveMatch[2] === 'archive' ? commands.archiveSession(id) : commands.restoreSession(id))
        json(response, 200, sessionView(session)); return
      }
      if (method === 'POST' && path === '/api/v1/sessions') {
        const body = await requestObject(request, ['projectId', 'agentId', 'modelId', 'workspaceIds', 'projectWorkspaceRevision'])
        if ((body.workspaceIds !== undefined || body.projectWorkspaceRevision !== undefined) && (!Array.isArray(body.workspaceIds) ||
          body.workspaceIds.some(id => typeof id !== 'string' || !id) || typeof body.projectWorkspaceRevision !== 'number' ||
          !Number.isSafeInteger(body.projectWorkspaceRevision) || body.projectWorkspaceRevision < 1)) throw failure(400, 'project-workspace-invalid')
        const workspaces = body.workspaceIds === undefined && body.projectWorkspaceRevision === undefined ? undefined : {
          workspaceIds: body.workspaceIds as string[], projectWorkspaceRevision: body.projectWorkspaceRevision as number,
        }
        json(response, 200, sessionView(await commands.createSession(body.projectId as string, body.agentId as string, body.modelId as string | undefined, workspaces)))
        return
      }
      const sessionModelMatch = /^\/api\/v1\/sessions\/([^/]+)\/model$/.exec(path)
      if (method === 'POST' && sessionModelMatch) {
        const body = await requestObject(request, ['modelId'])
        json(response, 200, sessionView(await commands.selectSessionModel(decodeURIComponent(sessionModelMatch[1]), body.modelId as string)))
        return
      }
      const nodesMatch = /^\/api\/v1\/sessions\/([^/]+)\/nodes$/.exec(path)
      if (method === 'GET' && nodesMatch) {
        const parent = url.searchParams.get('parentNodeId')
        if (!parent) throw failure(400, 'invalid-input')
        json(response, 200, await commands.listNodes(decodeURIComponent(nodesMatch[1]), parent === 'root' ? null : parent, {
          ...(url.searchParams.has('cursor') ? { cursor: url.searchParams.get('cursor')! } : {}),
          ...(url.searchParams.has('limit') ? { limit: integerQuery(url, 'limit', 50, 1, 100) } : {}),
        }))
        return
      }
      const compactionMatch = /^\/api\/v1\/sessions\/([^/]+)\/nodes\/([^/]+)\/compaction(\/cancel)?$/.exec(path)
      if (compactionMatch && (method === 'POST' || (method === 'GET' && !compactionMatch[3]))) {
        const sessionId = decodeURIComponent(compactionMatch[1]), nodeId = decodeURIComponent(compactionMatch[2])
        if (method === 'GET') { json(response, 200, compactionStatusView(await commands.getContextCompactionStatus(sessionId, nodeId))); return }
        await requestObject(request, [])
        if (closing || context.signal.aborted) throw failure(503, 'service-unavailable')
        // Starting is idempotent and returns at once; cancelling returns after the model call has actually exited.
        json(response, 200, compactionStatusView(compactionMatch[3] ? await commands.cancelContextCompaction(sessionId, nodeId)
          : await commands.startContextCompaction(sessionId, nodeId)))
        return
      }
      const compactionReadMatch = /^\/api\/v1\/sessions\/([^/]+)\/compactions\/([^/]+)$/.exec(path)
      if (method === 'GET' && compactionReadMatch) {
        const compaction = await commands.getContextCompaction(decodeURIComponent(compactionReadMatch[1]), decodeURIComponent(compactionReadMatch[2]))
        if (!compaction) throw failure(404, 'not-found')
        json(response, 200, compactionView(compaction, true))
        return
      }
      const nodeMatch = /^\/api\/v1\/sessions\/([^/]+)\/nodes\/([^/]+)(\/path)?$/.exec(path)
      if (method === 'GET' && nodeMatch) {
        const sessionId = decodeURIComponent(nodeMatch[1]), id = decodeURIComponent(nodeMatch[2])
        const value = nodeMatch[3] ? await commands.getNodePath(sessionId, id === 'root' ? null : id,
          url.searchParams.has('limit') ? integerQuery(url, 'limit', 50, 1, 100) : undefined)
          : await commands.getNode(sessionId, id)
        if (!value) throw failure(404, 'node-not-found')
        json(response, 200, value)
        return
      }
      const inboxMatch = /^\/api\/v1\/sessions\/([^/]+)\/inbox(?:\/(actions)|\/by-key\/([^/]+))?$/.exec(path)
      if (inboxMatch && commands.submitInbox && commands.getInbox && commands.findInboxMessage && commands.updateInbox) {
        const [, id, actions, key] = inboxMatch, sessionId = decodeURIComponent(id)
        if (method === 'GET' && !actions) {
          const result = key === undefined ? await commands.getInbox(sessionId)
            : await commands.findInboxMessage(sessionId, decodeURIComponent(key))
          if (!result) throw failure(404, 'inbox-not-found')
          json(response, 200, result)
          return
        }
        if (method === 'POST' && key === undefined) {
          if (actions) {
            const body = await requestObject(request, ['action', 'id', 'revision', 'input', 'runId'])
            json(response, 200, await commands.updateInbox(sessionId, body as unknown as InboxAction))
          } else {
            const body = await requestObject(request, ['delivery', 'runId', 'inboxId', 'input', 'images', 'files', 'idempotencyKey', 'modelId', 'questions'])
            if (body.questions === true && !commands.answerQuestion) throw failure(400, 'invalid-input')
            json(response, 200, await commands.submitInbox(sessionId, body as unknown as InboxInput))
          }
          return
        }
      }
      const keyMatch = /^\/api\/v1\/sessions\/([^/]+)\/runs\/by-key\/([^/]+)$/.exec(path)
      if (method === 'GET' && keyMatch) {
        const run = await commands.getRunByKey(decodeURIComponent(keyMatch[1]), decodeURIComponent(keyMatch[2]))
        if (!run) throw failure(404, 'not-found')
        json(response, 200, runView(run))
        return
      }
      const sessionRunsMatch = /^\/api\/v1\/sessions\/([^/]+)\/runs$/.exec(path)
      if (method === 'GET' && sessionRunsMatch) {
        const status = url.searchParams.get('status')
        if (status !== null && status !== 'active') throw failure(400, 'invalid-input')
        const parent = url.searchParams.get('parentNodeId')
        if (parent === '') throw failure(400, 'invalid-input')
        const sessionId = decodeURIComponent(sessionRunsMatch[1]), summary = url.searchParams.get('summary')
        if (summary !== null && summary !== '1') throw failure(400, 'invalid-input')
        const query = {
          ...(status ? { active: true } : {}),
          ...(parent !== null ? { parentNodeId: parent === 'root' ? null : parent } : {}),
        }
        json(response, 200, summary ? await commands.listRunSummaries(sessionId, { ...query,
          limit: integerQuery(url, 'limit', 100, 1, 100),
          ...(url.searchParams.has('cursor') ? { cursor: url.searchParams.get('cursor')! } : {}),
        }) : (await commands.listRuns(sessionId, query)).map(runView))
        return
      }
      const sessionMatch = /^\/api\/v1\/sessions\/([^/]+)$/.exec(path)
      if (method === 'GET' && sessionMatch) {
        const session = await commands.getSession(decodeURIComponent(sessionMatch[1]))
        if (!session) throw failure(404, 'not-found')
        json(response, 200, sessionView(session))
        return
      }
      const fileTreeMatch = /^\/api\/v1\/sessions\/([^/]+)\/project-files\/tree\/(open|page|close)$/.exec(path)
      if (fileTreeMatch) {
        if (method !== 'POST') throw failure(405, 'method-not-allowed')
        if (url.search) throw failure(400, 'invalid-input')
        const sessionId = decodeURIComponent(fileTreeMatch[1]), action = fileTreeMatch[2], owner = context.actorId
        if (action === 'open') {
          const body = await requestObject(request, ['path']), treePath = validateFileTreePath(body.path)
          const opened = await imageRequest(request, response, async signal => {
            const page = await joinImageCall(commands.openProjectFileTree(sessionId, treePath, owner, signal), signal, 'file')
            if (page.nextPage === null) return page
            const tree = { owner, sessionId,
              page: (number: number, readSignal: AbortSignal) => commands.readProjectFileTreePage(sessionId, owner, page.cursorId, number, readSignal),
              close: () => commands.closeProjectFileTree(sessionId, owner, page.cursorId),
              lease: undefined as ActivityLease | undefined, unsubscribe: undefined as (() => void) | undefined }
            trees.set(page.cursorId, tree)
            const unlisten = cancelledByHost(response, () => { void closeTree(owner, sessionId, page.cursorId).catch(() => {}) })
            const retired = commands.onProjectFileTreeRetired(id => {
              if (id === page.cursorId && trees.get(id) === tree) { trees.delete(id); tree.unsubscribe?.(); tree.lease?.release() }
            })
            tree.unsubscribe = () => { unlisten(); retired() }
            try {
              tree.lease = options.activity?.enter(productId, { blocking: false, cancel: () => { void closeTree(owner, sessionId, page.cursorId).catch(() => {}) } })
              if (closing || signal.aborted || context.signal.aborted) throw failure(503, 'file-cancelled')
              return page
            } catch (error) { await closeTree(owner, sessionId, page.cursorId); throw error }
          }, treeRequests, owner)
          json(response, 200, opened); return
        }
        const body = await requestObject(request, action === 'page' ? ['cursorId', 'page'] : ['cursorId'])
        if (!validId(body.cursorId)) throw failure(400, 'invalid-input')
        const cursorId = body.cursorId
        if (action === 'close') {
          await imageRequest(request, response, () => closeTree(owner, sessionId, cursorId), treeRequests, owner)
          json(response, 200, { ok: true }); return
        }
        if (!Number.isSafeInteger(body.page) || (body.page as number) < 0) throw failure(400, 'invalid-input')
        const number = body.page as number, tree = trees.get(cursorId)
        const result = await imageRequest(request, response, signal => joinImageCall(
          tree?.owner === owner && tree.sessionId === sessionId ? tree.page(number, signal)
            : commands.readProjectFileTreePage(sessionId, owner, cursorId, number, signal), signal, 'file'), treeRequests, owner)
        json(response, 200, result); return
      }
      const projectFilesMatch = /^\/api\/v1\/sessions\/([^/]+)\/project-files\/(search|preview|asset|prepare|renew|snapshots\/([^/]+))$/.exec(path)
      if (projectFilesMatch) {
        const sessionId = decodeURIComponent(projectFilesMatch[1]), action = projectFilesMatch[2]
        if (method === 'GET' && action === 'search') {
          json(response, 200, await imageRequest(request, response, signal => joinImageCall(commands.searchProjectFiles(sessionId, url.searchParams.get('q') ?? '', signal), signal, 'file'))); return
        }
        if (method === 'GET' && action === 'asset') {
          const entry = validateFilePath(url.searchParams.get('entry')), path = validateFilePath(url.searchParams.get('path'))
          const asset = await imageRequest(request, response, signal => joinImageCall(
            commands.readPreviewAsset(sessionId, entry, path, signal), signal, 'file'), imageRequests, context.actorId)
          // Only the client gateway may turn these authenticated bytes into an executable preview.
          response.setHeader('Content-Security-Policy', "sandbox; default-src 'none'")
          response.setHeader('Content-Type', asset.contentType)
          response.setHeader('Content-Length', asset.bytes.byteLength)
          response.end(asset.bytes); return
        }
        if (method === 'POST' && action === 'preview') {
          const body = await requestObject(request, ['path', 'range'])
          const [selection] = validateFileSelections([{ kind: 'project-file', ...body }])
          if (selection.kind !== 'project-file') throw failure(400, 'invalid-input')
          json(response, 200, await imageRequest(request, response, signal => joinImageCall(commands.previewProjectFile(sessionId, selection, signal), signal, 'file'))); return
        }
        if (method === 'POST' && action === 'prepare') {
          const body = await requestObject(request, ['preparationKey', 'selections'])
          if (!validId(body.preparationKey)) throw failure(400, 'invalid-input')
          const selections = validateFileSelections(body.selections), key = body.preparationKey
          json(response, 200, await imageRequest(request, response, signal => joinImageCall(commands.prepareProjectFiles(sessionId, key, selections, signal), signal, 'file'))); return
        }
        if (method === 'POST' && action === 'renew') {
          const body = await requestObject(request, ['snapshotIds']), ids = validateSnapshotIds(body.snapshotIds)
          json(response, 200, await imageRequest(request, response, () => commands.renewProjectFiles(sessionId, ids))); return
        }
        if (method === 'GET' && projectFilesMatch[3]) {
          json(response, 200, await imageRequest(request, response, signal => joinImageCall(commands.getFileSnapshot(sessionId, decodeURIComponent(projectFilesMatch[3]), signal), signal, 'file'))); return
        }
        throw failure(405, 'method-not-allowed')
      }
      const imagesMatch = /^\/api\/v1\/sessions\/([^/]+)\/images(?:\/(renew)|\/([^/]+)\/content)?$/.exec(path)
      if (imagesMatch) {
        const sessionId = decodeURIComponent(imagesMatch[1])
        if (method === 'POST' && imagesMatch[2] === 'renew') {
          const body = await requestObject(request, ['assetIds'])
          if (!Array.isArray(body.assetIds) || body.assetIds.length > imageLimits.maxImages || body.assetIds.some(id => typeof id !== 'string' || !id || id.length > 1024)) throw failure(400, 'invalid-input')
          const renewal = await imageRequest(request, response, () => commands.renewImages(sessionId, body.assetIds as string[]))
          json(response, 200, renewal); return
        }
        if (method === 'POST' && !imagesMatch[2] && !imagesMatch[3]) {
          const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
          if (contentType !== 'application/octet-stream' && !imageLimits.acceptedMediaTypes.includes(contentType as ImageRef['mediaType'])) throw failure(415, 'image-required')
          if (Number(request.headers['content-length']) > imageLimits.maxBytes) throw failure(413, 'asset-too-large')
          const image = await imageRequest(request, response, async signal => {
            async function* bytes() {
              let length = 0
              for await (const chunk of request) {
                if (signal.aborted) throw failure(503, 'asset-cancelled')
                const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
                length += data.byteLength
                if (length > imageLimits.maxBytes) throw failure(413, 'asset-too-large')
                yield data
              }
            }
            return joinImageCall(commands.importImage(sessionId, bytes(), signal), signal)
          })
          json(response, 201, image); return
        }
        if (method === 'GET' && imagesMatch[3]) {
          const asset = await imageRequest(request, response, signal => joinImageCall(commands.getImage(sessionId, decodeURIComponent(imagesMatch[3]), signal), signal))
          response.writeHead(200, { 'Content-Type': asset.image.mediaType, 'Content-Length': asset.bytes.byteLength, 'Cross-Origin-Resource-Policy': 'same-origin' })
          response.end(asset.bytes); return
        }
      }
      const createRunMatch = /^\/api\/v1\/sessions\/([^/]+)\/runs$/.exec(path)
      if (method === 'POST' && createRunMatch) {
        const body = await requestObject(request, ['parentNodeId', 'input', 'images', 'files', 'idempotencyKey', 'modelId', 'questions', 'onlyIfIdle'])
        if (body.onlyIfIdle !== undefined && typeof body.onlyIfIdle !== 'boolean') throw failure(400, 'invalid-input')
        if (body.images !== undefined && (!Array.isArray(body.images) || body.images.length > imageLimits.maxImages || body.images.some(image =>
          !image || typeof image !== 'object' || Array.isArray(image) || Object.keys(image).some(key => key !== 'assetId') || typeof image.assetId !== 'string' || !image.assetId || image.assetId.length > 1024))) throw failure(400, 'invalid-input')
        if (body.questions !== undefined && typeof body.questions !== 'boolean') throw failure(400, 'invalid-input')
        const run = await commands.startRun({
          ...(body.onlyIfIdle ? { onlyIfIdle: true } : {}),
          // Only a composition that can deliver answers offers ask_user.
          ...(body.questions === true && commands.answerQuestion ? { questions: true } : {}),
          sessionId: decodeURIComponent(createRunMatch[1]),
          parentNodeId: body.parentNodeId as string | null,
          input: body.input as string,
          ...(body.files === undefined ? {} : { files: body.files as { snapshotId: string }[] }),
          ...(body.images === undefined ? {} : { images: body.images as { assetId: string }[] }),
          idempotencyKey: body.idempotencyKey as string,
          ...(body.modelId === undefined ? {} : { modelId: body.modelId as string }),
        })
        if (run.status === 'running' || run.status === 'cancelling') {
          context.retainUntil(Promise.resolve().then(() => commands.waitRun(run.id)))
        }
        json(response, 200, runView(run))
        return
      }
      const runViewMatch = /^\/api\/v1\/runs\/([^/]+)\/view$/.exec(path)
      if (method === 'GET' && runViewMatch) {
        const id = decodeURIComponent(runViewMatch[1]), query = runHistoryQuery(url)
        const view = await cancellableRequest<object | undefined>(response, signal =>
          query ? commands.getRunHistory(id, query, signal) : commands.getRunView(id, signal))
        if (!view) throw failure(404, 'view-unavailable')
        json(response, 200, view)
        return
      }
      const runMatch = /^\/api\/v1\/runs\/([^/]+)$/.exec(path)
      if (method === 'GET' && runMatch) {
        const run = await commands.getRun(decodeURIComponent(runMatch[1]))
        if (!run) throw failure(404, 'not-found')
        json(response, 200, runView(run))
        return
      }
      const runEventsMatch = /^\/api\/v1\/runs\/([^/]+)\/events$/.exec(path)
      if (method === 'GET' && runEventsMatch) {
        const id = decodeURIComponent(runEventsMatch[1])
        const events = await commands.getRunEvents(id, integerQuery(url, 'afterSeq', 0, 0, Number.MAX_SAFE_INTEGER))
        if (!events) throw failure(404, 'not-found')
        const access = events.length ? await commands.getRunEnvironmentAccess?.(id) : undefined
        const hasComputer = access?.functions.some(route => route.grant.tool.environmentId === 'computer')
        const units = hasComputer ? (await commands.getRun(id))?.units : undefined
        json(response, 200, events.map(event => runEventView(event, access, units)))
        return
      }
      const waitMatch = /^\/api\/v1\/runs\/([^/]+)\/wait$/.exec(path)
      if (method === 'GET' && waitMatch) {
        const id = decodeURIComponent(waitMatch[1])
        const timeout = integerQuery(url, 'timeoutMs', 25000, 0, 25000)
        if (!await commands.getRun(id)) throw failure(404, 'not-found')
        if (closing || context.signal.aborted) throw failure(503, 'service-unavailable')
        if (response.destroyed) return
        const waiter = new AbortController()
        let finish!: () => void
        const interrupted = new Promise<undefined>(resolve => { finish = () => resolve(undefined) })
        const timer = setTimeout(finish, timeout)
        response.once('close', finish)
        const unsubscribe = cancelledByHost(response, finish)
        waitRequests.add(finish)
        try {
          const terminal = await Promise.race([commands.waitRun(id, waiter.signal), interrupted])
          if (closing || context.signal.aborted || response.destroyed) {
            if (!response.destroyed) json(response, 503, { error: { code: 'service-unavailable' } })
            return
          }
          const run = terminal ?? await commands.getRun(id)
          const ended = run && run.status !== 'running' && run.status !== 'cancelling'
          json(response, 200, { done: Boolean(ended), timedOut: !ended, run: run ? runView(run) : null })
        } finally {
          unsubscribe(); waiter.abort()
          clearTimeout(timer)
          response.off('close', finish)
          waitRequests.delete(finish)
        }
        return
      }
      const cancelMatch = /^\/api\/v1\/runs\/([^/]+)\/cancel$/.exec(path)
      if (method === 'POST' && cancelMatch) {
        const body = await requestObject(request, [])
        void body
        const run = await commands.cancelRun(decodeURIComponent(cancelMatch[1]))
        if (!run) throw failure(404, 'not-found')
        json(response, 200, runView(run))
        return
      }
      const answerMatch = /^\/api\/v1\/runs\/([^/]+)\/questions(?:\/([^/]+))?\/answer$/.exec(path)
      if (method === 'POST' && answerMatch && commands.answerQuestion) {
        const requestId = answerMatch[2]
        const body = await requestObject(request, requestId === undefined ? ['operationId', 'answer'] : ['answer'])
        if (typeof body.answer !== 'string') throw failure(400, 'invalid-input')
        const runId = decodeURIComponent(answerMatch[1])
        if (requestId !== undefined) {
          json(response, 200, await commands.answerQuestion(runId, decodeURIComponent(requestId), body.answer))
        } else {
          if (typeof body.operationId !== 'string' || !body.operationId.trim()) throw failure(400, 'invalid-input')
          json(response, 200, await commands.answerQuestion(runId, { operationId: body.operationId }, body.answer))
        }
        return
      }
      throw failure(404, 'not-found')
    })().catch(error => {
      const safe = knownFailure(error)
      const fileIndex = error && typeof error === 'object' && 'fileIndex' in error && Number.isSafeInteger(error.fileIndex) && Number(error.fileIndex) >= 0 && Number(error.fileIndex) < 8 ? Number(error.fileIndex) : undefined
      if (!response.headersSent) json(response, safe.status, { error: { code: safe.code, ...(fileIndex === undefined ? {} : { fileIndex }),
        ...(safe.category === undefined ? {} : { category: safe.category }) } })
      else response.destroy()
    })
    handlers.add(handler)
    void handler.finally(() => handlers.delete(handler)).catch(() => {})
    return handler
  }
  let shutdown: Promise<void> | undefined
  return {
    handle,
    capabilities: () => {
      const current = options.currentCommands?.() ?? commands
      return [...(typeof current.listProjectWorkspaces === 'function' ? ['projects.workspaces.v1'] : []), ...(current.environmentManagement ? ['agent-environment-access.v1'] : []), ...(current.mcpConnections ? ['mcp-environment.v1'] : []), ...(current.listComputerEnvironments ? ['computer-environments'] : []), ...(current.directoryBrowsingSupported?.() ? ['projects.browse'] : []),
        ...(current.directoryCreationSupported?.() ? ['projects.create-directory'] : []),
        ...(current.skills ? ['skills.v1'] : []),
        ...(current.submitInbox && current.getInbox && current.findInboxMessage && current.updateInbox ? ['inbox.v1'] : []),
        ...(typeof current.answerQuestion === 'function' ? ['user-questions.v1'] : []),
        ...(current.localDirectorySelectionSupported?.() === true ? ['projects.local-directories'] : [])]
    },
    notifyInboxChange(sessionId) {
      if (!closing) for (const stream of changeStreams) stream.publishInbox(sessionId)
    },
    notifyRunChange(change) {
      if (!closing) for (const stream of changeStreams) stream.publish(change)
    },
    notifyProtocolView(progress) {
      if (!closing) for (const stream of changeStreams) stream.publishProtocolView(progress)
    },
    notifyCompactionChange(change) {
      if (!closing) for (const stream of changeStreams) stream.publishCompaction(change)
    },
    close() {
      if (shutdown) return shutdown
      closing = true
      unsubscribe?.()
      for (const request of bodies) if (!request.complete) request.destroy()
      for (const controller of pickerRequests) controller.abort()
      for (const controller of cancellableRequests.keys()) controller.abort()
      for (const controller of imageRequests.keys()) controller.abort()
      for (const controller of unitRequests.keys()) controller.abort()
      for (const controller of directoryRequests.keys()) controller.abort()
      for (const controller of treeRequests.keys()) controller.abort()
      for (const finish of waitRequests) finish()
      const streams = [...changeStreams]
      for (const stream of streams) stream.close()
      shutdown = Promise.all([
        ...[...handlers].map(task => task.catch(() => {})),
        ...streams.map(stream => stream.done),
        ...[...cancellableRequests.values()].map(task => task.then(() => {}, () => {})),
        ...[...imageRequests.values()].map(task => task.then(() => {}, () => {})),
        ...[...unitRequests.values()].map(task => task.then(() => {}, () => {})),
        ...[...directoryRequests.values()].map(task => task.then(() => {}, () => {})),
        ...[...treeRequests.values()].map(task => task.then(() => {}, () => {})),
      ]).then(async () => {
        const cleanup = [...directoryBrowses].map(([browseId, browse]) => closeDirectoryBrowse(browse.owner, browseId))
        const treeCleanup = [...trees].map(([cursorId, tree]) => closeTree(tree.owner, tree.sessionId, cursorId))
        await Promise.all([...directoryCleanups, ...cleanup, ...treeCleanups, ...treeCleanup])
      })
      return shutdown
    },
  }
}
