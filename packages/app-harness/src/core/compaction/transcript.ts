import type { PortableHistoryEvent } from '../session/portable-history.js'
import { currentSummaryVersion, maxSummaryBytes } from '../session/history-boundary.js'

/** A tool result above the limit keeps this much of its beginning and of its end. */
export const toolResultLimitBytes = 8 * 1024
export const toolResultKeepBytes = 4 * 1024
/** A transcript estimated above this share of the summary model's window is folded part by part. */
export const transcriptBudgetRatio = 0.6
/** Bounds the model calls of one compaction; a longer transcript does not fit this summary model. */
export const maxTranscriptParts = 32

export const summaryInstructionVersion = currentSummaryVersion

/** Fixed and versioned with the stored summary. It is not a managed Prompt and never reaches Session history. */
export const summaryInstruction = [
  'You are compacting a conversation between a user and an AI assistant. The assistant will continue the work with only your summary in place of the earlier turns.',
  'Write the summary the assistant will read instead of the transcript. The assistant keeps its original system instructions and tool declarations, so do not restate them.',
  '',
  'Preserve:',
  "1. The user's requests, requirements and constraints, in wording close to the original.",
  '2. Decisions that were made and the reasons for them.',
  '3. Current progress: what has been done and the present state of the work.',
  '4. Unfinished items and the next steps that are pending.',
  '5. Problems that were encountered and how each was resolved or left open.',
  '6. Details that are hard to reconstruct: file paths, commands and their results, identifiers, names, numbers and exact wording that matters.',
  '',
  'Rules:',
  '- Write in the language the user writes in.',
  '- Output only the summary text, without a preamble, closing remarks or questions.',
  '- State only what the transcript contains. Do not invent, speculate or continue the conversation.',
  '- Do not call tools and do not search. Everything you need is in the transcript.',
  '- Images appear as placeholders. Say that an image existed when it matters; never guess its content.',
  '- When an earlier summary is included, merge it: keep what is still relevant and update what the later turns changed.',
  '- Keep the summary under 8,000 characters.',
].join('\n')

/** The same rule the Run estimate uses for content a provider has not measured. */
export function estimateTextTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3)
}

/** Keeps the head and tail of an over-long text on character boundaries and states what was removed. */
export function truncateMiddle(text: string, limitBytes = toolResultLimitBytes, keepBytes = toolResultKeepBytes): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= limitBytes) return text
  const continuation = (index: number) => (bytes[index]! & 0xc0) === 0x80
  let head = keepBytes, tail = bytes.length - keepBytes
  while (head > 0 && continuation(head)) head--
  while (tail < bytes.length && continuation(tail)) tail++
  return `${bytes.subarray(0, head).toString('utf8')}\n[... ${tail - head} bytes omitted ...]\n${bytes.subarray(tail).toString('utf8')}`
}

function renderEvent(event: PortableHistoryEvent): string {
  if (event.role === 'tool') {
    return `[Tool result ${event.name} id=${event.id}${event.isError ? ' error' : ''}]\n${truncateMiddle(event.output)}`
  }
  if (event.role === 'user') {
    return ['[User]', ...event.parts.map(part => part.type === 'text' ? part.text
      : `[Image attachment: ${part.resource.mimeType}, ${part.resource.byteLength} bytes; not included in this transcript]`)].join('\n')
  }
  return ['[Assistant]', ...event.parts.map(part => {
    if (part.type === 'text') return part.text
    if (part.type === 'tool-call') return `[Tool call ${part.name} id=${part.id}]\n${JSON.stringify(part.arguments)}`
    return `[Hosted tool ${part.name} ${part.phase} id=${part.id}]\n${truncateMiddle(JSON.stringify(part.data))}`
  })].join('\n')
}

/**
 * Rendered blocks grouped by turn. A turn starts at a user message, so a tool call and its results
 * are never separated by a turn boundary.
 */
export function renderTurns(events: readonly PortableHistoryEvent[]): readonly (readonly string[])[] {
  const turns: string[][] = []
  for (const event of events) {
    if (event.role === 'user' || !turns.length) turns.push([])
    turns.at(-1)!.push(renderEvent(event))
  }
  return turns
}

function splitText(text: string, capacityTokens: number): readonly string[] {
  if (estimateTextTokens(text) <= capacityTokens) return [text]
  // At least one whole UTF-8 character per piece, so every iteration advances.
  const bytes = Buffer.from(text, 'utf8'), size = Math.max(8, capacityTokens * 3 - 64), pieces: string[] = []
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(bytes.length, start + size)
    while (end < bytes.length && end > start && (bytes[end]! & 0xc0) === 0x80) end--
    pieces.push(`${start ? '[... continued ...]\n' : ''}${bytes.subarray(start, end).toString('utf8')}${end < bytes.length ? '\n[... continues ...]' : ''}`)
    start = end
  }
  return pieces
}

/**
 * Packs whole turns into parts of at most `capacityTokens`. Only a turn that cannot fit by itself is
 * divided, first between its events and then inside one event.
 */
export function packTurns(turns: readonly (readonly string[])[], capacityTokens: number): readonly (readonly string[])[] {
  const capacity = Math.max(1, Math.floor(capacityTokens)), parts: string[][] = []
  let current: string[] = [], used = 0
  const flush = () => { if (current.length) { parts.push(current); current = []; used = 0 } }
  const size = (block: string) => estimateTextTokens(block) + 1
  for (const turn of turns) {
    const tokens = turn.reduce((sum, block) => sum + size(block), 0)
    if (used + tokens > capacity) flush()
    if (tokens <= capacity) { current.push(...turn); used += tokens; continue }
    for (const block of turn) for (const piece of splitText(block, capacity - 1)) {
      if (used + size(piece) > capacity) flush()
      current.push(piece); used += size(piece)
    }
  }
  flush()
  return parts
}

export interface TranscriptPlan {
  /** One model call per part, each folding the previous result into the next. */
  readonly parts: readonly (readonly string[])[]
  /** Estimated tokens of the whole rendered transcript, including an earlier summary. */
  readonly tokens: number
}

/** Decides how the transcript reaches the summary model. An unknown limit sends it in one call. */
export function planTranscript(events: readonly PortableHistoryEvent[], priorSummary: string | undefined, contextLimit: number | undefined): TranscriptPlan {
  const turns = renderTurns(events)
  const tokens = turns.reduce((sum, turn) => sum + turn.reduce((inner, block) => inner + estimateTextTokens(block) + 1, 0), 0) +
    (priorSummary === undefined ? 0 : estimateTextTokens(priorSummary))
  const overhead = estimateTextTokens(summaryInstruction) + 64
  const budget = contextLimit === undefined ? undefined : Math.floor(contextLimit * transcriptBudgetRatio)
  if (budget === undefined || tokens + overhead <= budget) return { parts: turns.length ? [turns.flat()] : [], tokens }
  // Every later part carries the summary of the parts before it.
  const reserve = Math.min(estimateTextTokens('x'.repeat(maxSummaryBytes)), Math.floor(budget / 4))
  return { parts: packTurns(turns, budget - overhead - reserve), tokens }
}

/** The input of one summary call: what is already summarized, then one part of the transcript. */
export function summaryInput(blocks: readonly string[], summary: string | undefined, part: number, total: number): string {
  return [
    ...(summary === undefined ? [] : ['<earlier-summary>', summary, '</earlier-summary>', '']),
    total > 1 ? `<transcript part="${part}" of="${total}">` : '<transcript>',
    blocks.join('\n\n'),
    '</transcript>',
    '',
    total > 1 && part < total
      ? 'This is one part of a longer conversation. Write the summary of everything so far, including the earlier summary if present.'
      : 'Write the summary now.',
  ].join('\n')
}
