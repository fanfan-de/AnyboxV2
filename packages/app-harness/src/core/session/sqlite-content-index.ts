import type { LocalStoragePort, StorageMigration, StorageReader, StorageTransaction } from '@anybox/storage-sqlite/port'
import { decodeRecordContent, projectRecordContent } from '../protocol-agents/content-index.js'
import type { IndexedRecord, RecordContent } from '../protocol-agents/content-index.js'
import { identity } from '../protocol-agents/projection-common.js'

export const contentIndexMigrations: readonly StorageMigration[] = [{
  version: 1,
  up(tx) {
    tx.execute(`CREATE TABLE harness_run_content_index (
      record_seq INTEGER PRIMARY KEY REFERENCES harness_native_records(seq),
      content_json TEXT NOT NULL
    )`)
  },
}]

const batchSize = 32, maxRecordBytes = 256 * 1024
const maxRecords = 16_384, maxBytes = 8 * 1024 * 1024

export function indexResponse(tx: StorageTransaction, seq: number | bigint, protocolId: string, payload: unknown, diagnostic: boolean) {
  let json: string
  try { json = JSON.stringify(projectRecordContent(protocolId, payload, diagnostic)) }
  catch { return }
  if (Buffer.byteLength(json) > maxRecordBytes) return
  // A failed index statement must not discard a durable observation. If SQLite rolled
  // back the transaction itself, ROLLBACK TO must fail and stop the enclosing write.
  tx.execute('SAVEPOINT content_index')
  try { tx.execute('INSERT INTO harness_run_content_index(record_seq, content_json) VALUES (?, ?)', [seq, json]) }
  catch { tx.execute('ROLLBACK TO content_index') }
  tx.execute('RELEASE content_index')
}

function decode(json: string): RecordContent | undefined {
  try { return decodeRecordContent(JSON.parse(json)) } catch { return }
}

function readBatch(reader: StorageReader, id: string, revision: number, after: number, highWater?: number) {
  const run = reader.get(`SELECT result_node_id, json_extract(binding_json, '$.protocolId') AS protocol,
    (SELECT max(seq) FROM harness_native_records WHERE run_id = r.id) AS last_seq
    FROM harness_runs r WHERE id = ? AND revision = ?`, [id, revision])
  if (!run || typeof run.protocol !== 'string') return
  // Saving a settlement proposal may append records without publishing a new Run revision.
  const last = Number(run.last_seq)
  if (highWater !== undefined && highWater !== last) return
  const rows = reader.all(`SELECT n.seq, coalesce(n.exchange_id, n.id) AS exchange_id, n.kind, n.protocol_id,
      f.record_id IS NOT NULL AS is_result,
      CASE WHEN octet_length(i.content_json) <= ? THEN i.content_json END AS content
    FROM harness_native_records n
    LEFT JOIN harness_run_content_index i ON i.record_seq = n.seq
    LEFT JOIN harness_native_results f ON f.node_id = ? AND f.record_id = n.id
    WHERE n.run_id = ? AND n.kind IN ('response', 'diagnostic') AND n.seq > ? ORDER BY n.seq LIMIT ?`,
    [maxRecordBytes, run.result_node_id, id, after, batchSize])
  const records: IndexedRecord[] = []
  let bytes = 0
  for (const row of rows) {
    // The LEFT JOIN makes missing entries visible. Never count a partial run.
    if (row.protocol_id !== run.protocol || typeof row.content !== 'string') return
    const content = decode(row.content)
    if (!content || row.kind === 'diagnostic' && !content.boundary) return
    const exchangeId = identity(String(row.exchange_id))
    bytes += Buffer.byteLength(row.content) + Buffer.byteLength(exchangeId)
    records.push({ seq: Number(row.seq), exchangeId, result: Boolean(row.is_result), content })
  }
  return { records, last, bytes }
}

/** Release the shared connection between batches. Never advertise a partial or stale index. */
export async function readRunContentIndex(db: Pick<LocalStoragePort, 'read'>, id: string, revision: number, signal?: AbortSignal): Promise<readonly IndexedRecord[] | undefined> {
  const records: IndexedRecord[] = []
  let highWater: number | undefined, bytes = 0
  for (;;) {
    const batch = await db.read(reader => readBatch(reader, id, revision, records.at(-1)?.seq ?? 0, highWater), signal)
    if (!batch) return
    highWater = batch.last
    bytes += batch.bytes
    if (bytes > maxBytes || records.length + batch.records.length > maxRecords) return
    records.push(...batch.records)
    if (batch.records.length < batchSize) return records
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}
