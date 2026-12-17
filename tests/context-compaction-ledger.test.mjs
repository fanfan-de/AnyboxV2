import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { createImageAssetsComponent } from '../packages/app-harness/dist/core/image/component.js'
import { createProjectComponent } from '../packages/app-harness/dist/core/project/component.js'
import { createProjectFilesComponent } from '../packages/app-harness/dist/core/project-files/component.js'
import { createSessionComponent } from '../packages/app-harness/dist/core/session/component.js'
import { applicationSpan, nativeSpan, summaryEvent, maxSummaryBytes, currentSummaryVersion } from '../packages/app-harness/dist/core/session/history-boundary.js'
import { installComputerServices, installComputerWorkerStub } from './helpers/computer-services.mjs'
import { ids, modelSnapshot } from './helpers/controlled-models.mjs'
import { nativeRegistration } from './helpers/native-records.mjs'

const agents = [{ id: 'assistant', modelId: 'default', instructions: 'Fixed' }]
const responsesSnapshot = { ...modelSnapshot('responses-model'), protocolId: 'responses', parameters: { protocolId: 'responses', formatVersion: 1, value: {} } }

async function open(directory) {
  const root = new Context(), inputs = { now: () => 'now', newId: ids() }
  await root.installComponent(createLocalSqliteComponent(join(directory, 'state.sqlite')))
  await root.installComponent(createImageAssetsComponent({ directory: join(directory, 'images') }))
  await installComputerWorkerStub(root)
  await root.installComponent(createProjectComponent(inputs))
  await root.installComponent(createProjectFilesComponent(inputs))
  await installComputerServices(root, inputs)
  let fiber = root.installComponent(createSessionComponent(inputs, agents)); await fiber
  const restart = async () => { await fiber.dispose(); fiber = root.installComponent(createSessionComponent(inputs, agents)); await fiber }
  return { root, restart, get sessions() { return root.get('harness.sessions') }, get records() { return root.get('harness.session-runs') }, db: root.get('local-storage') }
}

async function fixture(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-compaction-ledger-')))
  const f = await open(directory)
  t.after(async () => { try { await f.root.fiber.dispose() } finally { rmSync(directory, { recursive: true, force: true }) } })
  const project = await f.root.get('harness.projects').openProject(directory)
  const session = await f.sessions.createSession(project.id, 'assistant')
  return { ...f, get sessions() { return f.sessions }, get records() { return f.records }, project, session, directory }
}

function exchange(id, snapshot, input, output) {
  const request = { id: `${id}:request`, exchangeId: `${id}:exchange`, kind: 'request', formatVersion: 1,
    payload: snapshot.protocolId === 'responses' ? { input: [{ role: 'user', content: input }] } : { messages: [{ role: 'user', content: input }] } }
  const response = { id: `${id}:response`, exchangeId: `${id}:exchange`, kind: 'response', formatVersion: 1,
    payload: snapshot.protocolId === 'responses' ? { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: output }] }] }
      : { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: output } }] } }
  return { request, response }
}
async function accept(f, id, parentNodeId, { snapshot = modelSnapshot(), sessionId = f.session.id, ...native } = {}) {
  const input = { sessionId, parentNodeId, input: `question ${id}`, idempotencyKey: id, ...(snapshot.modelId === 'default' ? {} : { modelId: snapshot.modelId }) }
  const parentRef = parentNodeId === null ? null : await f.records.getCompletedContextRef(sessionId, parentNodeId)
  const initialization = await f.records.loadNativeInitialization(sessionId)
  return f.records.registerRun(id, input, 'now', [], snapshot, { ...nativeRegistration(input, snapshot, [], parentRef, initialization), ...native })
}
/** One completed turn; `compactionId` makes it a boundary Run and `applicationPrefix` alone a model switch. */
async function turn(f, id, parentNodeId, options = {}) {
  const snapshot = options.snapshot ?? modelSnapshot()
  await accept(f, id, parentNodeId, { ...options, ...(options.compactionId ? { applicationPrefix: true } : {}) })
  const { request, response } = exchange(id, snapshot, `question ${id}`, `answer ${id}`)
  return f.records.settleRun(id, { kind: 'completed', output: `answer ${id}`, resultRecordIds: [response.id], records: [request, response],
    checkpoint: { protocolId: snapshot.protocolId, recordFormatVersion: 1, modelSnapshot: snapshot } }, 'now')
}
async function compact(f, node, summary, extra = {}) {
  const id = extra.id ?? `compaction:${node}`
  const coveredContextRef = extra.coveredContextRef ?? await f.records.getCompletedContextRef(extra.sessionId ?? f.session.id, node)
  return f.records.saveContextCompaction({ id, sessionId: f.session.id, coveredNodeId: node, coveredContextRef, summary, instructionVersion: currentSummaryVersion,
    modelId: 'default', modelRevision: 1, protocolId: 'chat-completions', tokensBefore: 9_000, tokensAfter: 40, createdAt: 'now', ...extra, id })
}
const user = text => ({ role: 'user', parts: [{ type: 'text', text }] })
const assistant = text => ({ role: 'assistant', parts: [{ type: 'text', text }] })
const turnEvents = id => [user(`question ${id}`), assistant(`answer ${id}`)]
const summary = text => summaryEvent(text, currentSummaryVersion)

test('the span rules pick the latest boundary and never reach behind a summary', () => {
  const plain = (name, parentContextRef = `${name}-parent`) => ({ name, applicationPrefix: false, parentContextRef })
  const switched = name => ({ ...plain(name), applicationPrefix: true })
  const compacted = (name, id) => ({ ...switched(name), compactionId: id })
  const names = span => span && { ...(span.compaction ? { compaction: span.compaction } : {}), steps: span.steps.map(step => step.name) }
  const path = [plain('a', null), plain('b'), compacted('c', 'first'), plain('d'), switched('e'), plain('f'), compacted('g', 'second'), plain('h')]

  assert.deepEqual(names(applicationSpan(path.slice(0, 2))), { steps: ['a', 'b'] })
  assert.deepEqual(names(applicationSpan(path.slice(0, 4))), { compaction: { id: 'first', coveredContextRef: 'c-parent' }, steps: ['c', 'd'] })
  assert.deepEqual(names(applicationSpan(path)), { compaction: { id: 'second', coveredContextRef: 'g-parent' }, steps: ['g', 'h'] })

  const native = steps => { const span = nativeSpan(steps); return { prefix: names(span.prefix), steps: span.steps.map(step => step.name) } }
  assert.deepEqual(native(path.slice(0, 2)), { prefix: undefined, steps: ['a', 'b'] })
  assert.deepEqual(native(path.slice(0, 4)), { prefix: { compaction: { id: 'first', coveredContextRef: 'c-parent' }, steps: [] }, steps: ['c', 'd'] })
  // A model switch after a compaction translates the summary and what followed it, not the turns the summary replaced.
  assert.deepEqual(native(path.slice(0, 6)), { prefix: { compaction: { id: 'first', coveredContextRef: 'c-parent' }, steps: ['c', 'd'] }, steps: ['e', 'f'] })
  assert.deepEqual(native(path), { prefix: { compaction: { id: 'second', coveredContextRef: 'g-parent' }, steps: [] }, steps: ['g', 'h'] })

  assert.throws(() => applicationSpan([{ applicationPrefix: false, compactionId: 'x', parentContextRef: 'p' }]), { code: 'invalid-history' })
  assert.throws(() => applicationSpan([{ applicationPrefix: true, compactionId: 'x', parentContextRef: null }]), { code: 'invalid-history' })
})

test('a summary message is one framed user text and rejects empty, oversized or unversioned content', () => {
  const event = summary('The user asked for a migration plan.')
  assert.equal(event.role, 'user')
  assert.equal(event.parts.length, 1)
  assert.match(event.parts[0].text, /<conversation-summary>\nThe user asked for a migration plan\.\n<\/conversation-summary>/)
  assert.ok(Object.isFrozen(event))
  for (const text of ['', ' \n\t', 5, 'x'.repeat(maxSummaryBytes + 1), '文'.repeat(Math.ceil(maxSummaryBytes / 3) + 1)]) {
    assert.throws(() => summaryEvent(text, currentSummaryVersion), { code: 'invalid-history' })
  }
  assert.throws(() => summaryEvent('valid', 0), { code: 'invalid-history' })
  assert.throws(() => summaryEvent('valid', 99), { code: 'invalid-history' })
})

test('only one completed summary is kept per node and it is immutable', async t => {
  const f = await fixture(t), a = await turn(f, 'a', null), b = await turn(f, 'b', a.resultNodeId)
  assert.equal(await f.sessions.findContextCompaction(f.session.id, b.resultNodeId), undefined)
  const first = await compact(f, b.resultNodeId, 'First summary')
  assert.equal(first.created, true)
  assert.deepEqual(first.compaction, { id: `compaction:${b.resultNodeId}`, sessionId: f.session.id, coveredNodeId: b.resultNodeId,
    coveredContextRef: await f.records.getCompletedContextRef(f.session.id, b.resultNodeId), summary: 'First summary', instructionVersion: 1,
    modelId: 'default', modelRevision: 1, protocolId: 'chat-completions', tokensBefore: 9_000, tokensAfter: 40, createdAt: 'now' })
  const second = await compact(f, b.resultNodeId, 'Concurrent summary', { id: 'late' })
  assert.equal(second.created, false)
  assert.deepEqual(second.compaction, first.compaction)
  assert.deepEqual(await f.sessions.findContextCompaction(f.session.id, b.resultNodeId), first.compaction)
  assert.deepEqual(await f.sessions.getContextCompaction(f.session.id, first.compaction.id), first.compaction)
  assert.equal(await f.sessions.getContextCompaction(f.session.id, 'late'), undefined)
  await assert.rejects(f.db.transaction(tx => tx.execute("UPDATE harness_context_compactions SET summary = 'rewritten'")), { code: 'operation-failed' })
  await assert.rejects(f.db.transaction(tx => tx.execute('DELETE FROM harness_context_compactions')), { code: 'operation-failed' })

  const other = await f.sessions.createSession(f.project.id, 'assistant')
  assert.equal(await f.sessions.findContextCompaction(other.id, b.resultNodeId), undefined)
  assert.equal(await f.sessions.getContextCompaction(other.id, first.compaction.id), undefined)
  await assert.rejects(f.sessions.findContextCompaction('missing', b.resultNodeId), /unknown session/)
})

test('a summary is refused for an archived session, an unknown node, another context or invalid content', async t => {
  const f = await fixture(t), a = await turn(f, 'a', null), b = await turn(f, 'b', a.resultNodeId)
  await assert.rejects(compact(f, 'missing-node', 'Summary', { coveredContextRef: 'missing' }), { code: 'node-not-found' })
  await assert.rejects(compact(f, b.resultNodeId, 'Summary', { coveredContextRef: await f.records.getCompletedContextRef(f.session.id, a.resultNodeId) }), { code: 'invalid-history' })
  for (const invalid of [{ summary: ' ' }, { summary: 'x'.repeat(maxSummaryBytes + 1) }, { instructionVersion: 99 }, { tokensAfter: -1 }, { tokensBefore: 1.5 }, { modelId: '' }]) {
    await assert.rejects(compact(f, b.resultNodeId, 'Summary', invalid), { code: 'invalid-history' })
  }
  const other = await f.sessions.createSession(f.project.id, 'assistant')
  await assert.rejects(compact(f, b.resultNodeId, 'Summary', { sessionId: other.id, coveredContextRef: 'unused' }), { code: 'node-not-found' })
  await f.sessions.archiveSession(f.session.id)
  await assert.rejects(compact(f, b.resultNodeId, 'Finished after archival'), { code: 'session-archived' })
  assert.deepEqual(await f.db.read(reader => reader.all('SELECT id FROM harness_context_compactions')), [])
  await f.sessions.restoreSession(f.session.id)
  assert.equal((await compact(f, b.resultNodeId, 'After restore')).created, true)
})

test('the acceptance transaction admits a summary only on the node and context it covers', async t => {
  const f = await fixture(t), a = await turn(f, 'a', null), b = await turn(f, 'b', a.resultNodeId)
  const { compaction } = await compact(f, b.resultNodeId, 'Summary of a and b')
  const other = await f.sessions.createSession(f.project.id, 'assistant')
  const elsewhere = await turn(f, 'elsewhere', null, { sessionId: other.id })

  await assert.rejects(accept(f, 'no-prefix', b.resultNodeId, { compactionId: compaction.id }), { code: 'invalid-history' })
  await assert.rejects(accept(f, 'wrong-parent', a.resultNodeId, { compactionId: compaction.id, applicationPrefix: true }), { code: 'invalid-history' })
  await assert.rejects(accept(f, 'unknown', b.resultNodeId, { compactionId: 'missing', applicationPrefix: true }), { code: 'invalid-history' })
  await assert.rejects(accept(f, 'other-session', elsewhere.resultNodeId, { sessionId: other.id, compactionId: compaction.id, applicationPrefix: true }), { code: 'invalid-history' })
  await assert.rejects(accept(f, 'empty', b.resultNodeId, { compactionId: '', applicationPrefix: true }), { code: 'invalid-history' })
  assert.equal((await f.sessions.listRuns(f.session.id)).length, 2, 'a refused summary accepts nothing')

  const accepted = await accept(f, 'boundary', b.resultNodeId, { compactionId: compaction.id, applicationPrefix: true })
  assert.equal(accepted.run.compactionId, compaction.id)
  assert.equal((await f.sessions.getRun('boundary')).compactionId, compaction.id)
  assert.equal((await f.sessions.getRun('a')).compactionId, undefined)
  await assert.rejects(f.db.transaction(tx => tx.execute("UPDATE harness_runs SET compaction_id = NULL WHERE id = 'boundary'")), { code: 'operation-failed' })
  await assert.rejects(f.db.transaction(tx => tx.execute("UPDATE harness_runs SET compaction_id = ? WHERE id = 'a'", [compaction.id])), { code: 'operation-failed' })
})

test('a boundary Run starts from the summary alone, and its descendants continue natively from it', async t => {
  const f = await fixture(t), a = await turn(f, 'a', null), b = await turn(f, 'b', a.resultNodeId)
  const full = await f.records.loadApplicationHistory(f.session.id, b.resultNodeId)
  assert.deepEqual(full.events, [...turnEvents('a'), ...turnEvents('b')])
  const { compaction } = await compact(f, b.resultNodeId, 'Summary of a and b')
  // The summary changes what a new Run loads, never what the parent path itself reports.
  assert.deepEqual(await f.records.loadApplicationHistory(f.session.id, b.resultNodeId), full)
  assert.deepEqual((await f.records.loadNativeHistory(f.session.id, b.resultNodeId)).records.map(record => record.id),
    ['a:request', 'a:response', 'b:request', 'b:response'])

  const prefix = await f.records.loadApplicationHistory(f.session.id, b.resultNodeId, compaction.id)
  assert.equal(prefix.contextRef, full.contextRef)
  assert.deepEqual(prefix.events, [summary('Summary of a and b')])
  assert.equal(prefix.modelSnapshots.length, 2, 'ancestor provider scopes still apply to a summary derived from them')
  await assert.rejects(f.records.loadApplicationHistory(f.session.id, a.resultNodeId, compaction.id), { code: 'invalid-history' })
  await assert.rejects(f.records.loadApplicationHistory(f.session.id, b.resultNodeId, 'missing'), { code: 'invalid-history' })

  const c = await turn(f, 'c', b.resultNodeId, { compactionId: compaction.id })
  const afterBoundary = await f.records.loadNativeHistory(f.session.id, c.resultNodeId)
  assert.deepEqual(afterBoundary.applicationPrefix, [summary('Summary of a and b')])
  assert.deepEqual(afterBoundary.records.map(record => record.id), ['c:request', 'c:response'])
  const d = await turn(f, 'd', c.resultNodeId)
  const descendant = await f.records.loadNativeHistory(f.session.id, d.resultNodeId)
  assert.deepEqual(descendant.applicationPrefix, [summary('Summary of a and b')])
  assert.deepEqual(descendant.records.map(record => record.id), ['c:request', 'c:response', 'd:request', 'd:response'])

  // Earlier nodes and sibling branches keep their complete history.
  const earlier = await f.records.loadNativeHistory(f.session.id, a.resultNodeId)
  assert.equal(earlier.applicationPrefix, undefined)
  assert.deepEqual(earlier.records.map(record => record.id), ['a:request', 'a:response'])
  const sibling = await turn(f, 'sibling', a.resultNodeId)
  assert.deepEqual((await f.records.loadApplicationHistory(f.session.id, sibling.resultNodeId)).events, [...turnEvents('a'), ...turnEvents('sibling')])
  // A parallel Run on the compacted node may still be accepted on its full history.
  const uncompacted = await turn(f, 'uncompacted', b.resultNodeId)
  assert.deepEqual((await f.records.loadNativeHistory(f.session.id, uncompacted.resultNodeId)).records.length, 6)
  assert.deepEqual((await f.sessions.getNodePath(f.session.id, d.resultNodeId)).map(node => node.input),
    ['question a', 'question b', 'question c', 'question d'], 'every turn stays visible')
})

test('switching protocol after a compaction assembles from the summary, and a nested compaction replaces it', async t => {
  const f = await fixture(t), a = await turn(f, 'a', null), b = await turn(f, 'b', a.resultNodeId)
  const first = (await compact(f, b.resultNodeId, 'First summary')).compaction
  const c = await turn(f, 'c', b.resultNodeId, { compactionId: first.id }), d = await turn(f, 'd', c.resultNodeId)

  const portable = await f.records.loadApplicationHistory(f.session.id, d.resultNodeId)
  assert.deepEqual(portable.events, [summary('First summary'), ...turnEvents('c'), ...turnEvents('d')])
  assert.equal(portable.modelSnapshots.length, 4)
  const source = await f.records.loadCompactionSource(f.session.id, d.resultNodeId)
  assert.deepEqual(source, { contextRef: portable.contextRef, priorSummary: 'First summary', events: [...turnEvents('c'), ...turnEvents('d')], modelSnapshots: portable.modelSnapshots })
  assert.deepEqual(await f.records.loadCompactionSource(f.session.id, b.resultNodeId),
    { contextRef: first.coveredContextRef, events: [...turnEvents('a'), ...turnEvents('b')], modelSnapshots: portable.modelSnapshots.slice(0, 2) })

  // A model switch records its own boundary without a summary; its prefix is the compacted timeline.
  const e = await turn(f, 'e', d.resultNodeId, { snapshot: responsesSnapshot, applicationPrefix: true })
  const switched = await f.records.loadNativeHistory(f.session.id, e.resultNodeId)
  assert.deepEqual(switched.applicationPrefix, portable.events)
  assert.deepEqual(switched.records.map(record => record.id), ['e:request', 'e:response'])
  assert.equal(switched.binding.protocolId, 'responses')
  assert.deepEqual((await f.records.loadApplicationHistory(f.session.id, e.resultNodeId)).events, [...portable.events, ...turnEvents('e')])

  const second = (await compact(f, e.resultNodeId, 'Second summary', { protocolId: 'responses', modelId: 'responses-model' })).compaction
  const g = await turn(f, 'g', e.resultNodeId, { snapshot: responsesSnapshot, compactionId: second.id })
  const nested = await f.records.loadNativeHistory(f.session.id, g.resultNodeId)
  assert.deepEqual(nested.applicationPrefix, [summary('Second summary')])
  assert.deepEqual(nested.records.map(record => record.id), ['g:request', 'g:response'])
  assert.deepEqual((await f.records.loadApplicationHistory(f.session.id, g.resultNodeId)).events, [summary('Second summary'), ...turnEvents('g')])
  assert.deepEqual(await f.records.loadCompactionSource(f.session.id, g.resultNodeId).then(value => [value.priorSummary, value.events]), ['Second summary', turnEvents('g')])
  // The node before the second boundary still resolves through the first one.
  assert.deepEqual((await f.records.loadNativeHistory(f.session.id, d.resultNodeId)).applicationPrefix, [summary('First summary')])
})

test('takeover of a boundary Run recovers the same summary prefix', async t => {
  const f = await fixture(t), a = await turn(f, 'a', null)
  const { compaction } = await compact(f, a.resultNodeId, 'Summary of a')
  await accept(f, 'boundary', a.resultNodeId, { compactionId: compaction.id, applicationPrefix: true, estimatedInputTokens: 61 })
  const { request, response } = exchange('boundary', modelSnapshot(), 'question boundary', 'answer boundary')
  await f.records.startOperation('boundary', { id: request.exchangeId, kind: 'model', intent: {}, records: [request] }, 'now', 1)
  await f.records.observeOperation('boundary', request.exchangeId, { kind: 'value', records: [request, response],
    protocolCursor: { schemaVersion: 1, protocolId: 'chat-completions', exchangeId: request.exchangeId } }, 'now', 1)
  const expected = (await f.records.loadApplicationHistory(f.session.id, a.resultNodeId, compaction.id)).events

  await f.restart()
  assert.equal((await f.records.listRunResumes()).length, 1)
  const resumed = await f.records.claimRunResume('boundary', 1, 'takeover')
  assert.deepEqual(resumed.applicationPrefix, expected)
  assert.deepEqual(resumed.applicationPrefix, [summary('Summary of a')])
  assert.equal(resumed.history, undefined)
  assert.equal(resumed.run.compactionId, compaction.id)
  assert.equal(resumed.run.estimatedInputTokens, 61)
  const completed = await f.records.settleRun('boundary', { kind: 'completed', output: 'answer boundary', resultRecordIds: [response.id],
    checkpoint: { protocolId: 'chat-completions', recordFormatVersion: 1, modelSnapshot: modelSnapshot() } }, 'now', 2)
  assert.deepEqual((await f.records.loadNativeHistory(f.session.id, completed.resultNodeId)).applicationPrefix, expected)
})

test('a v15 database gains only the compaction table and column; existing rows and reads are unchanged', async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-compaction-migration-')))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  let f = await open(directory)
  const project = await f.root.get('harness.projects').openProject(directory)
  f.session = await f.sessions.createSession(project.id, 'assistant')
  const a = await turn(f, 'a', null), b = await turn(f, 'b', a.resultNodeId)
  const c = await turn(f, 'c', b.resultNodeId, { snapshot: responsesSnapshot, applicationPrefix: true })
  await accept(f, 'failed', c.resultNodeId, { snapshot: responsesSnapshot })
  await f.records.settleRun('failed', { kind: 'failed', category: 'provider-failure', error: 'failed' }, 'now')
  const sessionId = f.session.id
  const read = async g => ({
    session: await g.sessions.getSession(sessionId), runs: await g.sessions.listRuns(sessionId),
    path: await g.sessions.getNodePath(sessionId, c.resultNodeId), events: await g.sessions.getRunEvents('c'),
    native: await g.records.loadNativeHistory(sessionId, c.resultNodeId), portable: await g.records.loadApplicationHistory(sessionId, c.resultNodeId),
    earlier: await g.records.loadNativeHistory(sessionId, b.resultNodeId),
  })
  const before = await read(f)
  await f.root.fiber.dispose()

  // Reverse the additive v16 objects to obtain the schema v15 left on disk.
  const raw = new DatabaseSync(join(directory, 'state.sqlite'))
  for (const trigger of ['harness_runs_compaction_immutable', 'harness_context_compactions_immutable', 'harness_context_compactions_retained']) raw.exec(`DROP TRIGGER ${trigger}`)
  raw.exec('ALTER TABLE harness_runs DROP COLUMN compaction_id')
  raw.exec('DROP TABLE harness_context_compactions')
  raw.exec("UPDATE schema_migrations SET version = 15 WHERE domain = 'run-state'")
  assert.equal(raw.prepare('PRAGMA table_info(harness_runs)').all().some(column => column.name === 'compaction_id'), false)
  const oldRuns = raw.prepare('SELECT * FROM harness_runs ORDER BY rowid').all()
  raw.close()

  f = await open(directory)
  t.after(() => f.root.fiber.dispose())
  assert.equal((await f.db.read(reader => reader.get("SELECT version FROM schema_migrations WHERE domain = 'run-state'"))).version, 16)
  assert.deepEqual(await read(f), before)
  const migrated = await f.db.read(reader => reader.all('SELECT * FROM harness_runs ORDER BY rowid'))
  assert.deepEqual(migrated.map(({ compaction_id: _added, ...row }) => row), oldRuns.map(row => ({ ...row })))
  assert.ok(migrated.every(row => row.compaction_id === null))
  assert.deepEqual(await f.db.read(reader => reader.all('SELECT * FROM harness_context_compactions')), [])
  // The migrated ledger accepts a summary and a boundary Run on old history.
  f.session = before.session
  const { compaction } = await compact(f, c.resultNodeId, 'Summary of migrated history', { protocolId: 'responses', modelId: 'responses-model' })
  const boundary = await turn(f, 'boundary', c.resultNodeId, { snapshot: responsesSnapshot, compactionId: compaction.id })
  assert.deepEqual((await f.records.loadNativeHistory(sessionId, boundary.resultNodeId)).applicationPrefix, [summary('Summary of migrated history')])
})
