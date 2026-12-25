import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { nativeHarness } from './helpers/native-harness.mjs'
import { completedOutcome, registerNativeRun, sessionInitialization } from './helpers/native-records.mjs'
import { deferred } from './helpers/controlled-models.mjs'

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-content-index-'))
  const f = await nativeHarness(directory, {})
  t.after(async () => { try { await f.close() } finally { rmSync(directory, { recursive: true, force: true }) } })
  const session = await f.createSession()
  const db = f.root.get('local-storage'), runs = f.root.get('harness.session-runs')
  return {
    db, runs, api: f.harness,
    async register(id) {
      await registerNativeRun(runs, id, { sessionId: session.id, input: id, parentNodeId: null, idempotencyKey: id },
        'now', [], undefined, sessionInitialization(session), {
          access: { agentId: session.agentId, functions: [] }, selectionVersion: session.environmentSelection.version,
        })
    },
    stored() { return db.read(reader => reader.all('SELECT * FROM harness_run_content_index ORDER BY record_seq')) },
  }
}

async function readIndex(f, run, signal) {
  const { read, transaction } = f.db, statements = []
  f.db.read = (work, abort) => read(reader => work(Object.fromEntries(['get', 'all'].map(method =>
    [method, (sql, args) => { statements.push(sql); return reader[method](sql, args) }]))), abort)
  f.db.transaction = () => assert.fail('index reads must not start write transactions')
  try {
    return await f.api.getRunContentIndex(run.id, run.revision, signal)
  } finally {
    Object.assign(f.db, { read, transaction })
    assert.ok(statements.length > 0)
    assert.doesNotMatch(statements.join('\n'), /payload_json|select\s+\*/i)
  }
}

function response(id) {
  return { id: 'record-' + id, exchangeId: 'exchange-' + id, kind: 'response', formatVersion: 1,
    payload: { choices: [{ index: 0, finish_reason: 'tool_calls', message: {
      role: 'assistant', content: '', reasoning_content: 'private-reasoning', tool_calls: [
        { id: 'tool-' + id, type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"private-args"}' } },
      ],
    } }] } }
}

test('index follows observations, ignores idempotent replays and identifies results only after settlement', async t => {
  const f = await fixture(t), id = 'active', step = response('step'), final = completedOutcome(id, 'private-answer')
  await f.register(id)
  await f.runs.startOperation(id, { id: step.exchangeId, kind: 'model', intent: {} }, 'now')
  await f.runs.observeOperation(id, step.exchangeId, { kind: 'value', records: [step] }, 'now')
  const live = await f.api.getRun(id)
  assert.equal((await f.stored()).length, 1)
  const first = await f.api.getRunContentIndex(id, live.revision)
  assert.deepEqual(first[0].content.blocks.map(item => item.kind), ['reasoning', 'hidden', 'tools'])
  assert.equal(first[0].result, false)
  assert.equal(first[0].content.blocks[2].requestId, 'tool-step')
  const proposed = { ...final, records: [step, ...final.records] }
  await f.runs.saveRunResume(id, 1, { stage: 'settling', settlement: proposed }, 'now')
  assert.deepEqual((await f.api.getRunContentIndex(id, live.revision)).map(item => item.result), [false, false])
  const done = await f.runs.settleRun(id, proposed, 'now')
  assert.equal(await f.api.getRunContentIndex(id, live.revision), undefined)
  assert.equal(await f.api.getRunContentIndex('missing', done.revision), undefined)
  const index = await f.api.getRunContentIndex(id, done.revision)
  assert.deepEqual(index.map(item => item.result), [false, true])
  assert.deepEqual(index.map(item => item.seq), (await f.db.read(r => r.all(
    "SELECT seq FROM harness_native_records WHERE run_id = ? AND kind = 'response' ORDER BY seq", [id]))).map(r => r.seq))
  const stored = await f.stored()
  assert.equal(stored.length, 2)
  assert.doesNotMatch(JSON.stringify(stored), /private-|arguments|payload_json/)
})

test('a 1,000-call index read is cancellable, read-only and independent of native payloads', async t => {
  const f = await fixture(t), id = 'long', final = completedOutcome(id, 'answer')
  await f.register(id)
  const done = await f.runs.settleRun(id, { ...final, records: [
    ...Array.from({ length: 1_000 }, (_, i) => response(i)), ...final.records,
  ] }, 'now')
  const index = await readIndex(f, done)
  assert.equal(index.length, 1_001)
  assert.equal(index[999].exchangeId, 'exchange-999')
  const abort = new AbortController()
  const pending = readIndex(f, done, abort.signal)
  setImmediate(() => abort.abort())
  await assert.rejects(pending, { name: 'AbortError' })
  assert.deepEqual(await readIndex(f, done), index)
  assert.equal((await f.stored()).length, index.length)
})

test('an invalid or missing middle entry invalidates the entire overview without rewriting any data', async t => {
  const f = await fixture(t), id = 'incomplete', final = completedOutcome(id, 'answer')
  await f.register(id)
  const diagnostic = { ...response('diagnostic'), kind: 'diagnostic' }
  const done = await f.runs.settleRun(id, { ...final, records: [
    response('first'), diagnostic, ...final.records,
  ] }, 'now')
  const original = await f.api.getRunRecords(id)
  const [, middle] = await readIndex(f, done)
  assert.equal(middle.content.boundary, true)
  for (const value of ['bad', JSON.stringify({ ...middle.content, boundary: false }), null]) {
    await f.db.transaction(tx => value === null
      ? tx.execute('DELETE FROM harness_run_content_index WHERE record_seq = ?', [middle.seq])
      : tx.execute('UPDATE harness_run_content_index SET content_json = ? WHERE record_seq = ?', [value, middle.seq]))
    const before = await f.stored()
    assert.equal(await readIndex(f, done), undefined)
    assert.deepEqual(await f.stored(), before)
  }
  assert.deepEqual(await f.api.getRunRecords(id), original)
})

test('native rollback removes the index, while an index statement failure leaves the native receipt intact', async t => {
  const f = await fixture(t), id = 'rollback', final = completedOutcome(id, 'answer')
  await f.register(id)
  await assert.rejects(f.runs.settleRun(id, { ...final, resultRecordIds: ['missing'] }, 'now'), { code: 'invalid-history' })
  assert.deepEqual(await f.stored(), [])
  assert.deepEqual(await f.api.getRunRecords(id), [])
  await f.db.transaction(tx => tx.execute(`CREATE TRIGGER no_index BEFORE INSERT ON harness_run_content_index
    BEGIN SELECT RAISE(ABORT, 'index unavailable'); END`))
  const done = await f.runs.settleRun(id, final, 'now')
  assert.equal(done.status, 'completed')
  assert.equal((await f.api.getRunRecords(id)).length, 2)
  assert.deepEqual(await f.stored(), [])
  await f.db.transaction(tx => tx.execute('DROP TRIGGER no_index'))
  assert.equal(await readIndex(f, done), undefined)
  assert.deepEqual(await f.stored(), [])
  await f.register('next')
  const next = await f.runs.settleRun('next', completedOutcome('next', 'answer'), 'now')
  assert.equal((await readIndex(f, next))[0].result, true)
  assert.equal((await f.stored()).length, 1)
})

test('a settlement proposal appending records without a new revision invalidates a read in progress', async t => {
  const f = await fixture(t), id = 'changing', final = completedOutcome(id, 'answer')
  await f.register(id)
  const before = await f.api.getRun(id)
  const propose = records => f.runs.saveRunResume(id, 1, { stage: 'settling', settlement: { ...final, records } }, 'now')
  await propose(Array.from({ length: 70 }, (_, i) => response(i)))
  const read = f.db.read
  f.db.read = async (work, signal) => {
    f.db.read = read
    const batch = await read(work, signal)
    await propose(final.records)
    return batch
  }
  assert.equal(await f.api.getRunContentIndex(id, before.revision), undefined)
  assert.equal((await f.api.getRunContentIndex(id, before.revision)).length, 71)
})

test('Session shutdown cancels index work and joins the accepted read before releasing storage', async t => {
  const f = await fixture(t), id = 'close'
  await f.register(id)
  const done = await f.runs.settleRun(id, completedOutcome(id, 'answer'), 'now')
  const entered = deferred(), cancelled = deferred(), release = deferred()
  const read = f.db.read
  f.db.read = async (work, signal) => {
    f.db.read = read
    signal.addEventListener('abort', cancelled.resolve, { once: true })
    entered.resolve()
    await release.promise
    signal.throwIfAborted()
    return read(work, signal)
  }
  const pending = assert.rejects(f.api.getRunContentIndex(id, done.revision), { name: 'AbortError' })
  await entered.promise
  let closed = false
  const closing = f.api.close().then(() => { closed = true })
  await cancelled.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(closed, false)
  release.resolve()
  await Promise.all([closing, pending])
})
