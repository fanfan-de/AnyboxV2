import { isDeepStrictEqual } from 'node:util'
import type { LocalStoragePort, StorageReader, StorageRow, StorageTransaction } from '@anybox/storage-sqlite/port'
import type { RuntimeInputs } from '../contracts.js'
import type { ImageAssetsPort } from '../image/port.js'
import type { ProjectFilesPort } from '../project-files/port.js'
import { validateRunInput, type RunInput } from '../run/domain.js'
import { inboxError, validateInboxAction, validateInboxInput } from '../run/inbox.js'
import type { InboxClaim, InboxInput, InboxMessage, InboxSnapshot, InboxStore, InboxView } from '../run/inbox.js'
import { treeError } from './domain.js'

type Chain = StorageRow & {
  id: string; session_id: string; current_node_id: string | null; active_run_id: string | null
  previous_run_id: string | null; paused: string | null; revision: number
}
type Message = StorageRow & {
  id: string; session_id: string; inbox_id: string; sequence: number; revision: number
  request_json: string; input: string; model_id: string | null; run_id: string | null
  delivery: InboxMessage['delivery']; status: InboxMessage['status']
}

const waiting = "delivery='queue' AND status IN ('pending','preparing')"
function writable(reader: StorageReader, sessionId: string) {
  const session = reader.get('SELECT archived_at, history_mode, project_id, model_id FROM harness_sessions WHERE id=?', [sessionId])
  if (!session) throw inboxError('inbox-not-found', 404)
  if (session.archived_at !== null) throw treeError('session-archived')
  if (session.history_mode !== 'native-local-v1') throw treeError('legacy-session-readonly')
  return session
}
function chain(reader: StorageReader, sessionId: string, id: string) {
  const row = reader.get<Chain>('SELECT * FROM harness_run_inboxes WHERE session_id=? AND id=?', [sessionId, id])
  if (!row) throw inboxError('inbox-not-found', 404)
  return row
}
function forSubmission(tx: StorageTransaction, sessionId: string, input: InboxInput) {
  if (input.inboxId) return chain(tx, sessionId, input.inboxId)
  const id = input.runId!
  // Keep the same destination even for late submissions referencing an earlier turn.
  const bound = tx.get<{ inbox_id: string }>('SELECT inbox_id FROM harness_inbox_runs WHERE run_id=?', [id])
  if (bound) return chain(tx, sessionId, bound.inbox_id)
  const run = tx.get(`SELECT status, parent_node_id, result_node_id FROM harness_runs
    WHERE session_id=? AND id=? AND history_kind='tree' AND context_version='native-local-v1'`, [sessionId, id])
  if (!run) throw inboxError('inbox-not-found', 404)
  const running = run.status === 'running'
  if (!running && !(run.status === 'completed' && run.result_node_id)) throw inboxError('inbox-no-active-run')
  tx.execute(`INSERT INTO harness_run_inboxes(id,session_id,current_node_id,active_run_id,previous_run_id)
    VALUES(?,?,?,?,?)`, [id, sessionId, running ? run.parent_node_id : run.result_node_id, running ? id : null, running ? null : id])
  tx.execute('INSERT INTO harness_inbox_runs(run_id,inbox_id) VALUES(?,?)', [id, id])
  return chain(tx, sessionId, id)
}
function requireSteerTarget(reader: StorageReader, target: Chain, runId: string) {
  if (target.active_run_id !== runId || !reader.get(`SELECT r.id FROM harness_runs r JOIN harness_run_resumes s ON s.run_id=r.id
    WHERE r.id=? AND r.session_id=? AND r.status='running' AND json_extract(s.state_json,'$.stage') IN ('model-pending','response')`,
  [runId, target.session_id])) throw inboxError('inbox-no-active-run')
}
function original(row: Message): InboxInput {
  return validateInboxInput(JSON.parse(row.request_json))
}
function message(row: Message): InboxMessage {
  const { images, files } = original(row)
  return Object.freeze({
    id: row.id, inboxId: row.inbox_id, sequence: row.sequence, revision: row.revision,
    input: row.input, delivery: row.delivery, status: row.status,
    ...(row.run_id ? { runId: row.run_id } : {}), ...(row.model_id ? { modelId: row.model_id } : {}),
    ...(images ? { images } : {}), ...(files ? { files } : {}),
  })
}
function byKey(reader: StorageReader, sessionId: string, key: string) {
  return reader.get<Message>('SELECT * FROM harness_inbox_messages WHERE session_id=? AND idempotency_key=?', [sessionId, key])
}
function snapshot(reader: StorageReader, sessionId: string): InboxSnapshot {
  if (!reader.get('SELECT id FROM harness_sessions WHERE id=?', [sessionId])) throw inboxError('inbox-not-found', 404)
  const inboxes = reader.all<Chain>('SELECT * FROM harness_run_inboxes WHERE session_id=? ORDER BY rowid', [sessionId])
    .map((row): InboxView => Object.freeze({ id: row.id, currentNodeId: row.current_node_id, revision: row.revision,
      ...(row.active_run_id ? { activeRunId: row.active_run_id } : {}), ...(row.paused ? { paused: row.paused } : {}) }))
  const messages = reader.all<Message>(`SELECT * FROM harness_inbox_messages WHERE session_id=? AND
    ((${waiting}) OR (delivery='steer' AND status!='withdrawn')) ORDER BY inbox_id, sequence`, [sessionId]).map(message)
  return Object.freeze({ inboxes: Object.freeze(inboxes), messages: Object.freeze(messages) })
}
function head(reader: StorageReader, id: string) {
  return reader.get<Message>(`SELECT * FROM harness_inbox_messages WHERE inbox_id=? AND ${waiting} ORDER BY sequence LIMIT 1`, [id])
}
function claimFor(row: Message, target: Chain): InboxClaim {
  const { questions, images, files } = original(row)
  const input = validateRunInput({ sessionId: row.session_id, parentNodeId: target.current_node_id, idempotencyKey: 'inbox:' + row.id,
    modelId: row.model_id!, input: row.input, questions, images, files })
  return Object.freeze({ inboxId: target.id, messageId: row.id, revision: row.revision, input })
}
function release(tx: StorageTransaction, row: Message, images: ImageAssetsPort, files: ProjectFilesPort) {
  const refs = original(row)
  if (refs.images?.length) images.releasePendingIn(tx, row.session_id, row.id, refs.images.map(image => image.assetId))
  if (refs.files?.length) files.releasePendingIn(tx, row.session_id, row.id, refs.files.map(file => file.snapshotId))
}
function pause(tx: StorageTransaction, row: Message, reason: string) {
  tx.execute("UPDATE harness_inbox_messages SET status='pending',revision=revision+1 WHERE id=?", [row.id])
  tx.execute('UPDATE harness_run_inboxes SET paused=?,revision=revision+1 WHERE id=?', [reason, row.inbox_id])
}

function attach(tx: StorageTransaction, inboxId: string, runId: string) {
  tx.execute('INSERT INTO harness_inbox_runs(run_id,inbox_id) VALUES(?,?)', [runId, inboxId])
  tx.execute('UPDATE harness_run_inboxes SET active_run_id=?,revision=revision+1 WHERE id=?', [runId, inboxId])
}

/** An ordinary send at a drained chain's tip continues it. Explicit branches never inherit another Run's mailbox. */
export function continueInbox(tx: StorageTransaction, id: string, input: RunInput) {
  if (!input.onlyIfIdle || input.parentNodeId === null) return
  const target = tx.get<{ id: string }>(`SELECT i.id FROM harness_run_inboxes i JOIN harness_runs r ON i.previous_run_id=r.id
    WHERE i.session_id=? AND i.current_node_id=? AND r.result_node_id=i.current_node_id
      AND i.active_run_id IS NULL AND i.paused IS NULL`, [input.sessionId, input.parentNodeId])
  if (target) attach(tx, target.id, id)
}

/** Executed after attachment retention, in the very transaction that registers the new Run. */
export function bindInboxRun(tx: StorageTransaction, id: string, input: RunInput, claim: InboxClaim, images: ImageAssetsPort, files: ProjectFilesPort) {
  const target = chain(tx, input.sessionId, claim.inboxId), row = head(tx, target.id)
  if (target.active_run_id || target.paused || !row || row.status !== 'preparing' ||
      !isDeepStrictEqual(claimFor(row, target), claim) || !isDeepStrictEqual(claim.input, input)) throw inboxError('inbox-stale')
  tx.execute("UPDATE harness_inbox_messages SET status='bound',run_id=?,revision=revision+1 WHERE id=?", [id, row.id])
  attach(tx, target.id, id)
  release(tx, row, images, files)
}

/** A failure keeps the last successful node. Advancing the cursor and exposing that node are atomic. */
export function settleInbox(tx: StorageTransaction, runId: string, status: string, nodeId?: string): boolean {
  const target = tx.get<Chain>('SELECT * FROM harness_run_inboxes WHERE active_run_id=?', [runId])
  if (!target) return false
  if ((status === 'completed') !== Boolean(nodeId)) throw treeError('invalid-history')
  const reason = !nodeId && head(tx, target.id) ? status : null
  tx.execute(`UPDATE harness_run_inboxes SET current_node_id=?,active_run_id=NULL,previous_run_id=?,paused=?,revision=revision+1 WHERE id=?`,
    [nodeId ?? target.current_node_id, runId, reason, target.id])
  tx.execute(`UPDATE harness_inbox_messages SET status=CASE WHEN status='bound' THEN 'unknown' ELSE 'undelivered' END,
    revision=revision+1 WHERE run_id=? AND delivery='steer' AND status IN ('pending','preparing','bound')`, [runId])
  return true
}

/** Repeating a terminal write can be the first opportunity to wake the dispatcher after COMMIT. */
export function hasSuccessors(reader: StorageReader, runId: string) {
  return Boolean(reader.get(`SELECT 1 FROM harness_run_inboxes i WHERE previous_run_id=? AND active_run_id IS NULL
    AND EXISTS (SELECT 1 FROM harness_inbox_messages WHERE inbox_id=i.id AND ${waiting}) LIMIT 1`, [runId]))
}

export function requireIdle(tx: StorageTransaction, input: RunInput) {
  if (tx.get(`SELECT 1 FROM harness_runs WHERE session_id=? AND parent_node_id IS ? AND status IN ('running','cancelling') LIMIT 1`,
    [input.sessionId, input.parentNodeId]) ||
    tx.get(`SELECT 1 FROM harness_run_inboxes WHERE session_id=? AND current_node_id IS ?
      AND EXISTS (SELECT 1 FROM harness_inbox_messages WHERE inbox_id=harness_run_inboxes.id AND ${waiting}) LIMIT 1`,
    [input.sessionId, input.parentNodeId])) throw inboxError('inbox-busy')
}
export function requireEmptyInbox(tx: StorageTransaction, sessionId: string) {
  if (tx.get(`SELECT 1 FROM harness_inbox_messages WHERE session_id=? AND ${waiting} LIMIT 1`, [sessionId])) throw inboxError('inbox-session-pending')
}

export function createInboxStore(db: LocalStoragePort, inputs: RuntimeInputs, images: ImageAssetsPort, files: ProjectFilesPort): InboxStore {
  return {
    find: (sessionId, key) => db.read(reader => {
      const row = byKey(reader, sessionId, key)
      return row && message(row)
    }),
    snapshot: sessionId => db.read(reader => snapshot(reader, sessionId)),
    submit(sessionId, raw) {
      const input = validateInboxInput(raw)
      return db.transaction(tx => {
        const existing = byKey(tx, sessionId, input.idempotencyKey)
        if (existing) {
          if (!isDeepStrictEqual(original(existing), input)) throw inboxError('inbox-idempotency-conflict')
          return message(existing)
        }
        const session = writable(tx, sessionId), target = forSubmission(tx, sessionId, input), id = inputs.newId()
        const steer = input.delivery === 'steer'
        if (steer) requireSteerTarget(tx, target, input.runId!)
        if (target.paused === 'exit-unconfirmed') throw inboxError('inbox-exit-unconfirmed')
        const anchor = tx.get('SELECT status, model_id FROM harness_runs WHERE id=?', [target.active_run_id ?? target.previous_run_id!])!
        const modelId = steer ? null : input.modelId ?? session.model_id ?? anchor.model_id
        if (!steer && !modelId) throw inboxError('inbox-model-unavailable')
        if (input.images?.length) images.holdPendingIn(tx, sessionId, id, input.images.map(image => image.assetId))
        if (input.files?.length) {
          const refs = files.holdPendingIn(tx, sessionId, id, input.files.map(file => file.snapshotId))
          if (refs.some(ref => ref.projectId !== session.project_id)) throw treeError('invalid-history')
        }
        const pauseReason = !steer && !target.active_run_id && anchor.status !== 'completed' && !head(tx, target.id)
          ? anchor.status : target.paused
        tx.execute(`INSERT INTO harness_inbox_messages(id,session_id,inbox_id,sequence,idempotency_key,request_json,input,model_id,delivery,status,run_id)
          VALUES(?,?,?,(SELECT COALESCE(MAX(sequence),0)+1 FROM harness_inbox_messages WHERE inbox_id=?),?,?,?,?,?,'pending',?)`,
          [id, sessionId, target.id, target.id, input.idempotencyKey, JSON.stringify(input), input.input, modelId, input.delivery, steer ? input.runId! : null])
        tx.execute('UPDATE harness_run_inboxes SET paused=?,revision=revision+1 WHERE id=?', [pauseReason, target.id])
        return message(byKey(tx, sessionId, input.idempotencyKey)!)
      })
    },
    act(sessionId, raw) {
      const action = validateInboxAction(raw)
      return db.transaction(tx => {
        writable(tx, sessionId)
        if (action.action === 'resume') {
          const target = chain(tx, sessionId, action.id)
          if (target.paused === 'exit-unconfirmed') throw inboxError('inbox-exit-unconfirmed')
          if (target.revision !== action.revision || !target.paused || target.active_run_id || !head(tx, target.id)) throw inboxError('inbox-stale')
          tx.execute('UPDATE harness_run_inboxes SET paused=NULL,revision=revision+1 WHERE id=?', [target.id])
          return snapshot(tx, sessionId)
        }
        const row = tx.get<Message>('SELECT * FROM harness_inbox_messages WHERE session_id=? AND id=?', [sessionId, action.id])
        if (!row) throw inboxError('inbox-not-found', 404)
        if (row.revision !== action.revision || row.status !== 'pending' || row.delivery !== 'queue') throw inboxError('inbox-stale')
        const target = chain(tx, sessionId, row.inbox_id)
        if (target.paused === 'exit-unconfirmed' && action.action !== 'withdraw') throw inboxError('inbox-exit-unconfirmed')
        if (action.action === 'withdraw') {
          release(tx, row, images, files)
          tx.execute("UPDATE harness_inbox_messages SET status='withdrawn',revision=revision+1 WHERE id=?", [row.id])
        } else if (action.action === 'edit') {
          const edited = validateInboxInput({ ...original(row), input: action.input! })
          tx.execute('UPDATE harness_inbox_messages SET input=?,revision=revision+1 WHERE id=?', [edited.input, row.id])
        } else {
          const refs = original(row)
          if (refs.images?.length || refs.files?.length) throw inboxError('inbox-text-only')
          requireSteerTarget(tx, target, action.runId!)
          validateInboxInput({ delivery: 'steer', runId: action.runId, input: row.input, idempotencyKey: row.id })
          tx.execute(`UPDATE harness_inbox_messages SET delivery='steer',run_id=?,model_id=NULL,revision=revision+1,
            sequence=(SELECT MAX(sequence)+1 FROM harness_inbox_messages WHERE inbox_id=?) WHERE id=?`, [action.runId!, target.id, row.id])
        }
        const paused = target.paused === 'exit-unconfirmed' || head(tx, target.id) ? target.paused : null
        tx.execute('UPDATE harness_run_inboxes SET paused=?,revision=revision+1 WHERE id=?', [paused, target.id])
        return snapshot(tx, sessionId)
      })
    },
    ready: () => db.read(reader => reader.all<Chain>(`SELECT id,previous_run_id FROM harness_run_inboxes i
      WHERE active_run_id IS NULL AND paused IS NULL AND EXISTS (SELECT 1 FROM harness_inbox_messages m
        WHERE m.inbox_id=i.id AND m.delivery='queue' AND m.status='pending')
      AND NOT EXISTS (SELECT 1 FROM harness_inbox_messages m WHERE m.inbox_id=i.id AND m.delivery='queue' AND m.status='preparing')
      ORDER BY i.rowid`).map(row => ({ id: row.id, previousRunId: row.previous_run_id ?? undefined }))),
    failedExit: ({ id, previousRunId }) => db.transaction(tx => {
      if (!previousRunId) return
      const target = tx.get<Chain>(`SELECT * FROM harness_run_inboxes WHERE id=? AND previous_run_id=?
        AND active_run_id IS NULL AND paused IS NULL`, [id, previousRunId])
      if (!target || head(tx, id)?.status !== 'pending') return
      tx.execute("UPDATE harness_run_inboxes SET paused='exit-unconfirmed',revision=revision+1 WHERE id=?", [id])
      return target.session_id
    }),
    claim: (id, previous) => db.transaction(tx => {
      const target = tx.get<Chain>('SELECT * FROM harness_run_inboxes WHERE id=?', [id])
      if (!target || target.paused || target.active_run_id || (target.previous_run_id ?? undefined) !== previous) return
      const row = head(tx, id)
      if (row?.status !== 'pending') return
      writable(tx, target.session_id)
      tx.execute("UPDATE harness_inbox_messages SET status='preparing', revision=revision+1 WHERE id=?", [row.id])
      tx.execute('UPDATE harness_run_inboxes SET revision=revision+1 WHERE id=?', [id])
      return claimFor({ ...row, revision: row.revision + 1 }, target)
    }),
    block: (claim, reason) => db.transaction(tx => {
      const row = head(tx, claim.inboxId)
      if (row?.status !== 'preparing' || row.id !== claim.messageId || row.revision !== claim.revision) return
      pause(tx, row, /^[a-z][a-z0-9-]{0,95}$/.test(reason) ? reason : 'preparation-failed')
    }),
    recover: () => db.transaction(tx => {
      // Preparation can already have called the summarizer. Do not replay an uncertain attempt.
      for (const row of tx.all<Message>("SELECT * FROM harness_inbox_messages WHERE delivery='queue' AND status='preparing'")) {
        pause(tx, row, 'preparation-interrupted')
      }
    }),
  }
}
