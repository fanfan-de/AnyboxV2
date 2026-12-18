import type { PortableHistoryEvent } from './portable-history.js'
import { treeError } from './domain.js'

/** Limits of one stored summary. The text is plain UTF-8 written by a model, never executable history. */
export const maxSummaryBytes = 32 * 1024
/** Version of the summary instruction and of the message a compacted Run starts from. */
export const currentSummaryVersion = 1

/** The wording is part of every context recorded after a boundary: add a version, never edit one. */
const framings: Readonly<Record<number, (summary: string) => string>> = Object.freeze({
  1: summary => [
    'The conversation before this point was compacted to fit the model context window.',
    'The summary below replaces the earlier turns. The system instructions and tool declarations of this conversation still apply unchanged.',
    'Earlier images are no longer attached, and file contents quoted earlier may be stale; read files again when their exact content matters.',
    '',
    '<conversation-summary>',
    summary,
    '</conversation-summary>',
  ].join('\n'),
})

export function knownSummaryVersion(version: number): boolean { return Object.hasOwn(framings, version) }

export function validSummary(summary: unknown): summary is string {
  return typeof summary === 'string' && summary.trim().length > 0 && Buffer.byteLength(summary, 'utf8') <= maxSummaryBytes
}

/** The single user-role message that stands in for everything a compaction covers. */
export function summaryEvent(summary: string, version: number): PortableHistoryEvent {
  const framing = framings[version]
  if (!framing || !validSummary(summary)) throw treeError('invalid-history')
  return Object.freeze({ role: 'user', parts: Object.freeze([Object.freeze({ type: 'text', text: framing(summary) })]) })
}

/** One successful Run on a root-to-leaf path, reduced to what decides its context boundary. */
export interface HistoryStep {
  /** The Run began from an application-encoded prefix instead of its parent's native records. */
  readonly applicationPrefix: boolean
  /** The prefix of that Run was this compaction's summary. */
  readonly compactionId?: string
  /** The parent context the Run was accepted on, and therefore what its compaction covers. */
  readonly parentContextRef: string | null
}

/** A compaction summary followed by the application events of `steps`; without a compaction, only the events. */
export interface HistorySpan<S> {
  readonly compaction?: { readonly id: string; readonly coveredContextRef: string }
  readonly steps: readonly S[]
}

function boundary(step: HistoryStep): { readonly id: string; readonly coveredContextRef: string } {
  if (!step.compactionId || !step.applicationPrefix || step.parentContextRef === null) throw treeError('invalid-history')
  return { id: step.compactionId, coveredContextRef: step.parentContextRef }
}

/**
 * The application timeline of a completed path, as a later Run on another model or protocol loads it.
 * The latest compaction boundary replaces everything before it; the boundary Run and its successors follow.
 */
export function applicationSpan<S extends HistoryStep>(steps: readonly S[]): HistorySpan<S> {
  for (let index = steps.length - 1; index >= 0; index--) {
    if (steps[index]!.compactionId !== undefined) return { compaction: boundary(steps[index]!), steps: steps.slice(index) }
  }
  return { steps }
}

/**
 * The prefix and native suffix a Run restores from when it continues its parent's protocol.
 * The latest translated Run fixes the prefix: a compaction summary, or the application timeline before it.
 */
export function nativeSpan<S extends HistoryStep>(steps: readonly S[]): { readonly prefix?: HistorySpan<S>; readonly steps: readonly S[] } {
  let index = steps.length - 1
  while (index >= 0 && !steps[index]!.applicationPrefix) index--
  if (index <= 0) return { steps }
  const step = steps[index]!
  return { prefix: step.compactionId === undefined ? applicationSpan(steps.slice(0, index)) : { compaction: boundary(step), steps: [] },
    steps: steps.slice(index) }
}
