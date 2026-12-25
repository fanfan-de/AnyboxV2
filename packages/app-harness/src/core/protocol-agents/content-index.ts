import { describeContent, type IndexedBlock, type RecordContent } from '../view/content.js'
import { projectNativeExchange } from './projection.js'

export type { IndexedBlock, RecordContent } from '../view/content.js'

export interface IndexedRecord {
  readonly seq: number
  readonly exchangeId: string
  readonly result: boolean
  readonly content: RecordContent
}

/** Classify the full projection before transport limits can remove or split a block. */
export function projectRecordContent(protocolId: string, payload: unknown, diagnostic: boolean): RecordContent {
  const result = describeContent(projectNativeExchange(protocolId, payload, diagnostic))
  // Reject ambiguous block positions before storing them.
  if (!decodeRecordContent(result)) throw new TypeError('Invalid content index')
  return result
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const identity = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512

/** Only retain the fields used to identify and group blocks. */
export function decodeRecordContent(value: unknown): RecordContent | undefined {
  if (!object(value) || typeof value.boundary !== 'boolean' || !Array.isArray(value.blocks) || value.blocks.length > 16_384) return
  const blocks: IndexedBlock[] = [], ids = new Set<string>()
  for (const item of value.blocks) {
    if (!object(item) || !identity(item.id) || ids.has(item.id) || !Number.isSafeInteger(item.sub) || Number(item.sub) < 0) return
    const id = item.id, sub = Number(item.sub), kind = item.kind
    ids.add(id)
    if (kind === 'tools') {
      if (sub !== 0 || !identity(item.name) || item.name.length > 256 || item.name === 'ask_user' ||
        item.requestId !== undefined && !identity(item.requestId)) return
      blocks.push({ id, sub, kind, name: item.name, ...(item.requestId ? { requestId: item.requestId } : {}) })
    } else {
      if (item.name !== undefined || item.requestId !== undefined ||
        kind !== 'message' && kind !== 'commentary' && kind !== 'final' && kind !== 'hidden' && kind !== 'protected' && kind !== 'reasoning') return
      blocks.push({ id, sub, kind })
    }
  }
  return { blocks, boundary: value.boundary }
}
