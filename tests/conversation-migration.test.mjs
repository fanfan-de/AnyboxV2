import { installComputerServices, installComputerWorkerStub } from './helpers/computer-services.mjs'
import { createProjectFilesComponent } from '../packages/app-harness/dist/core/project-files/component.js'
import { createImageAssetsComponent } from '../packages/app-harness/dist/core/image/component.js'
import { createSessionComponent } from '../packages/app-harness/dist/core/session/component.js'
import { sessionServiceKey, sessionRunServiceKey } from '../packages/app-harness/dist/core/session/port.js'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { localStorageServiceKey } from '../packages/storage-sqlite/dist/port.js'
import { createProjectComponent, projectServiceKey } from '../packages/app-harness/dist/core/project/component.js'
import { initialRunExecution } from '../packages/app-harness/dist/core/run/execution.js'
import { legacyToolSelection } from '../packages/app-harness/dist/core/tool/catalog.js'
import { ids, modelSnapshot, controlledModels } from './helpers/controlled-models.mjs'
const sample = JSON.parse(readFileSync(new URL('./fixtures/legacy-turns-v2.json', import.meta.url), 'utf8'))
const agents = [{ id: 'assistant', modelId: 'default', instructions: 'Test instructions.' }]

async function legacyFixture(t, turns = sample.turns) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-tree-migrate-')))
  const root = new Context(), inputs = { newId: ids(), now: () => 'now' }
  t.after(async () => { await root.fiber.dispose(); rmSync(directory, { recursive: true, force: true }) })
  await root.installComponent(createLocalSqliteComponent(join(directory, 'state.sqlite')))
  await root.installComponent(createImageAssetsComponent({ directory: (join(directory, 'state.sqlite')) + ".images" }))
  await installComputerWorkerStub(root)
  await root.installComponent(createProjectComponent(inputs))
  await root.installComponent(createProjectFilesComponent(inputs))
  const project = await root.get(projectServiceKey).openProject(directory)
  const db = root.get(localStorageServiceKey)
  await db.migrate('run-state', [{ version: 1, up(tx) {
    tx.execute(`CREATE TABLE harness_sessions (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES harness_projects(id),
      agent_id TEXT NOT NULL, created_at TEXT NOT NULL, turns_json TEXT NOT NULL
    )`)
    tx.execute('CREATE INDEX harness_sessions_project ON harness_sessions(project_id, created_at, id)')
    tx.execute(`CREATE TABLE harness_runs (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES harness_sessions(id),
      idempotency_key TEXT NOT NULL, input TEXT NOT NULL, status TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, prompts_json TEXT NOT NULL,
      llm_snapshot_json TEXT NOT NULL, output TEXT, error TEXT, error_category TEXT,
      UNIQUE(session_id, idempotency_key)
    )`)
    tx.execute('CREATE INDEX harness_runs_session ON harness_runs(session_id, created_at, id)')
  } }, { version: 2, up(tx) {
    tx.execute(`ALTER TABLE harness_runs ADD COLUMN execution_json TEXT NOT NULL DEFAULT '${JSON.stringify(initialRunExecution)}'`)
    tx.execute(`CREATE TABLE harness_run_events (run_id TEXT NOT NULL REFERENCES harness_runs(id), seq INTEGER NOT NULL,
      at TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY(run_id, seq))`)
  } }])
  await db.transaction(tx => {
    tx.execute('INSERT INTO harness_sessions VALUES (?, ?, ?, ?, ?)', ['legacy', project.id, 'assistant', 'same-time', JSON.stringify(turns)])
    tx.execute('INSERT INTO harness_sessions VALUES (?, ?, ?, ?, ?)', ['empty', project.id, 'assistant', 'same-time', '[]'])
    for (const run of sample.runs) {
      const active = run.status === 'running' || run.status === 'cancelling'
      const execution = { ...initialRunExecution, revision: 1, phase: active ? 'model-in-flight' : 'terminal', modelCalls: 1 }
      tx.execute(`INSERT INTO harness_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
        run.id, 'legacy', run.id, run.input, run.status, 'same-time', 'same-time',
        JSON.stringify([{ versionId: 'v1', documentId: 'p1', kind: 'agent-instruction', role: 'system', content: 'Saved prompt' }]),
        '{"profileId":"default","configVersion":"old"}', run.output ?? null, run.error ?? null, run.category ?? null,
        JSON.stringify(execution),
      ])
      tx.execute('INSERT INTO harness_run_events VALUES (?, ?, ?, ?)', [run.id, 1, 'same-time', JSON.stringify(
        active ? { kind: 'model-started' } : { kind: 'terminal', status: run.status },
      )])
    }
  })
  return { root, inputs, db, directory }
}

test('legacy and archived legacy Sessions can read their project tree/search/current files but cannot prepare or import resources', async t => {
  const f = await legacyFixture(t)
  await installComputerServices(f.root, f.inputs)
  await f.root.installComponent(createSessionComponent(f.inputs, agents))
  const sessions = f.root.get(sessionServiceKey), state = f.root.get(sessionRunServiceKey), legacy = await sessions.getSession('legacy')
  const native = await sessions.createSession(legacy.projectId, 'assistant')
  await mkdir(join(f.directory, 'readable'))
  await Promise.all(Array.from({ length: 110 }, (_, index) => writeFile(join(f.directory, 'readable', `file-${index}.txt`), 'first\nsecond\n')))
  const joined = async call => { try { return await call.result } finally { await call.done } }
  const collect = async id => {
    let page = await joined(sessions.openProjectFileTree(id, 'readable', 'actor')), pages = 1
    const entries = [...page.entries]
    while (page.nextPage !== null) { page = await joined(sessions.readProjectFileTreePage(id, 'actor', page.cursorId, page.nextPage)); entries.push(...page.entries); pages++ }
    assert.ok(pages > 1)
    return entries.map(entry => entry.path).sort()
  }
  assert.equal(legacy.historyMode, 'dialogue-v1')
  assert.deepEqual(await collect('legacy'), await collect(native.id))
  assert.equal((await joined(sessions.searchProjectFiles('legacy', 'file-109'))).paths[0], 'readable/file-109.txt')
  const selection = { kind: 'project-file', path: 'readable/file-109.txt', range: { start: 2, end: 2 } }
  assert.equal((await joined(sessions.previewProjectFile('legacy', selection))).text, 'second\n')
  for (const call of [sessions.prepareProjectFiles('legacy', 'legacy-prepare', [selection]),
    sessions.getFileSnapshot('legacy', 'missing'), state.readFileSnapshots('legacy', ['missing']),
    sessions.getImage('legacy', 'missing'), sessions.importImage('legacy', { async *[Symbol.asyncIterator]() {} })]) {
    await assert.rejects(joined(call), { code: 'legacy-session-readonly' })
  }
  assert.equal(await f.db.read(reader => reader.get('SELECT COUNT(*) AS n FROM harness_file_snapshots').n), 0)
  await sessions.archiveSession('legacy')
  assert.equal((await collect('legacy')).length, 110)
  assert.equal((await joined(sessions.previewProjectFile('legacy', selection))).text, 'second\n')
  assert.equal((await joined(sessions.searchProjectFiles('legacy', 'file-109'))).paths[0], selection.path)
  await assert.rejects(joined(sessions.prepareProjectFiles('legacy', 'archived-prepare', [selection])), { code: 'session-archived' })
  assert.equal((await sessions.getSession('legacy')).historyMode, 'dialogue-v1')
})

test('legacy Session titles come from the first root node and preserve historical data across restart', async t => {
  const f = await legacyFixture(t, [
    { input: '  Legacy\n  title  ', output: 'First answer' },
    { input: 'Later input', output: 'Second answer' },
  ])
  await installComputerServices(f.root, f.inputs)
  const owner = f.root.installComponent(createSessionComponent(f.inputs, agents))
  await owner
  const sessions = f.root.get(sessionServiceKey), legacy = await sessions.getSession('legacy')
  const saved = await f.db.read(reader => reader.all('SELECT id, input, model_snapshot_json FROM harness_runs ORDER BY id'))
  assert.equal(legacy.title, 'Legacy title')
  assert.equal((await sessions.listSessions(legacy.projectId)).find(session => session.id === legacy.id).title, legacy.title)
  assert.equal((await sessions.getSession('empty')).title, null)
  assert.equal((await sessions.listNodes(legacy.id, null)).nodes[0].input, '  Legacy\n  title  ')
  const archived = await sessions.archiveSession(legacy.id)
  assert.equal(archived.title, legacy.title)
  assert.equal((await sessions.listArchivedSessions())[0].title, legacy.title)
  await owner.dispose()
  await installComputerServices(f.root, f.inputs)
  await f.root.installComponent(createSessionComponent(f.inputs, agents))
  const restarted = f.root.get(sessionServiceKey)
  assert.equal((await restarted.getSession(legacy.id)).title, legacy.title)
  assert.equal((await restarted.restoreSession(legacy.id)).title, legacy.title)
  assert.deepEqual(await f.db.read(reader => reader.all('SELECT id, input, model_snapshot_json FROM harness_runs ORDER BY id')), saved)
})

test('path pages count escaped UTF-8 bytes and preserve even a single oversized legacy node', async t => {
  const turns = [
    { input: 'root', output: '\\'.repeat(1_600_000) },
    { input: 'middle', output: '汉'.repeat(1_080_000) },
    { input: 'last', output: '\u0001'.repeat(1_050_000) },
  ]
  const f = await legacyFixture(t, turns)
  await installComputerServices(f.root, f.inputs)
  await f.root.installComponent(createSessionComponent(f.inputs, agents))
  const sessions = f.root.get(sessionServiceKey)
  const leaf = await f.db.read(reader => reader.get('SELECT id FROM harness_nodes WHERE session_id = ? ORDER BY seq DESC LIMIT 1', ['legacy']))
  const page = id => sessions.getNodePath('legacy', id, 50)
  const last = await page(leaf.id)
  assert.equal(last.length, 1)
  assert.ok(Buffer.byteLength(JSON.stringify(last)) > 6 * 1024 * 1024)
  const middle = await page(last[0].parentId)
  assert.equal(middle.length, 1)
  const root = await page(middle[0].parentId)
  assert.equal(root.length, 1)
  assert.equal(root[0].parentId, null)
  assert.deepEqual([...root, ...middle, ...last].map(({ input, output }) => ({ input, output })), turns)
})

test('legacy turns migrate in array order; ambiguous Run associations remain explicitly unknown', async t => {
  const f = await legacyFixture(t)
  await installComputerServices(f.root, f.inputs)
  await f.root.installComponent(createSessionComponent(f.inputs, agents))
  const state = f.root.get(sessionRunServiceKey), sessions = f.root.get(sessionServiceKey)
  const first = (await sessions.listNodes('legacy', null)).nodes[0]
  const second = (await sessions.listNodes('legacy', first.id)).nodes[0]
  const third = (await sessions.listNodes('legacy', second.id)).nodes[0]
  const path = await sessions.getNodePath('legacy', third.id)
  assert.deepEqual(path.map(({ input, output }) => ({ input, output })), sample.turns)
  assert.ok(path.every(node => node.sourceRunId === null && node.id.startsWith('legacy:')))
  assert.equal((await sessions.listRuns('legacy')).length, sample.runs.length)
  assert.deepEqual(await sessions.listRuns('legacy', { parentNodeId: null }), [])
  const summaries = await sessions.listRunSummaries('legacy')
  assert.equal(summaries.runs.length, sample.runs.length)
  assert.ok(summaries.runs.every(run => run.history.kind === 'legacy-unknown'))
  assert.deepEqual(await sessions.listRunSummaries('legacy', { parentNodeId: null }), { runs: [] })
  assert.deepEqual(await sessions.getNodePath('empty', null), [])
  for (const old of sample.runs) {
    const run = await state.getRun(old.id)
    assert.deepEqual(run.history, { kind: 'legacy-unknown' })
    assert.equal(run.resultNodeId, undefined)
    assert.equal(run.contextVersion, null)
    assert.equal(run.estimatedInputTokens, undefined)
    assert.equal(run.input, old.input)
    assert.equal(run.output, old.output)
    assert.deepEqual(run.promptVersionIds, ['v1'])
    const saved = await f.db.read(reader => reader.get('SELECT prompts_json, application_prefix, estimated_input_tokens FROM harness_runs WHERE id = ?', [old.id]))
    assert.equal(JSON.parse(saved.prompts_json)[0].content, 'Saved prompt')
    assert.equal(saved.application_prefix, 0)
    assert.equal(saved.estimated_input_tokens, null)
    assert.equal(run.modelSnapshot, null)
    assert.deepEqual(run.legacyModelSnapshot, { profileId: 'default', configVersion: 'old' })
    assert.equal((await sessions.getRunByKey('legacy', old.id)).id, old.id)
    const active = old.status === 'running' || old.status === 'cancelling'
    assert.equal(run.status, active ? 'interrupted' : old.status)
    const events = await sessions.getRunEvents(old.id)
    assert.equal(events.length, active ? 2 : 1)
    assert.deepEqual(events.map(e => e.seq), active ? [1, 2] : [1])
  }
  await assert.rejects(state.findAcceptedRun({ sessionId: 'legacy', parentNodeId: null, input: 'Duplicate', idempotencyKey: 'z-completed' }), /idempotency key/)
  assert.equal((await sessions.getSession('legacy')).historyMode, 'dialogue-v1')
  assert.equal((await sessions.getSession('empty')).historyMode, 'dialogue-v1')
  assert.deepEqual((await sessions.getSession('legacy')).toolSelection, legacyToolSelection)
  await assert.rejects(state.registerRun('new-run', { sessionId: 'legacy', parentNodeId: third.id, input: 'Continue', idempotencyKey: 'new-key' }, 'now', [], modelSnapshot()), /legacy-session-readonly/)
  await assert.rejects(sessions.selectSessionModel('legacy', 'default', 'chat-completions'), /legacy-session-readonly/)
  assert.equal((await sessions.getNodePath('legacy', third.id)).length, 3)
  const schema = await f.db.read(reader => reader.all('PRAGMA table_info(harness_sessions)'))
  assert.equal(schema.some(column => column.name === 'turns_json'), false)
  assert.equal((await f.db.read(reader => reader.get("SELECT version FROM schema_migrations WHERE domain = 'run-state'"))).version, 16)
  assert.deepEqual(await f.db.read(reader => reader.all('SELECT * FROM harness_session_defaults')), [])
  assert.deepEqual(await sessions.getSessionDefaults('assistant'), {
    agentId: 'assistant', modelId: null, fallbackModelId: 'default', effectiveModelId: 'default', revision: 0,
  })
})

test('invalid legacy data rolls back the entire tree migration and its version record', async t => {
  const f = await legacyFixture(t, [sample.turns[0], { input: 'broken', output: null }])
  await installComputerServices(f.root, f.inputs)
  const installation = f.root.installComponent(createSessionComponent(f.inputs, agents))
  await assert.rejects(Promise.resolve(installation))
  assert.equal(f.root.get(sessionRunServiceKey), undefined)
  const version = await f.db.read(reader => reader.get("SELECT version FROM schema_migrations WHERE domain = 'run-state'"))
  assert.equal(version.version, 2)
  assert.equal(await f.db.read(reader => reader.get("SELECT name FROM sqlite_master WHERE name = 'harness_nodes'")), undefined)
  const legacy = await f.db.read(reader => reader.get("SELECT turns_json FROM harness_sessions WHERE id = 'legacy'"))
  assert.equal(JSON.parse(legacy.turns_json)[1].output, null)
  assert.equal((await f.db.read(reader => reader.get("SELECT status FROM harness_runs WHERE id = 'running'"))).status, 'running')
})


test('Session reads historical and version 2 snapshots without rewriting stored JSON', async t => {
  const f = await legacyFixture(t)
  const current = { schemaVersion: 2, modelDefinitionId: 'definition-default', providerDefinitionId: 'test-provider-definition', modelDefinitionVersionId: 'definition-v1',
    modelId: 'default', modelRevision: 1, modelVersionId: 'model-v2', providerId: 'test-provider', providerRevision: 1,
    providerVersionId: 'provider-v1', remoteModelId: 'test-remote', protocolId: 'chat-completions', protocolVersion: 'v2', options: {} }
  const { schemaVersion, modelDefinitionId, providerDefinitionId, modelDefinitionVersionId, ...historical } = current
  const samples = [['historical-model', historical], ['current-model', current]]
  await f.db.transaction(tx => {
    for (const [id, snapshot] of samples) tx.execute('INSERT INTO harness_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, 'empty', id, id, 'completed', 'now', 'now', '[]', JSON.stringify(snapshot), 'Answer', null, null,
        JSON.stringify({ ...initialRunExecution, phase: 'terminal' })])
  })
  await installComputerServices(f.root, f.inputs)
  await f.root.installComponent(createSessionComponent(f.inputs, agents))
  const records = f.root.get(sessionRunServiceKey), sessions = f.root.get(sessionServiceKey)
  for (const [id, snapshot] of samples) {
    const before = await f.db.read(reader => reader.get('SELECT model_snapshot_json FROM harness_runs WHERE id = ?', [id]))
    assert.deepEqual((await records.getRun(id)).modelSnapshot, snapshot)
    assert.deepEqual((await sessions.getRunByKey('empty', id)).modelSnapshot, snapshot)
    const after = await f.db.read(reader => reader.get('SELECT model_snapshot_json FROM harness_runs WHERE id = ?', [id]))
    assert.equal(after.model_snapshot_json, before.model_snapshot_json)
  }
})

test('legacy migration adds nullable archive state and preserves read-only history through restore', async t => {
  const f = await legacyFixture(t)
  await installComputerServices(f.root, f.inputs)
  await f.root.installComponent(createSessionComponent(f.inputs, agents))
  const sessions = f.root.get(sessionServiceKey)
  const before = await sessions.listNodes('legacy', null)
  const runs = await sessions.listRuns('legacy')
  assert.equal((await sessions.getSession('legacy')).archivedAt, null)
  assert.ok((await sessions.archiveSession('legacy')).archivedAt)
  assert.equal((await sessions.listSessions((await sessions.getSession('legacy')).projectId)).some(session => session.id === 'legacy'), false)
  assert.deepEqual(await sessions.listNodes('legacy', null), before)
  assert.deepEqual(await sessions.listRuns('legacy'), runs)
  assert.equal((await sessions.restoreSession('legacy')).historyMode, 'dialogue-v1')
  await assert.rejects(sessions.selectSessionModel('legacy', 'default'), { code: 'legacy-session-readonly' })
})
