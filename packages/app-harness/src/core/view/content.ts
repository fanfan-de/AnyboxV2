import type { ProtocolViewBlock, ProtocolViewExchange, ProtocolViewSnapshot } from './types.js'

type ExchangeContent = Pick<ProtocolViewExchange, 'blocks' | 'nativeState'>
type MessageKind = 'message' | 'commentary' | 'final' | 'hidden' | 'protected'
export interface IndexedBlock {
  readonly id: string
  readonly kind: MessageKind | 'reasoning' | 'tools'
  /** Inclusive last part of the unsliced block, as expected by the history cursor. */
  readonly sub: number
  readonly name?: string
  readonly requestId?: string
}
export interface RecordContent {
  readonly blocks: readonly IndexedBlock[]
  /** An independent protocol status follows the blocks. */
  readonly boundary: boolean
}

/** A blank preview with citations or a missing prefix cannot be discarded. */
export function messageKind(block: ProtocolViewBlock): MessageKind {
  switch (block.type) {
    case 'chat.content': case 'anthropic.text':
      if (block.text.trim()) return 'message'
      return block.textOffset || block.type === 'anthropic.text' && block.citations?.length ? 'protected' : 'hidden'
    case 'responses.message': case 'gemini.model_output': {
      if (block.type === 'responses.message' && (block.phase === 'unknown' || block.content.some(part => part.type === 'refusal'))) return 'protected'
      if (!block.content.some(part => part.text.trim())) {
        return block.content.some(part => part.textOffset || 'citations' in part && part.citations?.length) ? 'protected' : 'hidden'
      }
      if (block.type === 'responses.message') {
        if (block.phase === 'commentary') return 'commentary'
        if (block.phase === 'final_answer') return 'final'
      }
      return 'message'
    }
    default: return 'protected'
  }
}

export function hideGeminiThought(block: Extract<ProtocolViewBlock, { type: 'gemini.thought' }>,
  exchange: ExchangeContent, status: ProtocolViewSnapshot['status'] | undefined): boolean {
  const state = exchange.nativeState
  const returned = state?.type === 'gemini.state' && (state.diagnostic ||
    ['completed', 'requires_action', 'incomplete', 'budget_exceeded', 'failed', 'cancelled'].includes(state.status ?? ''))
  return (status === 'committed' || Boolean(returned)) && !block.summary.some(part => part.text.trim() || part.textOffset)
}

/** A local request already carries the ordinary tool status in compact views. */
export function hasToolCaption(exchange: ExchangeContent): boolean {
  const state = exchange.nativeState
  switch (state?.type) {
    case 'chat.state': return state.finishReason === 'tool_calls' && exchange.blocks.some(block => block.type === 'chat.tool_call')
    case 'anthropic.state': return state.stopReason === 'tool_use' && exchange.blocks.some(block => block.type === 'anthropic.tool_use')
    case 'gemini.state': return state.status === 'requires_action' && exchange.blocks.some(block => block.type === 'gemini.function_call')
    default: return false
  }
}

function hasStateBoundary(exchange: ExchangeContent): boolean {
  const state = exchange.nativeState
  if (!state) return false
  if (state.diagnostic || state.partial || state.errorCode) return true
  switch (state.type) {
    case 'chat.state': return Boolean(state.finishReason && state.finishReason !== 'stop' && !hasToolCaption(exchange))
    case 'anthropic.state': return Boolean(state.stopSequence || state.stopDetailsType === 'refusal' ||
      state.stopReason && state.stopReason !== 'end_turn' && !hasToolCaption(exchange))
    case 'gemini.state': return Boolean(state.stage || state.eventType || state.status && state.status !== 'completed' && !hasToolCaption(exchange))
    case 'responses.state': return Boolean(state.incompleteReason || state.status && state.status !== 'completed')
  }
}

/** Only public structure is retained. Arguments, text, signatures and sources belong to the record. */
export function describeContent(exchange: ExchangeContent, status: ProtocolViewSnapshot['status'] = 'committed'): RecordContent {
  const blocks = exchange.blocks.map((block): IndexedBlock => {
    const sub = Math.max(0, ('content' in block ? block.content.length : 'summary' in block ? block.summary.length : 1) - 1)
    const id = block.id
    switch (block.type) {
      case 'chat.reasoning_content': case 'anthropic.thinking': case 'responses.reasoning': return { id, sub, kind: 'reasoning' }
      case 'gemini.thought': return { id, sub, kind: hideGeminiThought(block, exchange, status) ? 'hidden' : 'reasoning' }
      case 'chat.tool_call': case 'anthropic.tool_use': case 'responses.function_call': case 'gemini.function_call':
        if (!block.name || block.name.length > 256 || block.name === 'ask_user') return { id, sub, kind: 'protected' }
        return { id, sub, kind: 'tools', name: block.name, ...(block.requestId ? { requestId: block.requestId } : {}) }
      default: return { id, sub, kind: messageKind(block) }
    }
  })
  return { blocks, boundary: hasStateBoundary(exchange) }
}

export const overviewSegmentLimit = 128
export const stageSegmentLimit = 24

export interface ContentSegment {
  readonly from: number
  readonly to: number
  readonly process: boolean
}

/** Keep the same ordered stages before and after settlement. Only the outer boundary changes.
 * Positions are half-open. A hidden block never splits a stage. */
export function planContent(rows: readonly { kind: IndexedBlock['kind']; result?: boolean; exchangeId?: string }[], completed: boolean, authoritative = false) {
  const segments: ContentSegment[] = []
  // A Steer can follow a provider's "final" answer. The committed result relation takes priority.
  // Full live frames have no result relation, but only the last exchange can own the final answer.
  const lastExchange = rows.at(-1)?.exchangeId
  const isResult = (row: typeof rows[number]) => authoritative ? row.result : row.exchangeId === lastExchange
  let answer = -1, lastTool = -1, explicit = -1
  let start = 0, process: boolean | undefined
  for (const [i, row] of rows.entries()) {
    if (row.kind === 'hidden') continue
    if (row.kind === 'protected') completed = false
    if (row.kind === 'tools') lastTool = i
    if (row.kind === 'final' && explicit < 0 && isResult(row)) explicit = i
    const part = row.kind === 'tools' || row.kind === 'reasoning'
    if (process !== undefined && part !== process) {
      segments.push({ from: start, to: i, process })
      start = i
    }
    process = part
  }
  if (rows.length) segments.push({ from: start, to: rows.length, process: Boolean(process) })
  if (completed) {
    answer = explicit >= 0 ? explicit : rows.findIndex((row, i) => i > lastTool && isResult(row) && row.kind === 'message')
    if (answer <= 0 || !segments.some(s => s.process && s.from < answer) ||
      rows.some((row, i) => i >= answer && row.kind !== 'hidden' &&
        (row.kind === 'tools' || row.kind === 'reasoning' || authoritative && !row.result))) answer = -1
  }
  return { answer, segments }
}
