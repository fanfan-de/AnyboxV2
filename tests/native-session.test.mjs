import { installComputerServices, installComputerWorkerStub } from './helpers/computer-services.mjs'
import { createProjectFilesComponent } from '../packages/app-harness/dist/core/project-files/component.js'
import { createImageAssetsComponent } from '../packages/app-harness/dist/core/image/component.js'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@nya/core'
import { createTestHarnessServerCore } from './helpers/harness-server-core.mjs'
import { createSessionComponent } from '../packages/app-harness/dist/core/session/component.js'
import { createProjectComponent } from '../packages/app-harness/dist/core/project/component.js'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { controlledModels, modelSnapshot, ids } from './helpers/controlled-models.mjs'
import { nativeRegistration, registerNativeRun, completedOutcome } from './helpers/native-records.mjs'

const agents = [{ id: 'assistant', modelId: 'default', instructions: 'Root instruction' }]
async function host(t, executing = false) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-native-session-'))), root = new Context()
  const inputs = { now: () => 'now', newId: ids() }
  await root.installComponent(createLocalSqliteComponent(join(directory, 'state.sqlite')))
  await root.installComponent(createImageAssetsComponent({ directory: (join(directory, 'state.sqlite')) + ".images" }))
  let harness, llm, sessionFiber
  if (executing) {
    llm = controlledModels()
    await root.installComponent(llm.component())
    harness = await createTestHarnessServerCore(root, { agents })
  } else {
    await installComputerWorkerStub(root)
    await root.installComponent(createProjectComponent(inputs))
    await root.installComponent(createProjectFilesComponent(inputs))
    await installComputerServices(root, inputs)
    sessionFiber = root.installComponent(createSessionComponent(inputs, agents))
    await sessionFiber
  }
  const sessions = root.get('harness.sessions'), records = root.get('harness.session-runs'), db = root.get('local-storage')
  const project = await root.get('harness.projects').openProject(directory)
  const session = await sessions.createSession(project.id, 'assistant')
  t.after(async () => {
    for (const call of llm?.calls ?? []) { call.result.resolve('Cleanup'); call.done.resolve() }
    try { await root.fiber.dispose() } finally { rmSync(directory, { recursive: true, force: true }) }
  })
  return { directory, root, harness, llm, sessions, records, db, session, sessionFiber, inputs }
}
const input = (sessionId, id, parentNodeId = null) => ({ sessionId, input: id, parentNodeId, idempotencyKey: id })

// Count payloads crossing the storage boundary independently from their JS decoding cost.
async function measureReads(db, action) {
  const inputs = new Set(await db.read(reader => reader.all('SELECT native_input_json FROM harness_runs').map(row => row.native_input_json)))
  const { read, transaction } = db, parse = JSON.parse
  const stats = { queries: 0, nativeReads: 0, inputs: 0, parses: 0, columns: new Set() }
  const wrap = original => (work, signal) => original.call(db, reader => {
    const count = method => (sql, ...args) => {
      const result = reader[method](sql, ...args)
      stats.queries++
      if (/\bharness_native_records\b/i.test(sql)) stats.nativeReads++
      for (const row of method === 'all' ? result : result ? [result] : []) {
        if (row.native_input_json) stats.inputs++
        for (const column of Object.keys(row)) stats.columns.add(column)
      }
      return result
    }
    return work({ ...reader, get: count('get'), all: count('all') })
  }, signal)
  try {
    db.read = wrap(read)
    db.transaction = wrap(transaction)
    JSON.parse = (value, ...args) => {
      if (inputs.has(value)) stats.parses++
      return parse(value, ...args)
    }
    return { result: await action(), ...stats }
  } finally {
    db.read = read
    db.transaction = transaction
    JSON.parse = parse
  }
}

async function branchedRuns(t) {
  const f = await host(t)
  const register = (id, parent) => registerNativeRun(f.records, id, input(f.session.id, id, parent), 'same-time')
  await register('z-finished')
  const root = await f.records.settleRun('z-finished', completedOutcome('z-finished', 'root'), 'same-time')
  for (const id of ['c-child', 'b-root', 'a-root']) {
    await register(id, id === 'c-child' ? root.resultNodeId : null)
    const records = completedOutcome(id, 'saved response').records, { exchangeId } = records[0]
    await f.records.startOperation(id, { id: exchangeId, kind: 'model', intent: {}, records: [records[0]] }, 'now')
    await f.records.observeOperation(id, exchangeId, { kind: 'value', records,
      protocolCursor: { schemaVersion: 1, protocolId: 'chat-completions', exchangeId } }, 'now')
  }
  await register('d-pending')
  await f.records.requestCancellation('b-root', 'now')
  return { ...f, parent: root.resultNodeId }
}

test('Run filters select only the requested rows and decode each native input once', async t => {
  const { sessions, session, records, db, parent } = await branchedRuns(t)
  const other = await sessions.createSession(session.projectId, 'assistant')
  await registerNativeRun(records, 'other', input(other.id, 'other'), 'same-time')
  for (const [query, ids] of [
    [{ active: true, parentNodeId: null }, ['a-root', 'b-root', 'd-pending']],
    [{ active: true, parentNodeId: parent }, ['c-child']],
    [{ active: true, parentNodeId: 'missing' }, []],
    [{ active: true }, ['a-root', 'b-root', 'c-child', 'd-pending']],
    [{ parentNodeId: null }, ['a-root', 'b-root', 'd-pending', 'z-finished']],
    [undefined, ['a-root', 'b-root', 'c-child', 'd-pending', 'z-finished']],
  ]) {
    const { result, inputs, parses } = await measureReads(db, () => sessions.listRuns(session.id, query))
    assert.deepEqual(result.map(run => run.id), ids)
    assert.equal(inputs, ids.length)
    assert.equal(parses, ids.length)
    assert.ok(Object.isFrozen(result) && result.every(run => Object.isFrozen(run) && Object.isFrozen(run.files) && Object.isFrozen(run.images)))
    assert.deepEqual(result, await Promise.all(ids.map(id => sessions.getRun(id))))
  }
  assert.equal((await measureReads(db, () => sessions.getRun('a-root'))).parses, 1)
  assert.equal((await measureReads(db, () => sessions.getNode(session.id, parent))).parses, 1)
  await assert.rejects(sessions.listRuns('missing', { active: true }), /unknown session/)
  await db.transaction(tx => tx.execute(`INSERT INTO harness_runs
    (id, session_id, idempotency_key, input, status, created_at, updated_at, prompts_json, model_snapshot_json, history_kind,
      context_version, binding_json, native_input_json, initialization_id)
    SELECT 'bad', session_id, 'bad', input, 'failed', created_at, updated_at, prompts_json, model_snapshot_json, history_kind,
      context_version, binding_json, '{"schemaVersion":3,"images":[],"files":[{}]}', initialization_id
    FROM harness_runs WHERE id = 'z-finished'`))
  assert.equal((await sessions.listRuns(session.id, { active: true })).length, 4)
  await assert.rejects(sessions.listRuns(session.id), { code: 'invalid-history' })
})

test('summary pages seek within the Session without reading full inputs, outputs or execution snapshots', async t => {
  const { sessions, records, session, db, parent } = await branchedRuns(t)
  const other = await sessions.createSession(session.projectId, 'assistant')
  await registerNativeRun(records, 'other', input(other.id, 'other'), 'same-time')
  const long = '😀'.repeat(130) + 'private tail'
  await registerNativeRun(records, 'long', { ...input(session.id, 'long'), input: long }, 'same-time')
  const read = query => sessions.listRunSummaries(session.id, query)
  const first = await measureReads(db, () => read({ limit: 2 }))
  for (const column of ['input', 'native_input_json', 'output', 'model_snapshot_json', 'prompts_json', 'execution_json', 'unit_bindings_json']) {
    assert.ok(!first.columns.has(column), column)
  }
  assert.equal(first.nativeReads, 0)
  const next = await read({ cursor: first.result.nextCursor, limit: 2 })
  const last = await read({ cursor: next.nextCursor, limit: 2 })
  const all = [...first.result.runs, ...next.runs, ...last.runs]
  assert.deepEqual(all.map(run => run.id), ['a-root', 'b-root', 'c-child', 'd-pending', 'long', 'z-finished'])
  assert.equal(last.nextCursor, undefined)
  assert.equal(all[4].inputPreview, '😀'.repeat(119) + '…')
  assert.equal(all[5].resultNodeId, parent)
  assert.equal(all[2].history.parentNodeId, parent)
  assert.equal(all[1].status, 'cancelling')
  assert.ok(Object.isFrozen(last) && Object.isFrozen(last.runs) && all.every(Object.isFrozen))
  assert.deepEqual((await read({ active: true, parentNodeId: parent })).runs, [all[2]])
  assert.deepEqual((await read({ active: true, parentNodeId: null })).runs.map(run => run.id), ['a-root', 'b-root', 'd-pending', 'long'])
  await assert.rejects(read({ cursor: 'other' }), TypeError)
  await assert.rejects(read({ limit: 0 }), TypeError)
  await assert.rejects(sessions.listRunSummaries('missing'), /unknown session/)
  assert.equal((await sessions.getRun('long')).input, long)
})

test('a bounded path decodes only its suffix and listing children does not hydrate ancestors', async t => {
  const { sessions, records, session, db, parent } = await branchedRuns(t)
  let leaf = parent
  for (const id of ['middle', 'leaf']) {
    await registerNativeRun(records, id, input(session.id, id, leaf), 'now')
    leaf = (await records.settleRun(id, completedOutcome(id, id), 'done')).resultNodeId
  }
  const path = (id, limit) => sessions.getNodePath(session.id, id, limit)
  const suffix = await measureReads(db, () => path(leaf, 2))
  assert.equal(suffix.inputs, 2)
  assert.deepEqual(suffix.result.map(node => node.sourceRunId), ['middle', 'leaf'])
  assert.deepEqual([...await path(suffix.result[0].parentId, 2), ...suffix.result], await path(leaf))
  assert.deepEqual(await path(null, 1), [])
  const empty = await measureReads(db, () => sessions.listNodes(session.id, leaf))
  assert.equal(empty.inputs, 0)
  assert.ok(!empty.columns.has('output'))
  const other = await sessions.createSession(session.projectId, 'assistant')
  await assert.rejects(sessions.getNodePath(other.id, leaf, 1), { code: 'node-not-found' })
  await assert.rejects(sessions.listNodes(other.id, leaf), { code: 'node-not-found' })
  for (const limit of [0, 101, 1.5]) await assert.rejects(path(leaf, limit), TypeError)
})

test('recovery enumerates only identity and owner, rechecks before loading history and assembles it once', async t => {
  const { records, db } = await branchedRuns(t)
  const candidates = await measureReads(db, () => records.listRunResumes())
  assert.equal(candidates.nativeReads, 0)
  assert.equal(candidates.queries, 1)
  assert.equal(candidates.columns.size, 2)
  assert.deepEqual(candidates.result, ['a-root', 'b-root', 'c-child'].map(id => ({ id, runOwnerEpoch: 1 })))
  assert.ok(Object.isFrozen(candidates.result) && candidates.result.every(Object.isFrozen))
  const before = await records.loadRunResume('c-child')
  const claimed = await measureReads(db, () => records.claimRunResume('c-child', 1, 'takeover'))
  assert.equal(claimed.nativeReads, 2, 'one ancestor and one current record set')
  assert.equal(claimed.parses, 2)
  assert.deepEqual(claimed.result, { ...before, run: { ...before.run, updatedAt: 'takeover' },
    state: { ...before.state, runOwnerEpoch: 2, revision: before.state.revision + 1 } })
  await records.settleRun('a-root', { kind: 'failed', category: 'provider-failure', error: 'finished' }, 'now')
  for (const [id, code] of [['c-child', 'stale-run-owner'], ['a-root', 'run-not-resumable'], ['d-pending', 'run-not-resumable']]) {
    const refused = await measureReads(db, () => assert.rejects(records.claimRunResume(id, 1, 'late'), { code }))
    assert.equal(refused.nativeReads, 0)
    assert.equal(refused.parses, 0)
  }
  assert.equal((await records.claimRunResume('b-root', 1, 'takeover')).run.status, 'cancelling')
})

test('a conflicting Computer owner rolls back both the recovery version and the Run timestamp', async t => {
  const { records, db } = await branchedRuns(t)
  const before = await records.loadRunResume('c-child')
  await db.transaction(tx => tx.execute("INSERT INTO harness_computer_scopes (run_id, parent_run_id, owner_epoch) VALUES ('scope', 'c-child', 3)"))
  await assert.rejects(records.claimRunResume('c-child', 1, 'refused'), { code: 'computer-operation-owner' })
  assert.deepEqual(await records.loadRunResume('c-child'), before)
  const epoch = () => db.read(reader => reader.get("SELECT owner_epoch FROM harness_computer_scopes WHERE run_id = 'scope'").owner_epoch)
  assert.equal(await epoch(), 3)
  await db.transaction(tx => tx.execute("UPDATE harness_computer_scopes SET owner_epoch = 1 WHERE run_id = 'scope'"))
  await records.claimRunResume('c-child', 1, 'accepted')
  assert.equal(await epoch(), 2)
})

test('recovery distinguishes a JSON null cursor from absence and rejects corrupt ownership', async t => {
  const { records, db } = await branchedRuns(t)
  const state = await records.loadRunResumeState('a-root')
  const write = value => db.transaction(tx => tx.execute('UPDATE harness_run_resumes SET state_json = ? WHERE run_id = ?', [JSON.stringify(value), 'a-root']))
  await write({ ...state, protocolCursor: undefined })
  assert.equal((await records.listRunResumes()).some(run => run.id === 'a-root'), false)
  await write({ ...state, protocolCursor: null })
  assert.deepEqual((await records.listRunResumes())[0], { id: 'a-root', runOwnerEpoch: 1 })
  await write({ ...state, stage: 'model-pending' })
  assert.equal((await records.listRunResumes()).some(run => run.id === 'a-root'), false)
  for (const patch of [{ schemaVersion: true }, { stage: 'bad' }, { runOwnerEpoch: true }, { runOwnerEpoch: 0 }]) {
    await write({ ...state, ...patch })
    await assert.rejects(records.listRunResumes(), { code: 'invalid-run-resume' })
    await assert.rejects(records.claimRunResume('a-root', 1, 'bad'), { code: 'invalid-run-resume' })
  }
})

test('Session titles are available from lists before history loads and retain first admission across failure, branches and restart', async t => {
  const f = await host(t)
  assert.equal(f.session.title, null)
  assert.deepEqual(await f.sessions.listSessions(f.session.projectId), [f.session])
  const raw = 'First\n\t accepted   input', title = 'First accepted input'
  const first = { ...input(f.session.id, 'z-first'), input: raw }
  const registration = nativeRegistration(first)
  registration.input.text = 'Task template content must not become the title'
  await f.records.registerRun('z-first', first, 'same-time', [], modelSnapshot(), registration)
  const saved = await f.db.read(reader => reader.get('SELECT input, native_input_json FROM harness_runs WHERE id = ?', ['z-first']))
  // This reads only the Session list, before asking for nodes, Run history or a selected path.
  assert.equal((await f.sessions.listSessions(f.session.projectId))[0].title, title)
  await f.records.settleRun('z-first', { kind: 'failed', error: 'test failure', category: 'provider-failure' }, 'same-time')
  assert.equal((await f.sessions.getSession(f.session.id)).title, title)
  assert.deepEqual((await f.sessions.listNodes(f.session.id, null)).nodes, [])

  // Same timestamps and reverse lexical IDs must keep the first accepted input.
  await registerNativeRun(f.records, 'a-later-root', input(f.session.id, 'a-later-root'), 'same-time')
  const root = await f.records.settleRun('a-later-root', completedOutcome('a-later-root', 'root answer'), 'same-time')
  await registerNativeRun(f.records, 'child', input(f.session.id, 'child', root.resultNodeId), 'same-time')
  await f.records.settleRun('child', completedOutcome('child', 'child answer'), 'same-time')
  assert.equal((await f.sessions.getNodePath(f.session.id, root.resultNodeId))[0].input, 'a-later-root')
  assert.equal((await f.sessions.selectSessionModel(f.session.id, 'default', 'chat-completions')).title, title)
  const archived = await f.sessions.archiveSession(f.session.id)
  assert.equal(archived.title, title)
  assert.deepEqual(await f.sessions.listArchivedSessions(), [archived])
  assert.equal((await f.sessions.restoreSession(f.session.id)).title, title)

  await f.sessionFiber.dispose()
  await installComputerServices(f.root, f.inputs)
  await f.root.installComponent(createSessionComponent(f.inputs, agents))
  const restarted = f.root.get('harness.sessions')
  assert.equal((await restarted.listSessions(f.session.projectId))[0].title, title)
  assert.equal((await restarted.getSession(f.session.id)).title, title)
  assert.deepEqual(await f.db.read(reader => reader.get('SELECT input, native_input_json FROM harness_runs WHERE id = ?', ['z-first'])), saved)
})

test('Session titles bound Unicode input without changing the original Run', async t => {
  const f = await host(t), raw = '😀'.repeat(125)
  await registerNativeRun(f.records, 'long-title', { ...input(f.session.id, 'long-title'), input: raw }, 'now')
  const title = (await f.sessions.listSessions(f.session.projectId))[0].title
  assert.equal(title, `${'😀'.repeat(119)}…`)
  assert.equal(Array.from(title).length, 120)
  assert.equal((await f.sessions.getRun('long-title')).input, raw)
})

test('first native admission fixes shared initialization while concurrent root Runs can use different APIs', async t => {
  const f = await host(t), a = modelSnapshot(), b = { ...modelSnapshot(), protocolId: 'responses', parameters: { protocolId: 'responses', formatVersion: 1, value: {} } }
  const results = await Promise.allSettled([a, b].map((snapshot, i) => {
    const request = input(f.session.id, `run-${i}`)
    return f.records.registerRun(request.input, request, 'now', [], snapshot, nativeRegistration(request, snapshot))
  }))
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 2)
  const [run, other] = results.map(result => result.value.run)
  assert.notEqual(run.protocolBinding.protocolId, other.protocolBinding.protocolId)
  const bound = await f.sessions.getSession(f.session.id)
  assert.ok([run.protocolBinding.protocolId, other.protocolBinding.protocolId].includes(bound.protocolId))
  await f.records.settleRun(run.id, { kind: 'failed', error: 'test failure', category: 'provider-failure' }, 'now')
  assert.equal((await f.sessions.getSession(f.session.id)).protocolId, bound.protocolId)
  const fixed = await f.records.loadNativeInitialization(f.session.id)
  assert.ok(fixed)
  assert.equal((await f.db.read(reader => reader.all('SELECT * FROM harness_native_initializations'))).length, 1)
  const retry = input(f.session.id, 'retry')
  const altered = nativeRegistration(retry, run.modelSnapshot)
  altered.initialization = { ...fixed, tools: [{ name: 'changed', description: 'changed', parameters: {} }] }
  await assert.rejects(f.records.registerRun('retry', retry, 'now', [], run.modelSnapshot, altered), /history-incompatible/)
  assert.deepEqual(await f.records.loadNativeInitialization(f.session.id), fixed)
  const selected = await f.sessions.selectSessionModel(f.session.id, 'other')
  assert.equal(selected.modelId, 'other')
  assert.equal(selected.protocolId, bound.protocolId)
})

test('a large native observation survives restart and lost acknowledgements without rewriting history', async t => {
  const f = await host(t), id = 'large', raw = '多行内容\n'.repeat(4096).trimEnd()
  await registerNativeRun(f.records, id, { ...input(f.session.id, id), input: raw }, 'now')
  const outcome = completedOutcome(id, 'reply'.repeat(12_000))
  const [request, response] = outcome.records
  request.payload.messages[0].content = raw
  const start = { id: request.exchangeId, kind: 'model', intent: request.payload, records: [request] }
  const observation = { kind: 'value', records: [request, response],
    protocolCursor: { schemaVersion: 1, protocolId: 'chat-completions', exchangeId: start.id } }
  await f.records.startOperation(id, start, 'start')
  await f.records.observeOperation(id, start.id, observation, 'observed')
  const stored = () => f.db.read(reader => ({
    operation: reader.get('SELECT intent_json, observation_json FROM harness_run_operations WHERE run_id = ?', [id]),
    records: reader.all('SELECT * FROM harness_native_records WHERE run_id = ? ORDER BY seq', [id]),
    events: reader.all('SELECT * FROM harness_run_events WHERE run_id = ? ORDER BY seq', [id]),
  }))
  const before = await stored()
  assert.equal(before.operation.intent_json, JSON.stringify(start.intent))
  assert.equal(before.operation.observation_json, JSON.stringify(observation))
  await f.sessionFiber.dispose()
  await f.root.installComponent(createSessionComponent(f.inputs, agents))
  const records = f.root.get('harness.session-runs'), sessions = f.root.get('harness.sessions')
  const claimed = await records.claimRunResume(id, 1, 'takeover')
  const read = await measureReads(f.db, () => sessions.getRunRecords(id))
  assert.deepEqual(read.result, claimed.records)
  assert.equal(read.inputs, 0)
  assert.equal(read.columns.has('model_snapshot_json'), false)
  await assert.rejects(sessions.getRunRecords('missing'), /unknown run/)
  assert.deepEqual((await records.getRunOperation(id, start.id)).observation, observation)
  const retry = await measureReads(f.db, () => records.startOperation(id, start, 'retry', 2))
  assert.equal(retry.columns.has('observation_json'), false)
  await records.observeOperation(id, start.id, observation, 'retry', 2)
  await assert.rejects(records.observeOperation(id, start.id, { ...observation, records: [request, { ...response, payload: {} }] },
    'conflict', 2), { code: 'operation-observation-conflict' })
  assert.deepEqual(await stored(), before)
  const closed = await records.settleRun(id, outcome, 'done', 2)
  const node = await sessions.getNode(f.session.id, closed.resultNodeId)
  assert.equal(node.input, raw)
  assert.equal(node.output, outcome.output)
  assert.deepEqual((await records.loadNativeHistory(f.session.id, node.id)).records, claimed.records)
})

test('native records are immutable, belong to one Run, and roll back with invalid result references', async t => {
  const f = await host(t), request = input(f.session.id, 'first')
  await registerNativeRun(f.records, 'first', request, 'now')
  const record = { id: 'request', exchangeId: 'exchange', kind: 'request', formatVersion: 1, payload: { input: 'hello' } }
  await f.records.startOperation('first', { id: 'op', kind: 'model', intent: {}, records: [record] }, 'now')
  await f.records.observeOperation('first', 'op', { kind: 'value', records: [record] }, 'now')
  assert.equal((await f.sessions.getRunRecords('first')).length, 1)
  await assert.rejects(f.db.transaction(tx => tx.execute('UPDATE harness_native_records SET payload_json = ? WHERE id = ?', ['{}', record.id])))
  const proposed = completedOutcome('first', 'result')
  await assert.rejects(f.records.settleRun('first', { ...proposed, resultRecordIds: ['missing'] }, 'now'))
  assert.equal((await f.records.getRun('first')).status, 'running')
  assert.equal((await f.sessions.getRunRecords('first')).length, 1)
  assert.deepEqual((await f.sessions.listNodes(f.session.id, null)).nodes, [])
  const first = await f.records.settleRun('first', proposed, 'now')
  const secondInput = input(f.session.id, 'second', first.resultNodeId)
  await registerNativeRun(f.records, 'second', secondInput, 'now')
  await assert.rejects(f.records.startOperation('second', { id: 'op-2', kind: 'model', intent: {}, records: [record] }, 'now'))
  assert.equal((await f.sessions.getRunRecords('second')).length, 0)
  const history = await f.records.loadNativeHistory(f.session.id, first.resultNodeId)
  assert.ok(history.records.every(item => item.runId === 'first'))
  const contexts = await f.db.read(reader => reader.all('SELECT * FROM harness_native_contexts'))
  assert.equal(contexts.length, 1)
  assert.equal(contexts[0].parent_ref, null)
})

test('child admission rechecks its exact immutable parent context after preparation', async t => {
  const f = await host(t), firstInput = input(f.session.id, 'first')
  await registerNativeRun(f.records, 'first', firstInput, 'now')
  const first = await f.records.settleRun('first', completedOutcome('first', 'answer'), 'now')
  const child = input(f.session.id, 'child', first.resultNodeId)
  await assert.rejects(f.records.registerRun('child', child, 'now', [], modelSnapshot(), nativeRegistration(child)), /invalid-history/)
  assert.equal(await f.records.getRun('child'), undefined)
})

test('root instructions and tools stay fixed; the current task template applies once only to new input', async t => {
  const f = await host(t, true)
  const template = await f.harness.createPrompt('owner', { name: 'Task', kind: 'task-template', role: 'user', content: 'first:{{input}}' })
  const firstTemplate = await f.harness.publishPrompt('owner', template.id)
  await f.harness.bindPrompt('owner', 'assistant', firstTemplate.id)
  const raw = '$& {{input}}'
  const first = await f.harness.startRun({ ...input(f.session.id, 'first'), input: raw })
  assert.equal(first.protocolBinding.viewSchemaVersion, 2)
  assert.equal(f.llm.calls[0].input.messages.at(-1).content, `first:${raw}`)
  f.llm.calls[0].result.resolve('first answer'); f.llm.calls[0].done.resolve()
  const completed = await f.harness.waitRun(first.id)
  const newInstruction = await f.harness.createPrompt('owner', { name: 'New instruction', kind: 'agent-instruction', role: 'system', content: 'New root only' })
  await f.harness.bindPrompt('owner', 'assistant', (await f.harness.publishPrompt('owner', newInstruction.id)).id)
  await f.harness.editPrompt('owner', template.id, template.draft.revision, { content: 'second:{{input}}' })
  const secondTemplate = await f.harness.publishPrompt('owner', template.id)
  await f.harness.bindPrompt('owner', 'assistant', secondTemplate.id)
  const second = await f.harness.startRun(input(f.session.id, 'next', completed.resultNodeId))
  assert.equal(second.protocolBinding.viewSchemaVersion, 2)
  assert.deepEqual(f.llm.calls[1].input.messages.map(message => message.content), ['Root instruction', `first:${raw}`, 'first answer', 'second:next'])
  assert.equal(second.nativeInput.template.versionId, secondTemplate.id)
  assert.ok(second.promptVersionIds.includes(first.promptVersionIds[0]))
  f.llm.calls[1].result.resolve('second answer'); f.llm.calls[1].done.resolve()
  const done = await f.harness.waitRun(second.id)
  assert.equal(done.status, 'completed')
  const rows = await f.db.read(reader => ({ initializations: reader.all('SELECT * FROM harness_native_initializations'), contexts: reader.all('SELECT * FROM harness_native_contexts'), records: reader.all('SELECT * FROM harness_native_records') }))
  assert.equal(rows.initializations.length, 1)
  assert.equal(rows.contexts.length, 2)
  assert.equal(rows.records.length, 4)
  const secondRecords = await f.harness.getRunRecords(second.id)
  assert.equal(secondRecords.find(record => record.kind === 'request').payload.messages.length, 1)
  assert.doesNotMatch(rows.contexts[1].checkpoint_json, /first answer|second answer|Root instruction/)
  const regeneratedRoot = await f.harness.startRun(input(f.session.id, 'regenerate-first'))
  assert.deepEqual(f.llm.calls[2].input.messages.map(message => message.content), ['Root instruction', 'second:regenerate-first'])
  f.llm.calls[2].result.resolve('regenerated'); f.llm.calls[2].done.resolve()
  assert.equal((await f.harness.waitRun(regeneratedRoot.id)).status, 'completed')
  assert.equal((await f.db.read(reader => reader.all('SELECT * FROM harness_native_initializations'))).length, 1)
  const freshSession = await f.harness.createSession(f.session.projectId, 'assistant')
  const freshRoot = await f.harness.startRun(input(freshSession.id, 'fresh'))
  assert.deepEqual(f.llm.calls[3].input.messages.map(message => message.content), ['New root only', 'second:fresh'])
  f.llm.calls[3].result.resolve('fresh'); f.llm.calls[3].done.resolve()
  assert.equal((await f.harness.waitRun(freshRoot.id)).status, 'completed')
})

test('concurrent first roots cannot commit different Session initializations', async t => {
  const f = await host(t), snapshot = modelSnapshot()
  const attempts = ['first', 'second'].map(id => {
    const request = input(f.session.id, id), native = nativeRegistration(request, snapshot)
    native.initialization = { ...native.initialization, tools: [{ name: id, description: id, parameters: {} }] }
    return f.records.registerRun(id, request, 'now', [], snapshot, native)
  })
  const results = await Promise.allSettled(attempts)
  assert.equal(results.filter(value => value.status === 'fulfilled').length, 1)
  assert.equal(results.find(value => value.status === 'rejected').reason.code, 'history-incompatible')
  assert.equal((await f.sessions.listRuns(f.session.id)).length, 1)
  assert.equal((await f.db.read(reader => reader.all('SELECT * FROM harness_native_initializations'))).length, 1)
})

test('a failed start-intent commit performs no external operation and leaves no response record', async t => {
  const f = await host(t, true)
  await f.db.transaction(tx => tx.execute(`CREATE TRIGGER reject_operation BEFORE INSERT ON harness_run_operations BEGIN SELECT RAISE(ABORT, 'stop'); END`))
  const run = await f.harness.startRun(input(f.session.id, 'blocked'))
  assert.equal(run.status, 'failed')
  assert.equal(run.errorCategory, 'state-write-failure')
  assert.equal(f.llm.calls.length, 0)
  assert.deepEqual(await f.harness.getRunRecords(run.id), [])
  assert.deepEqual((await f.harness.listNodes(f.session.id, null)).nodes, [])
})
