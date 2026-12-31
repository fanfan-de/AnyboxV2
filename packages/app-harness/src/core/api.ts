import type { EnvironmentTool } from '@anybox/execution-environments/contracts'
/** Public, serializable transport projections. No execution handles or private recovery records. */
import type { FileRef } from './project-files/domain.js'
import type { Model, Provider, NativeModelSnapshot, ProviderTemplate } from '@anybox/models'
import type { LegacyExecutionSnapshot } from './run/legacy-snapshot.js'
import type { ApplyPatchResult } from '@anybox/computer-tools/apply-patch-types'
import type { ImageRef } from './image/port.js'
import type { ToolSelectionSnapshot } from './tool/catalog.js'
import type { ToolEnvironmentSnapshot } from './tool-environments/domain.js'
import type { UnitAttachment } from './unit/domain.js'
export type { ImageRef } from './image/port.js'
export type { RunSummary, RunSummaryPage } from './run/domain.js'
/** Attachment facts carry no code or credential material, so the ledger record is its own public view. */
export type UnitAttachmentView = UnitAttachment

export interface AgentView { readonly id: string; readonly harnessName?: string }
export interface SessionView {
  readonly workspaceBindings?: readonly import('./session/domain.js').SessionWorkspaceBinding[]
  readonly id: string
  readonly title: string | null
  readonly projectId: string
  readonly agentId: string
  readonly modelId: string | null
  readonly toolSelection: ToolSelectionSnapshot
  readonly toolEnvironments?: ToolEnvironmentSnapshot
  readonly protocolId: string | null
  readonly historyMode: 'dialogue-v1' | 'native-local-v1'
  readonly archivedAt: string | null
  readonly createdAt: string
}
export type RunStatus = 'running' | 'cancelling' | 'completed' | 'cancelled' | 'failed' | 'interrupted'
export interface ProjectView {
  readonly workspaceCount?: number
  readonly instanceId?: string
  readonly harnessName?: string
  readonly id: string
  readonly path: string
  readonly name: string
  readonly available: boolean
  /** Present on current project responses; older servers and unavailable workspace placeholders may omit it. */
  readonly computerAttachmentId?: string
}
/** A stored summary. `summary` is present only when read through the compaction's own route. */
export interface ContextCompactionView {
  readonly id: string
  readonly sessionId: string
  readonly coveredNodeId: string
  readonly instructionVersion: number
  readonly modelId: string
  readonly modelRevision: number
  readonly protocolId: string
  readonly tokensBefore: number
  readonly tokensAfter: number
  readonly createdAt: string
  readonly summary?: string
}
/** Only `completed` is durable; `running` and `failed` describe the serving process. */
export type ContextCompactionStatusView =
  | { readonly state: 'none' }
  | { readonly state: 'running'; readonly startedAt: string }
  | { readonly state: 'completed'; readonly compaction: ContextCompactionView }
  | { readonly state: 'failed'; readonly code: 'context-compaction-failed'; readonly category: string; readonly failedAt: string }

export interface RunView {
  readonly modelId: string | null
  readonly requestedModelId: string | null
  readonly updatedAt?: string
  readonly legacyModelSnapshot?: Readonly<{ profileId: string; configVersion: string }>
  readonly modelSnapshot: LegacyExecutionSnapshot | NativeModelSnapshot | null
  readonly protocolBinding?: { readonly protocolId: string; readonly viewSchemaVersion: number }
  readonly estimatedInputTokens?: number
  /** The Run started from this compaction's summary. The summary text is read through its own route. */
  readonly compactionId?: string
  readonly id: string
  readonly sessionId: string
  readonly input: string
  readonly images?: readonly ImageRef[]
  readonly files?: readonly FileRef[]
  readonly status: RunStatus
  readonly resultNodeId?: string
  readonly history: { readonly kind: 'tree'; readonly parentNodeId: string | null } | { readonly kind: 'legacy-unknown' }
  readonly revision: number
  readonly createdAt: string
  readonly output?: string
  readonly error?: string
  readonly errorCategory?: string
}
export interface ToolWorkspaceView { readonly name: string; readonly path: string; readonly originalName: string }
export type ToolCallView = { readonly environmentTool?: EnvironmentTool; readonly workspace?: ToolWorkspaceView } & (
  | { readonly id: string; readonly name: 'bash'; readonly command: string }
  | { readonly id: string; readonly name: 'apply_patch'; readonly patch: string; readonly patchTruncated: boolean }
  | { readonly id: string; readonly name: string; readonly arguments: Readonly<Record<string, import('@anybox/models').JsonValue>>; readonly patchTruncated?: boolean }
)
export type { LibraryToolName } from './tool/catalog.js'
export interface ProcessExitView {
  readonly targetId?: string
  readonly sessionId: number
  readonly exitCode: number | null
  readonly signal: string | null
  readonly output: string
  readonly truncated: boolean
  readonly terminated: boolean
  readonly timedOut: boolean
  readonly error?: string
}
export type RunEventView = { readonly seq: number; readonly at: string } & (
  | { readonly kind: 'operation-started'; readonly operationId: string; readonly operationKind: 'model' | 'operation'; readonly hostedSearch?: EnvironmentTool }
  | { readonly kind: 'operation-observed'; readonly operationId: string; readonly processes?: readonly ProcessExitView[] }
  | { readonly kind: 'operation-failed'; readonly operationId: string; readonly category: string; readonly processes?: readonly ProcessExitView[] }
  | { readonly kind: 'model-started' | 'terminal' | 'interrupted' }
  | { readonly kind: 'model-tool-calls'; readonly calls: readonly ToolCallView[] }
  /** `parentRequestId` names the run_tool_script call whose program made this call. */
  | ({ readonly kind: 'tool-started'; readonly operationId?: string; readonly requestId: string; readonly parentRequestId?: string } & ToolCallView)
  | ({ readonly kind: 'tool-skipped'; readonly operationId: string; readonly requestId: string } & ToolCallView)
  | { readonly kind: 'tool-observed'; readonly operationId?: string; readonly name: 'bash'; readonly requestId: string;
      readonly exitCode: number | null; readonly signal: string | null; readonly stdout: string;
      readonly stderr: string; readonly truncated: boolean }
  | { readonly kind: 'tool-observed'; readonly operationId?: string; readonly name: 'apply_patch'; readonly requestId: string;
      readonly result: ApplyPatchResult }
  | { readonly kind: 'tool-observed'; readonly operationId?: string; readonly name: string; readonly requestId: string;
      readonly result: import('@anybox/models').JsonValue; readonly images?: readonly ImageRef[] }
  | { readonly kind: 'tool-failed'; readonly operationId?: string; readonly name: 'bash' | 'apply_patch'; readonly requestId: string;
      readonly category: string; readonly result?: ApplyPatchResult }
  | { readonly kind: 'tool-failed'; readonly operationId?: string; readonly name: string; readonly requestId: string;
      readonly category: string; readonly result?: import('@anybox/models').JsonValue; readonly images?: readonly ImageRef[] }
)
/** Connection recipes are resolved by the trusted host against installed protocols. */
export interface DirectoryProvider extends Provider { readonly connections: readonly ProviderTemplate[] }
export interface DirectoryModel extends Model { readonly connections: readonly ProviderTemplate[] }

export interface NodeView {
  readonly id: string
  readonly sessionId: string
  readonly parentId: string | null
  readonly input: string
  readonly images?: readonly ImageRef[]
  readonly files?: readonly FileRef[]
  readonly output: string
  readonly sourceRunId: string | null
}
export interface NodePage { readonly nodes: readonly NodeView[]; readonly nextCursor?: string }
