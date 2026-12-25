import type { Run } from '../run/domain.js'
import type { RunDisplayPage } from '../session/port.js'
import { overviewSegmentLimit, planContent, stageSegmentLimit } from '../view/content.js'
import type { ActivityContent, ActivityOverview, ActivityPosition, ActivityRequest, ActivitySpan, ActivityStagePage, ActivityStageSpan, HistoryPage } from '../view/types.js'
import type { IndexedBlock, IndexedRecord } from './content-index.js'
import { projectHistoryPage } from './history.js'

export interface ActivityQuery {
  readonly stages?: true
  readonly before?: number
  readonly offset?: number
  readonly call?: number
}

type Row = { record: IndexedRecord; index: number; block: IndexedBlock; kind: IndexedBlock['kind']; result: boolean }
type Slice = { record: IndexedRecord; from: number; to: number }
type Span = ActivityStageSpan & Pick<ActivitySpan, 'whole' | 'staged'>
type ReadRecord = (seq: number) => Promise<RunDisplayPage>
const position = ({ record, index, block }: Row): ActivityPosition => ({
  record: record.seq, exchangeId: record.exchangeId, block: index, blockId: block.id, sub: block.sub,
})

/** Keep the same stage cuts before and after settlement. Only result ownership comes from the ledger. */
function ranges(records: readonly IndexedRecord[], completed: boolean) {
  const rows: Row[] = []
  const ids = new Set<string>()
  for (const record of records) {
    if (ids.has(record.exchangeId) || !record.content.blocks.length && record.content.boundary) return
    ids.add(record.exchangeId)
    const requests = new Set<string>()
    for (const [index, block] of record.content.blocks.entries()) {
      if (block.kind === 'tools' && block.requestId) {
        const key = JSON.stringify([block.name, block.requestId])
        // A page can split a malformed batch. Don't guess the occurrence on a partial page.
        if (requests.has(key)) return
        requests.add(key)
      }
      const kind = record.content.boundary ? 'protected' : block.kind
      if (kind !== 'hidden') rows.push({ record, index, block, kind, result: record.result })
    }
  }
  const { answer, segments } = planContent(rows, completed, true)
  if (!segments.some(segment => segment.process)) return
  const stages: (Slice | ActivityStageSpan)[] = [], answers: Slice[] = []
  const calls: Row[] = []
  let totalReasoning = 0
  for (const { from, to, process } of segments) {
    if (process) {
      const callStart = calls.length
      for (let i = from; i < to; i++) if (rows[i].kind === 'tools') calls.push(rows[i])
      const callCount = calls.length - callStart, reasoning = to - from - callCount
      totalReasoning += reasoning
      stages.push({ kind: 'process', first: position(rows[from]), last: position(rows[to - 1]), reasoning, callStart, callCount })
    } else {
      // History pages expose a single record at a time, with its original field coordinates.
      for (let i = from; i < to; i++) {
        const { record, index } = rows[i]
        const target = answer > 0 && i >= answer ? answers : stages
        const previous = target.at(-1)
        if (previous && 'record' in previous && previous.record === record) previous.to = index
        else target.push({ record, from: index, to: index })
      }
    }
  }
  const whole: Span | undefined = answer > 0 ? {
    kind: 'process', first: position(rows[0]), last: position(rows[answer - 1]), callStart: 0, callCount: calls.length, reasoning: totalReasoning,
    whole: true, ...(stages.length > 1 ? { staged: true } : {}),
  } : undefined
  // Only the overview serializes tool coordinates. Stage pages refer back to this ordered list.
  const includeCalls = ({ callStart, callCount, ...span }: Span): ActivitySpan => ({
    ...span, calls: calls.slice(callStart, callStart + callCount).map((row): ActivityRequest => ({
      ...position(row), name: row.block.name!, occurrence: 0, ...(row.block.requestId ? { requestId: row.block.requestId } : {}),
    })),
  })
  return { stages, includeCalls, whole, answers }
}

/** Only materialize visible blocks. Keep original coordinates for deferred text reads. */
function visiblePage(run: Run, stored: RunDisplayPage, slice: Slice): HistoryPage | undefined {
  const { record, from, to } = slice
  if (stored.records.length !== 1 || stored.records[0].seq !== record.seq) return
  const page = projectHistoryPage(run, stored.records, false, to, record.content.blocks[to].sub)
  const exchange = page?.snapshot.exchanges[0]
  if (!page || !exchange || exchange.id !== record.exchangeId) return
  const offset = exchange.blocks.findIndex(block => block.id === record.content.blocks[from].id)
  // Never present a partial set of message parts as a complete answer.
  if (offset < 0 || page.older?.end !== undefined && page.older.end >= from || exchange.blocks.length - offset !== to - from + 1) return
  const blocks = exchange.blocks.slice(offset)
  if (blocks.some((block, i) => block.id !== record.content.blocks[from + i].id)) return
  const fields = page.fields.filter(field => field.at[1] >= offset).map(field =>
    ({ ...field, at: [0, field.at[1] - offset, field.at[2]] as const }))
  const { nativeState, ...rest } = exchange
  const visible = { ...rest, blocks, ...(record.content.boundary && nativeState ? { nativeState } : {}) }
  return { snapshot: { ...page.snapshot, exchanges: [visible] }, fields,
    ...(page.referencesOmitted ? { referencesOmitted: true } : {}) }
}

// Walk backwards for the latest live window and for prepend requests. Stop on a segment
// boundary so that no stage count or ordinary answer is silently truncated.
async function readWindow<T extends ActivityStageSpan | ActivitySpan>(
  run: Run, plan: readonly (Span | Slice)[], read: ReadRecord, signal: AbortSignal, project: (span: Span) => T,
  { offset = 0, before, limit }: { offset?: number; before?: number; limit: number },
) {
  const end = before ?? plan.length, reverse = before !== undefined
  if (end > plan.length || offset < 0 || offset >= end) return
  const segments: (T | ActivityContent)[] = []
  let remaining = 512 * 1024 - 1, reads = 0, previous: RunDisplayPage | undefined
  for (let i = reverse ? end - 1 : offset; i >= offset && i < end && segments.length < limit; i += reverse ? -1 : 1) {
    signal.throwIfAborted()
    const item = plan[i]
    let segment: T | ActivityContent
    if ('kind' in item) segment = project(item)
    else {
      if (previous?.records[0]?.seq !== item.record.seq) {
        if (++reads > 32) break
        previous = await read(item.record.seq)
        signal.throwIfAborted()
      }
      const page = visiblePage(run, previous, item)
      if (!page) return
      segment = { kind: 'content', page }
    }
    remaining -= Buffer.byteLength(JSON.stringify(segment)) + 1
    if (remaining < 0) break
    segments.push(segment)
  }
  if (!segments.length) return
  if (reverse) return { segments: segments.reverse(), offset: end - segments.length }
  return { segments, offset }
}

/** Only a settled whole turn has two levels. Live windows keep a direct path to older stages. */
export async function projectActivityOverview(run: Run, records: readonly IndexedRecord[], read: ReadRecord,
  signal: AbortSignal, query: ActivityQuery = {}): Promise<ActivityOverview | ActivityStagePage | undefined> {
  if (!run.protocolBinding || !records.length) return
  signal.throwIfAborted()
  const plan = ranges(records, run.status === 'completed')
  if (!plan) return
  const { stages, includeCalls, whole, answers } = plan
  const base = { version: 1, sessionId: run.sessionId, runId: run.id, protocolId: run.protocolBinding.protocolId,
    revision: run.revision, status: run.status === 'running' || run.status === 'cancelling' ? 'provisional' : 'committed',
    latestExchangeId: records.at(-1)!.exchangeId } as const
  if (query.stages) {
    if (!whole?.staged) return
    const { call } = query
    const start = call === undefined ? query.offset ?? 0 : stages.findIndex(item =>
      'kind' in item && item.callStart <= call && call < item.callStart + item.callCount)
    const page = await readWindow(run, stages, read, signal, span => span, { offset: start, before: query.before, limit: stageSegmentLimit })
    if (page) return { ...base, ...page, total: stages.length }
    return
  }
  if (whole) {
    if (query.before !== undefined) return
    const page = await readWindow(run, [whole, ...answers], read, signal, includeCalls, { limit: overviewSegmentLimit })
    // If part of the answer cannot be displayed, use the normal history viewer instead.
    if (page?.segments.length === answers.length + 1) return { ...base, segments: page.segments }
    return
  }
  const page = await readWindow(run, stages, read, signal, includeCalls, { before: query.before ?? stages.length, limit: overviewSegmentLimit })
  if (page) return { ...base, segments: page.segments, ...(page.offset ? { older: page.offset } : {}) }
}
