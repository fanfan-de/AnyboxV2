import type {} from '@nya/core'
import type { ProviderFailureCode } from '@anybox/models'
import type { ContextCompaction } from '../session/domain.js'

export const contextCompactionServiceKey = 'harness.context-compaction'

/** Fixed, secret-free reasons a summary was not stored. Provider messages never leave Models. */
export type CompactionFailureCategory =
  | 'cancelled' | 'closing' | 'session-archived' | 'legacy-session-readonly' | 'node-not-found' | 'invalid-history' | 'history-incompatible'
  | 'model-unavailable' | 'dependency-unavailable' | 'unsupported-request' | 'timeout' | 'provider-failure' | 'invalid-response'
  | 'credential-missing' | 'credential-unavailable' | 'incomplete-response' | 'refused-response' | 'context-window-exceeded'
  | 'cleanup-failure' | 'state-write-failure' | ProviderFailureCode

export interface CompactionFailure extends Error {
  readonly code: 'context-compaction-failed'
  readonly category: CompactionFailureCategory
}

export function compactionFailure(category: CompactionFailureCategory): CompactionFailure {
  return Object.assign(new Error(`context compaction failed: ${category}`), { name: 'CompactionFailure', code: 'context-compaction-failed' as const, category })
}

export function isCompactionFailure(error: unknown): error is CompactionFailure {
  return error instanceof Error && error.name === 'CompactionFailure' && 'category' in error
}

/** Only `completed` is durable. `running` and `failed` describe this process and are lost with it. */
export type CompactionStatus =
  | { readonly state: 'none' }
  | { readonly state: 'running'; readonly startedAt: string }
  | { readonly state: 'completed'; readonly compaction: ContextCompaction }
  | { readonly state: 'failed'; readonly category: CompactionFailureCategory; readonly failedAt: string }

export interface CompactionRequest {
  /** The summary model. Defaults to the model the Session currently resolves to. */
  readonly modelId?: string
  /** The caller's estimate of the context being replaced; the transcript estimate is used otherwise. */
  readonly tokensBefore?: number
}

export interface ContextCompactionPort {
  /** Idempotently starts or joins the node's summary and returns without waiting for it. */
  start(sessionId: string, nodeId: string, request?: CompactionRequest): Promise<CompactionStatus>
  /**
   * Starts or joins the node's summary and waits for it. Aborting `signal` ends only this wait;
   * a generation other callers share keeps running.
   */
  compact(sessionId: string, nodeId: string, request?: CompactionRequest & { readonly signal?: AbortSignal }): Promise<ContextCompaction>
  status(sessionId: string, nodeId: string): Promise<CompactionStatus>
  /** Cancels an in-flight generation and returns after its model call has actually exited. Completed summaries stay. */
  cancel(sessionId: string, nodeId: string): Promise<CompactionStatus>
}

/** A hint that a node's compaction status changed; the status itself is read through the port. */
export interface CompactionChange {
  readonly sessionId: string
  readonly nodeId: string
  readonly state: CompactionStatus['state']
}
export const compactionChangedEvent = 'harness.context-compaction.changed'
declare module '@nya/core' {
  interface Events {
    'harness.context-compaction.changed': (change: CompactionChange) => void
  }
}
