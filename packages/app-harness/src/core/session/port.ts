import type { TargetedToolManagement } from '@anybox/execution-environments/management'
import type { EnvironmentTool } from '@anybox/execution-environments/contracts'
import type { EnvironmentSelection, SelectionInput, AdoptionInput, RunEnvironmentAccess } from '@anybox/execution-environments/bindings'
import type { FileSelection, FileContent, FileRef, FileSearch, FilePreview, FileRenewal, FileTreePage } from '../project-files/domain.js'
import type { Session, SessionDefaults, AgentToolsSelection, AgentToolsInput, ConversationNode, NodePage, NodeQuery, ContextCompaction } from './domain.js'
import type { PortableHistoryEvent } from './portable-history.js'
import type { Run, RunInput, RunOutcome, RunQuery, RunSummaryPage, RunSummaryQuery } from '../run/domain.js'
import type { InboxClaim, InboxStore, SteerInput } from '../run/inbox.js'
import type { ProtocolConclusion } from '../run/program.js'
import type { RunEvent, RunExecution } from '../run/execution.js'
import type { NativeModelSnapshot, JsonValue } from '@anybox/models'
import type { ApplicationHistory, ProtocolBindingSnapshot, NativeInitialization, NativeRunInput, NativeHistory, StoredProtocolRecord, ProtocolRecord, RunResumeRecord, RunResumePatch, RunResumeState } from '../run/program.js'
import type { ValidatedToolRequest, ToolObservation, RunFailureCategory } from '../run/domain.js'
import type { PromptSnapshot } from '../prompt/domain.js'
import type { OwnedCall } from '../contracts.js'
import type { IndexedRecord } from '../protocol-agents/content-index.js'
import type { ImageRef, ImageRenewal } from '../image/port.js'
import type { RunUnitBindings } from '../unit/domain.js'

export const sessionServiceKey = 'harness.sessions'
export const sessionRunServiceKey = 'harness.session-runs'

/** Immutable row positions used for reading a bounded window, never for continuing execution. */
export type RunDisplayQuery =
  | { readonly kind: 'latest' }
  | { readonly kind: 'history'; readonly before?: number; readonly inclusive?: boolean }
  | { readonly kind: 'record'; readonly seq: number }
export interface RunDisplayPage {
  readonly records: readonly (Pick<ProtocolRecord, 'id' | 'exchangeId' | 'kind' | 'payload'> & { readonly seq: number })[]
  readonly more: boolean
}

/** Public session facts. Run commands and in-flight resources belong to the execution components. */
export interface SessionPort {
  readonly targetedTools: TargetedToolManagement
  getRunEnvironmentAccess(runId: string): Promise<RunEnvironmentAccess | undefined>
  environmentTools(agentId?: string): Promise<readonly EnvironmentTool[]>
  getAgentEnvironmentSelection(agentId: string): Promise<EnvironmentSelection>
  setAgentEnvironmentSelection(agentId: string, input: SelectionInput): Promise<EnvironmentSelection>
  openProjectFileTree(sessionId: string, path: string, owner: string, signal?: AbortSignal): OwnedCall<FileTreePage>
  readProjectFileTreePage(sessionId: string, owner: string, cursorId: string, page: number, signal?: AbortSignal): OwnedCall<FileTreePage>
  closeProjectFileTree(sessionId: string, owner: string, cursorId: string): Promise<void>
  onProjectFileTreeRetired(listener: (cursorId: string) => void): () => void
  searchProjectFiles(sessionId: string, query: string, signal?: AbortSignal): OwnedCall<FileSearch>
  previewProjectFile(sessionId: string, selection: Extract<FileSelection, { kind: 'project-file' }>, signal?: AbortSignal): OwnedCall<FilePreview>
  readPreviewAsset(sessionId: string, entryPath: string, assetPath: string, signal?: AbortSignal): OwnedCall<import('../project-files/preview-asset.js').PreviewAsset>
  prepareProjectFiles(sessionId: string, key: string, selections: readonly FileSelection[], signal?: AbortSignal): OwnedCall<readonly FileRef[]>
  getFileSnapshot(sessionId: string, snapshotId: string, signal?: AbortSignal): OwnedCall<FileContent>
  renewProjectFiles(sessionId: string, ids: readonly string[]): Promise<FileRenewal>
  importImage(sessionId: string, bytes: AsyncIterable<Uint8Array>, signal?: AbortSignal): OwnedCall<ImageRef>
  getImage(sessionId: string, assetId: string, signal?: AbortSignal): OwnedCall<{ readonly image: ImageRef; readonly bytes: Uint8Array }>
  renewImages(sessionId: string, assetIds: readonly string[]): Promise<ImageRenewal>
  getSessionDefaults(agentId: string): Promise<SessionDefaults>
  setSessionDefaults(agentId: string, modelId: string | null, expectedRevision: number): Promise<SessionDefaults>
  getAgentTools(agentId: string): Promise<AgentToolsSelection>
  setAgentTools(agentId: string, input: AgentToolsInput): Promise<AgentToolsSelection>
  createSession(projectId: string, agentId: string, modelId?: string, workspaces?: import('./domain.js').SessionWorkspaceSelection): Promise<Session>
  selectSessionModel(sessionId: string, modelId: string): Promise<Session>
  archiveSession(id: string): Promise<Session>
  restoreSession(id: string): Promise<Session>
  listArchivedSessions(): Promise<readonly Session[]>
  getSession(id: string): Promise<Session | undefined>
  listSessions(projectId: string): Promise<readonly Session[]>
  getNode(sessionId: string, id: string): Promise<ConversationNode | undefined>
  getNodePath(sessionId: string, id: string | null, limit?: number): Promise<readonly ConversationNode[]>
  listNodes(sessionId: string, parentId: string | null, query?: NodeQuery): Promise<NodePage>
  getRun(id: string): Promise<Run | undefined>
  getRunByKey(sessionId: string, key: string): Promise<Run | undefined>
  listRuns(sessionId: string, query?: RunQuery): Promise<readonly Run[]>
  listRunSummaries(sessionId: string, query?: RunSummaryQuery): Promise<RunSummaryPage>
  getRunEvents(id: string, afterSeq?: number): Promise<readonly RunEvent[] | undefined>
  getRunRecords(id: string): Promise<readonly StoredProtocolRecord[]>
  getRunDisplayRecords(id: string, query: RunDisplayQuery, signal?: AbortSignal): Promise<RunDisplayPage>
  /** Derived display structure for exactly this Run revision, never a partial prefix. */
  getRunContentIndex(id: string, revision: number, signal?: AbortSignal): Promise<readonly IndexedRecord[] | undefined>
  /** The completed summary covering a node, if one exists. */
  findContextCompaction(sessionId: string, nodeId: string): Promise<ContextCompaction | undefined>
  getContextCompaction(sessionId: string, id: string): Promise<ContextCompaction | undefined>
}

/** One read of an accepted Run's durable inputs; no live model plan or provider context. */
export interface RunContext {
  readonly run: Run
  readonly projectId: string
}

/** Enumeration grants no authority. Only a successful claim returns the execution history. */
export interface RunResumeCandidate {
  readonly id: string
  readonly runOwnerEpoch: number
}

/** Trusted execution-facing operations on the same Session owner, not an access boundary. */
export interface SessionRunPort {
  readonly inbox: InboxStore
  readSteers(runId: string, ownerEpoch: number, conclusion?: ProtocolConclusion): Promise<readonly SteerInput[]>
  readFileSnapshots(sessionId: string, ids: readonly string[], signal?: AbortSignal): OwnedCall<readonly FileContent[]>
  describeImages(sessionId: string, assetIds: readonly string[]): Promise<readonly ImageRef[]>
  findAcceptedRun(input: RunInput): Promise<Run | undefined>
  registerRun(id: string, input: RunInput, now: string,
    prompts: readonly PromptSnapshot[], model: NativeModelSnapshot, native: NativeRunRegistration): Promise<{ readonly run: Run; readonly created: boolean }>
  loadRunContext(id: string): Promise<RunContext | undefined>
  getRunEnvironmentAccess(runId: string): Promise<RunEnvironmentAccess | undefined>
  checkLegacyAccess(sessionId: string, access: RunEnvironmentAccess, units: RunUnitBindings | undefined, initialization: NativeInitialization): Promise<boolean>
  loadSessionAccess(id: string): Promise<RunEnvironmentAccess | undefined>
  loadNativeInitialization(sessionId: string): Promise<NativeInitialization | undefined>
  loadNativeHistory(sessionId: string, parentNodeId: string | null): Promise<NativeHistory | undefined>
  /** With `compactionId`, the history is that summary alone; it must cover exactly `parentNodeId`. */
  loadApplicationHistory(sessionId: string, parentNodeId: string, compactionId?: string): Promise<ApplicationHistory>
  loadCompactionSource(sessionId: string, nodeId: string): Promise<CompactionSource>
  findContextCompaction(sessionId: string, nodeId: string): Promise<ContextCompaction | undefined>
  /** Keeps the first committed summary of a node and reports whether this call created it. */
  saveContextCompaction(input: ContextCompaction): Promise<{ readonly compaction: ContextCompaction; readonly created: boolean }>
  getCompletedContextRef(sessionId: string, nodeId: string, runId?: string): Promise<string | undefined>
  loadRunResume(id: string): Promise<RunResumeRecord | undefined>
  loadRunResumeState(id: string): Promise<RunResumeState | undefined>
  listRunResumes(): Promise<readonly RunResumeCandidate[]>
  claimRunResume(id: string, expectedEpoch: number, at: string): Promise<RunResumeRecord>
  saveRunResume(id: string, ownerEpoch: number, patch: RunResumePatch, at: string): Promise<void>
  getRunOperation(runId: string, id: string): Promise<SavedRunOperation | undefined>
  /** Resolve a legacy model call ID only when exactly one operation used it and that operation is still open. */
  resolvePendingTool(runId: string, requestId: string): Promise<{ readonly operationId: string } | 'ambiguous' | undefined>
  startOperation(runId: string, operation: RunOperationStart, at: string, ownerEpoch?: number): Promise<boolean | 'skipped'>
  observeOperation(runId: string, operationId: string, observation: RunOperationObservation, at: string, ownerEpoch?: number): Promise<void>
  getRun(id: string): Promise<Run | undefined>
  getRunExecution(id: string): Promise<RunExecution | undefined>
  requestCancellation(id: string, now: string): Promise<Run | undefined>
  /** Runtime must observe every owned call's actual exit before requesting a successful settlement. */
  settleRun(id: string, outcome: RunOutcome, now: string, ownerEpoch?: number): Promise<Run>
}

/** What a summary of one node is generated from: the latest earlier summary and the application events after it. */
export interface CompactionSource {
  readonly contextRef: string
  readonly priorSummary?: string
  readonly events: readonly PortableHistoryEvent[]
  readonly modelSnapshots: readonly NativeModelSnapshot[]
}

export interface SavedRunOperation {
  readonly start: RunOperationStart
  readonly observation?: RunOperationObservation
}

export interface NativeRunRegistration {
  readonly inbox?: InboxClaim
  readonly access?: RunEnvironmentAccess
  readonly selectionVersion?: number
  readonly grantRevision?: number
  readonly binding: ProtocolBindingSnapshot
  readonly initialization: NativeInitialization
  readonly input: NativeRunInput
  readonly parentContextRef: string | null
  readonly applicationPrefix?: true
  /** Requires `applicationPrefix`; verified against the parent node inside the acceptance transaction. */
  readonly compactionId?: string
  readonly estimatedInputTokens?: number
  /** Unit attachments the Run runs against; re-verified inside the acceptance transaction when present. */
  readonly units?: RunUnitBindings
}
export interface RunOperationStart {
  readonly steerIds?: readonly string[]
  readonly id: string
  readonly kind: 'model' | 'operation' | 'tool'
  readonly cleanup?: true
  readonly intent: JsonValue
  readonly records?: readonly ProtocolRecord[]
  readonly tool?: ValidatedToolRequest
  /** The run_tool_script call whose program made this tool call. It must be started and not yet observed. */
  readonly parent?: { readonly operationId: string; readonly requestId: string }
}
export interface RunOperationObservation {
  readonly kind: 'value' | 'error' | 'cleanup-failed'
  readonly result?: JsonValue
  readonly records?: readonly ProtocolRecord[]
  readonly checkpoint?: JsonValue
  readonly protocolCursor?: JsonValue
  readonly tool?: ToolObservation
  readonly errorCategory?: RunFailureCategory
}
