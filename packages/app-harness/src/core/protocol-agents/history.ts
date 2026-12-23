import type { RunDisplayPage } from '../session/port.js'
import type { Run } from '../run/domain.js'
import type { ProtocolViewBlock, ProtocolViewExchange, ProtocolViewSnapshot, HistoryPage, HistoryField, HistoryCursor } from '../view/types.js'
import { identity } from './projection-common.js'
import { projectNativeExchange, projectNativeResponse } from './projection.js'

type ResponseRecord = RunDisplayPage['records'][number]
type Field = { readonly text: string; readonly citations?: readonly unknown[] }
function fields(block: ProtocolViewBlock): readonly Field[] {
  if ('content' in block) return block.content
  if ('summary' in block) return block.summary
  if ('text' in block) return [block]
  if ('arguments' in block) return [{ text: block.arguments }]
  if ('query' in block && block.query !== undefined) return [{ text: block.query }]
  return []
}
function cut(text: string, offset: number, count: number): string {
  let end = Math.min(text.length, offset + count)
  if (end < text.length && /[\uDC00-\uDFFF]/u.test(text[end])) end--
  return text.slice(offset, end)
}
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const isResponse = (record: ResponseRecord) => record.kind === 'response' || record.kind === 'diagnostic'

/** Only address a field after projection by the owning protocol. Never traverse arbitrary JSON paths. */
export function projectHistoryPart(run: Run, record: ResponseRecord, block: number, part: number, offset: number) {
  if (!run.protocolBinding || !isResponse(record)) return undefined
  const item = projectNativeResponse(run.protocolBinding.protocolId, record.payload)[block]
  const field = item && fields(item)[part]
  if (!field || !Number.isSafeInteger(offset) || offset < 0 || offset >= field.text.length ||
    /[\uDC00-\uDFFF]/u.test(field.text[offset])) return undefined
  const text = cut(field.text, offset, 65_536)
  return { sessionId: run.sessionId, runId: run.id, protocolId: run.protocolBinding.protocolId,
    record: record.seq, block, part, offset, total: field.text.length, text }
}

/** Keep all fields of a normal answer together. Large details are fetched separately when opened. */
function boundedSources<T>(sources: readonly T[]): readonly T[] {
  let remaining = 16 * 1024, count = 0
  for (const source of sources) {
    remaining -= bytes(source) + 1
    if (remaining < 0) break
    count++
  }
  return sources.slice(0, count)
}
function preview(block: ProtocolViewBlock, start: number, end: number, short: boolean): ProtocolViewBlock {
  const trim = <T extends Field>(part: T, limit: number): T => {
    const text = cut(part.text, 0, limit)
    return { ...part, text, ...(part.citations ? { citations: text === part.text ? boundedSources(part.citations) : [] } : {}) }
  }
  const limit = short ? 1024 : 65_536
  if ('summary' in block) return { ...block, summary: block.summary.slice(start, end).map(value => trim(value, 256)) }
  if (block.type === 'responses.message') return { ...block, content: block.content.slice(start, end).map(value => trim(value, limit)) }
  if (block.type === 'gemini.model_output') return { ...block, content: block.content.slice(start, end).map(value => trim(value, limit)) }
  if ('text' in block) return trim(block, block.type === 'chat.reasoning_content' || block.type === 'anthropic.thinking' ? 256 : limit)
  if ('arguments' in block) return { ...block, name: block.name.slice(0, 256), arguments: cut(block.arguments, 0, 2048) }
  if (block.type === 'responses.web_search_call' || block.type === 'anthropic.web_search_tool_result') {
    const sources = block.sources ?? []
    return { ...block, sources: boundedSources(sources),
      ...('query' in block && block.query !== undefined ? { query: cut(block.query, 0, 2048) } : {}) }
  }
  return block
}

/** Newest records first from storage, chronological within each page. end/sub are inclusive. */
export function projectHistoryPage(run: Run, records: readonly ResponseRecord[], more: boolean, end?: number, sub?: number): HistoryPage | undefined {
  if (!run.protocolBinding || end !== undefined && !records.length) return undefined
  const protocolId = run.protocolBinding.protocolId
  const exchanges: ProtocolViewExchange[] = []
  const deferred: HistoryField[] = []
  let referencesOmitted = false
  let remaining = 112 * 1024, left = 128, older: HistoryCursor | undefined
  for (const record of records) {
    if (!isResponse(record)) return undefined
    const raw = projectNativeExchange(protocolId, record.payload, record.kind === 'diagnostic')
    const blocks: ProtocolViewBlock[] = []
    const id = identity(record.exchangeId ?? record.id)
    const row = { ...raw, id, blocks }
    remaining -= bytes(row) + 8
    const startBlock = end ?? (raw.blocks.length - 1)
    if (startBlock >= raw.blocks.length) return undefined
    for (let at = startBlock; at >= 0; at--) {
      const block = raw.blocks[at], source = fields(block)
      const stop = (sub ?? (Math.max(1, source.length) - 1)) + 1
      if (stop > Math.max(1, source.length)) return undefined
      end = sub = undefined
      let start = stop
      // Pick an affordable suffix without serializing the growing page for every field.
      let cost = 0
      while (start > 0 && stop - start < left) {
        const value = source[start - 1]
        const estimate = value ? 160 + bytes(cut(value.text, 0, 'summary' in block ? 256 : 65_536)) : 160
        if (cost + estimate > remaining && start !== stop) break
        cost += estimate
        start--
      }
      let bounded = preview(block, start, stop, false)
      let size = bytes(bounded) + 128 * (stop - start)
      if (size > remaining && !blocks.length && !exchanges.length) {
        start = stop - 1
        bounded = preview(block, start, stop, true)
        size = bytes(bounded) + 128
      }
      if (left <= 0 || size > remaining) {
        older = { before: record.seq, end: at, sub: stop - 1 }
        break
      }
      if ('sources' in block && 'sources' in bounded && block.sources?.length !== bounded.sources?.length && block.sources?.length) referencesOmitted = true
      fields(bounded).forEach((part, index) => {
        const original = source[start + index]
        if (original.citations?.length && part.citations?.length !== original.citations.length) referencesOmitted = true
        const total = original.text.length
        if (part.text.length < total) deferred.push({ record: record.seq, block: at, part: start + index,
          at: [exchanges.length, blocks.length, index], total })
      })
      blocks.push(bounded)
      left -= stop - start
      remaining -= size
      if (start > 0) { older = { before: record.seq, end: at, sub: start - 1 }; break }
    }
    if (blocks.length || !raw.blocks.length) {
      blocks.reverse()
      exchanges.push(row)
    }
    if (older) break
    const last = record === records.at(-1)
    if (last ? more : remaining < 4096 || !left) { older = { before: record.seq }; break }
  }
  const indices = deferred.map(field => {
    const [row, column, part] = field.at
    return { ...field, at: [exchanges.length - row - 1, exchanges[row].blocks.length - column - 1, part] as const }
  })
  const snapshot: ProtocolViewSnapshot = { envelopeVersion: 1, viewSchemaVersion: 2, protocolId, runId: run.id, sessionId: run.sessionId,
    viewRevision: run.revision, status: run.status === 'running' || run.status === 'cancelling' ? 'provisional' : 'committed',
    exchanges: exchanges.reverse() }
  return { snapshot, fields: indices, ...(referencesOmitted ? { referencesOmitted: true } : {}), ...(older ? { older } : {}) }
}
