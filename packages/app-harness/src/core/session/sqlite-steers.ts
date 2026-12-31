import { isDeepStrictEqual } from 'node:util'
import type { StorageReader, StorageTransaction } from '@anybox/storage-sqlite/port'
import type { RunOperationStart } from './port.js'
import type { SteerInput } from '../run/inbox.js'

const outstanding = "delivery='steer' AND status IN ('pending','preparing')"
const conflict = () => Object.assign(new Error('operation-intent-conflict'), { code: 'operation-intent-conflict' })

/** Freeze user text before preparing a model request. A recovered response sees the same unbound inputs. */
export function takeSteers(tx: StorageTransaction, runId: string): readonly SteerInput[] {
  const rows = tx.all(`SELECT id,input FROM harness_inbox_messages WHERE run_id=? AND ${outstanding} ORDER BY sequence`, [runId])
  if (rows.length) tx.execute(`UPDATE harness_inbox_messages SET status='preparing',revision=revision+1
    WHERE run_id=? AND delivery='steer' AND status='pending'`, [runId])
  return Object.freeze(rows.map(row => Object.freeze({ id: String(row.id), input: String(row.input) })))
}

/** Called only after checking that no actual operation intent exists for this identity. */
export function skipTool(tx: StorageTransaction, runId: string, operation: RunOperationStart) {
  const skipped = tx.get('SELECT intent_json,tool_json FROM harness_skipped_tools WHERE run_id=? AND operation_id=?', [runId, operation.id])
  const topLevel = operation.kind === 'tool' && operation.tool && !operation.parent
  if (skipped) {
    if (!topLevel || !isDeepStrictEqual(JSON.parse(String(skipped.intent_json)), operation.intent) ||
      !isDeepStrictEqual(JSON.parse(String(skipped.tool_json)), operation.tool)) throw conflict()
    return 'replay'
  }
  if (!topLevel) return
  const cause = tx.get(`SELECT id FROM harness_inbox_messages WHERE run_id=? AND ${outstanding} ORDER BY sequence LIMIT 1`, [runId])
  if (!cause) return
  // Once a Steer has prevented an operation, withdrawing it would change a durable decision.
  tx.execute("UPDATE harness_inbox_messages SET status='preparing',revision=revision+1 WHERE id=? AND status='pending'", [cause.id])
  tx.execute('INSERT INTO harness_skipped_tools(run_id,operation_id,message_id,intent_json,tool_json) VALUES(?,?,?,?,?)',
    [runId, operation.id, cause.id, JSON.stringify(operation.intent), JSON.stringify(operation.tool)])
  return 'skipped'
}

export function boundSteers(reader: StorageReader, runId: string, operationId: string): readonly string[] {
  return reader.all(`SELECT id FROM harness_inbox_messages WHERE run_id=? AND delivery='steer' AND operation_id=? ORDER BY sequence`,
    [runId, operationId]).map(row => String(row.id))
}

export function bindSteers(tx: StorageTransaction, runId: string, operation: RunOperationStart) {
  // New submissions arriving during prepareExchange remain pending for the next model boundary.
  const captured = tx.all(`SELECT id FROM harness_inbox_messages WHERE run_id=? AND delivery='steer'
    AND status='preparing' ORDER BY sequence`, [runId]).map(row => row.id)
  if (!isDeepStrictEqual(captured, operation.steerIds ?? [])) throw conflict()
  if (captured.length) tx.execute(`UPDATE harness_inbox_messages SET status='bound',operation_id=?,revision=revision+1
    WHERE run_id=? AND delivery='steer' AND status='preparing'`, [operation.id, runId])
}

export function observeSteers(tx: StorageTransaction, runId: string, operationId: string, responded: boolean) {
  tx.execute(`UPDATE harness_inbox_messages SET status=?,revision=revision+1
    WHERE run_id=? AND delivery='steer' AND operation_id=? AND status='bound'`, [responded ? 'responded' : 'unknown', runId, operationId])
}
