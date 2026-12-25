import type { ActivityOverview, ActivityPosition, ActivityRequest, ActivitySegment, ActivitySpan, ProtocolViewSnapshot } from '../../core/view/types.js'
import { describeContent, overviewSegmentLimit, stageSegmentLimit } from '../../core/view/content.js'
import { decodeHistoryPage } from './history.js'

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0
const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256

/** Repeated coordinates must identify exactly the same exchange and block. */
function ordered(a: ActivityPosition, b: ActivityPosition, strict = false) {
  if (a.record !== b.record) return a.record < b.record && a.exchangeId !== b.exchangeId
  if (a.exchangeId !== b.exchangeId) return false
  if (a.block !== b.block) return a.block < b.block && a.blockId !== b.blockId
  return !strict && a.blockId === b.blockId && a.sub === b.sub
}

/** Resource scoping qualifies snapshot ids, but leaves source coordinates and request ids alone. */
function decode(raw: Record<string, unknown>, frame: ProtocolViewSnapshot, parent?: ActivitySpan) {
  if (raw.version !== 1 || raw.sessionId !== frame.sessionId || raw.runId !== frame.runId ||
    raw.protocolId !== frame.protocolId || raw.status !== frame.status || !integer(raw.revision) ||
    frame.status === 'committed' && raw.revision !== frame.viewRevision || !id(raw.latestExchangeId) ||
    !Array.isArray(raw.segments) || !raw.segments.length || raw.segments.length > (parent ? stageSegmentLimit : overviewSegmentLimit) ||
    raw.older !== undefined && (!integer(raw.older) || !raw.older || parent)) return
  const prefix = frame.runId.match(/^(h:[0-9a-f-]{36}:)/)?.[1] ?? ''
  const qualify = (value: string) => value.startsWith(prefix) ? value : prefix + value
  function position(value: unknown): ActivityPosition | undefined {
    if (!object(value) || !integer(value.record) || !value.record || !integer(value.block) || !integer(value.sub) ||
      !id(value.exchangeId) || !id(value.blockId)) return
    return { record: value.record, block: value.block, sub: value.sub,
      exchangeId: qualify(value.exchangeId), blockId: qualify(value.blockId) }
  }
  const segments: ActivitySegment[] = []
  let previous: ActivityPosition | undefined
  let nextCall = raw.offset === 0 ? 0 : undefined, thoughts = 0, whole = false
  for (const item of raw.segments) {
    if (!object(item)) return
    if (item.kind === 'content') {
      const page = decodeHistoryPage(item.page, frame)
      if (!page || page.older || page.snapshot.exchanges.length !== 1 || page.snapshot.status !== raw.status ||
        page.snapshot.viewRevision !== raw.revision) return
      const exchange = page.snapshot.exchanges[0]
      if (parent && (!exchange.blocks.length || exchange.nativeState || describeContent(exchange).blocks.some(block =>
        block.kind !== 'message' && block.kind !== 'commentary' && block.kind !== 'hidden'))) return
      segments.push({ kind: 'content', page })
      continue
    }
    const first = position(item.first), last = position(item.last)
    if (item.kind !== 'process' || !first || !last || !ordered(first, last) || previous && !ordered(previous, first, true) ||
      !integer(item.reasoning) || whole || item.whole !== undefined && (item.whole !== true || parent ||
        frame.status !== 'committed' || segments.length || raw.older !== undefined) ||
      item.staged !== undefined && (item.staged !== true || !item.whole)) return
    let calls: ActivityRequest[]
    if (parent) {
      const { callStart, callCount } = item
      if (item.calls !== undefined || !integer(callStart) || !integer(callCount) || callStart + callCount > parent.calls.length ||
        nextCall !== undefined && callStart !== nextCall || !ordered(parent.first, first) || !ordered(last, parent.last)) return
      nextCall = callStart + callCount
      const before = parent.calls[callStart - 1], after = parent.calls[nextCall]
      if (before && !ordered(before, first, true) || after && !ordered(last, after, true)) return
      // Call positions are already scoped and ordered. Reuse the parent's descriptors.
      calls = parent.calls.slice(callStart, nextCall)
      if (calls.length && (!ordered(first, calls[0]) || !ordered(calls.at(-1)!, last))) return
      thoughts += item.reasoning
      if (thoughts > parent.reasoning) return
    } else {
      if (!Array.isArray(item.calls) || item.calls.length > 8192 || item.callStart !== undefined || item.callCount !== undefined) return
      calls = []
      for (const value of item.calls) {
        const at = position(value)
        if (!at || !object(value) || at.sub !== 0 || !ordered(first, at) || !ordered(at, last) ||
          calls.length && !ordered(calls.at(-1)!, at, true) || !id(value.name) || value.name === 'ask_user' ||
          value.requestId !== undefined && !id(value.requestId) || !integer(value.occurrence)) return
        calls.push({ ...at, name: value.name, occurrence: value.occurrence, ...(value.requestId ? { requestId: value.requestId } : {}) })
      }
    }
    if (!calls.length && !item.reasoning) return
    previous = last
    whole = item.whole === true
    segments.push({ kind: 'process', first, last, calls, reasoning: item.reasoning,
      ...(whole ? { whole: true } : {}), ...(item.staged ? { staged: true } : {}) })
  }
  if (parent && integer(raw.offset) && raw.offset + segments.length === raw.total &&
    (nextCall !== undefined && nextCall !== parent.calls.length || raw.offset === 0 && thoughts !== parent.reasoning)) return
  return { version: 1 as const, sessionId: raw.sessionId, runId: raw.runId, protocolId: raw.protocolId, revision: raw.revision,
    status: frame.status, latestExchangeId: qualify(raw.latestExchangeId), segments, ...(raw.older ? { older: raw.older } : {}) }
}

export function decodeOverview(raw: unknown, frame: ProtocolViewSnapshot): ActivityOverview | undefined {
  if (!object(raw) || raw.offset !== undefined || raw.total !== undefined) return
  return decode(raw, frame)
}

export function decodeStages(raw: unknown, frame: ProtocolViewSnapshot, parent: ActivitySpan) {
  if (!object(raw) || !parent.whole || !parent.staged || frame.status !== 'committed' ||
    !integer(raw.offset) || !integer(raw.total) || raw.total < 2) return
  const page = decode(raw, frame, parent)
  if (!page || raw.offset + page.segments.length > raw.total) return
  return { offset: raw.offset, total: raw.total, segments: page.segments }
}
