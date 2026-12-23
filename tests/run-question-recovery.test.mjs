import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { createImageAssetsComponent } from '../packages/app-harness/dist/core/image/component.js'
import { controlledModels, deferred } from './helpers/controlled-models.mjs'
import { createTestHarnessServerCore } from './helpers/harness-server-core.mjs'

const ask = (id, question) => ({ toolCalls: [{ name: 'ask_user', id, arguments: { question } }] })

async function open(directory, replies, beforeStartup) {
  const root = new Context(), requests = []
  const models = controlledModels({ call(input) {
    requests.push(input.messages)
    return { result: Promise.resolve(replies.shift() ?? 'done'), done: Promise.resolve(), cancel() {} }
  } })
  try {
    await root.installComponent(createLocalSqliteComponent(join(directory, 'state.sqlite')))
    const db = root.get('local-storage')
    await beforeStartup?.(db)
    await root.installComponent(createImageAssetsComponent({ directory: join(directory, 'images') }))
    await root.installComponent(models.component())
    const harness = await createTestHarnessServerCore(root, { agents: [{ id: 'assistant', modelId: 'default', instructions: 'Test.' }] })
    return { harness, db, requests, records: root.get('harness.session-runs') }
  } catch (error) { await root.fiber.dispose(); throw error }
}

async function fixture(t, replies, prepareRecovery) {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-questions-'))
  let host
  t.after(async () => { try { await host?.harness.close() } finally { await rm(directory, { recursive: true, force: true }) } })
  if (prepareRecovery) {
    await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), '--leave-question-pending', directory], { timeout: 10000 })
  }
  host = await open(directory, replies, prepareRecovery)
  return { ...host, directory }
}

async function start(harness, directory) {
  const project = await harness.openProject(directory)
  const session = await harness.createSession(project.id, 'assistant')
  const run = await harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Choose', idempotencyKey: 'ask', questions: true })
  await waitForQuestion(harness, run.id, 1)
  return run.id
}

async function waitForQuestion(harness, runId, number) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const events = await harness.getRunEvents(runId)
    if (events.filter(event => event.kind === 'tool-started').length === number) return
    await delay(10)
  }
  assert.fail(`Question ${number} never started`)
}

const toolRows = db => db.read(reader => reader.all("SELECT * FROM harness_run_operations WHERE kind = 'tool' ORDER BY rowid"))
const eventRows = db => db.read(reader => reader.all('SELECT payload_json FROM harness_run_events ORDER BY seq').map(row => row.payload_json))
const nativeRows = db => db.read(reader => reader.all('SELECT * FROM harness_native_records ORDER BY rowid'))

// Exit without graceful shutdown so the next process takes over the pending second question.
if (process.argv[2] === '--leave-question-pending') {
  const directory = process.argv[3]
  const { harness, db } = await open(directory, [ask('reused', 'Which database?'), ask('reused', 'Which region?')])
  const runId = await start(harness, directory)
  await harness.answerQuestion(runId, 'reused', 'SQLite')
  await waitForQuestion(harness, runId, 2)
  assert.deepEqual((await toolRows(db)).map(row => row.status), ['value', 'started'])
  process.exit(0)
}

test('a recovered question with a reused request ID can only be answered by its own operation ID', { timeout: 15000 }, async t => {
  let original, oldEvents, oldRecords
  const { harness, db, requests } = await fixture(t, [], async db => {
    // Fixture for databases written before tool events included the operation ID.
    await db.transaction(tx => tx.execute(`UPDATE harness_run_events SET payload_json = json_remove(payload_json, '$.operationId')
      WHERE json_extract(payload_json, '$.kind') IN ('tool-started', 'tool-observed')`))
    oldEvents = await eventRows(db)
    oldRecords = await nativeRows(db)
    original = await toolRows(db)
  })
  const [first, second] = original, runId = second.run_id
  assert.deepEqual(JSON.parse(first.observation_json).tool.result, { answer: 'SQLite' })
  assert.equal(second.observation_json, null)
  await assert.rejects(harness.answerQuestion(runId, 'reused', 'SQLite'), { status: 409, code: 'question-ambiguous' })
  await assert.rejects(harness.answerQuestion(runId, { operationId: first.id }, 'PostgreSQL'), { status: 409 })
  assert.deepEqual(await toolRows(db), original)
  assert.equal(requests.length, 0)
  const starts = (await harness.getRunEvents(runId)).filter(event => event.kind === 'tool-started')
  const waiting = starts.at(-1)
  assert.equal(starts.length, 2)
  assert.notEqual(starts[0].operationId, second.id)
  assert.equal(waiting.operationId, second.id)
  assert.deepEqual(await harness.getRunEvents(runId, waiting.seq - 1), [waiting])
  assert.deepEqual(await harness.answerQuestion(runId, { operationId: waiting.operationId }, '东京'),
    { requestId: 'reused', operationId: second.id, answer: '东京' })
  assert.equal((await harness.waitRun(runId)).status, 'completed')
  await assert.rejects(harness.answerQuestion(runId, { operationId: waiting.operationId }, '东京'), { code: 'question-not-pending' })
  assert.deepEqual((await eventRows(db)).slice(0, oldEvents.length), oldEvents)
  assert.deepEqual((await nativeRows(db)).slice(0, oldRecords.length), oldRecords)
  const [saved, answered] = await toolRows(db)
  assert.deepEqual(saved, first)
  assert.deepEqual(JSON.parse(answered.observation_json).tool.result, { answer: '东京' })
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0].filter(message => message.role === 'tool').map(message => [message.callId, JSON.parse(message.content)]),
    [['reused', { answer: 'SQLite' }], ['reused', { answer: '东京' }]])
})

function blockObservation(records, operationId) {
  const original = records.observeOperation.bind(records), entered = deferred(), release = deferred()
  let writes = 0
  records.observeOperation = async (...args) => {
    if (args[1] === operationId) {
      writes++
      entered.resolve()
      await release.promise
    }
    return original(...args)
  }
  return { entered: entered.promise, release: release.resolve, writes: () => writes }
}

test('competing clients share one durable observation and a conflicting answer loses before commit', { timeout: 10000 }, async t => {
  const { harness, records, db, directory } = await fixture(t, [ask('database', 'Which database?')])
  const runId = await start(harness, directory)
  const [{ id: operationId }] = await toolRows(db)
  const gate = blockObservation(records, operationId)
  let confirmed = 0
  const answer = target => harness.answerQuestion(runId, target, ' SQLite ').then(response => { confirmed++; return response })
  const first = answer({ operationId })
  let retry
  try {
    await Promise.race([gate.entered, first])
    retry = answer('database')
    await assert.rejects(harness.answerQuestion(runId, { operationId }, 'PostgreSQL'), { status: 409, code: 'question-answered' })
    await tick()
    assert.equal(confirmed, 0)
    assert.equal((await records.getRunOperation(runId, operationId)).observation, undefined)
  } finally { gate.release() }
  assert.deepEqual(await Promise.all([first, retry]),
    [{ requestId: 'database', operationId, answer: 'SQLite' }, { requestId: 'database', answer: 'SQLite' }])
  assert.equal(gate.writes(), 1)
  assert.deepEqual((await records.getRunOperation(runId, operationId)).observation.tool.result, { answer: 'SQLite' })
  assert.equal((await harness.waitRun(runId)).status, 'completed')
})

test('cancellation closes a second question before its failure is stored and keeps it closed afterwards', { timeout: 10000 }, async t => {
  const { harness, records, db, requests, directory } = await fixture(t, [ask('database', 'Which database?'), ask('region', 'Which region?')])
  const runId = await start(harness, directory)
  await harness.answerQuestion(runId, 'database', 'SQLite')
  await waitForQuestion(harness, runId, 2)
  const [, { id: operationId }] = await toolRows(db)
  const gate = blockObservation(records, operationId)
  const late = () => Promise.all(['region', { operationId }].map(target =>
    assert.rejects(harness.answerQuestion(runId, target, '东京'), { code: 'question-not-pending' })))
  try {
    await harness.cancelRun(runId)
    await gate.entered
    await late()
  } finally { gate.release() }
  assert.equal((await harness.waitRun(runId)).status, 'cancelled')
  await late()
  const events = await harness.getRunEvents(runId)
  assert.deepEqual(events.filter(event => event.kind === 'tool-observed').map(event => event.result), [{ answer: 'SQLite' }])
  assert.deepEqual(events.filter(event => event.kind === 'tool-failed').map(event => [event.operationId, event.category]), [[operationId, 'tool-cancelled']])
  assert.equal(requests.length, 2)
})

for (const committed of [false, true]) {
  test(`a lost observation ${committed ? 'acknowledgement' : 'write'} confirms the answer only if the original operation proves it`, { timeout: 10000 }, async t => {
    const { harness, records, db, directory, requests } = await fixture(t, [ask('database', 'Which database?')])
    const runId = await start(harness, directory)
    const [{ id: operationId }] = await toolRows(db)
    const observe = records.observeOperation.bind(records)
    let writes = 0
    records.observeOperation = async (...args) => {
      if (args[1] !== operationId) return observe(...args)
      writes++
      if (committed) await observe(...args)
      throw new Error('lost observation')
    }
    const response = harness.answerQuestion(runId, { operationId }, 'SQLite')
    if (committed) assert.deepEqual(await response, { requestId: 'database', operationId, answer: 'SQLite' })
    else await assert.rejects(response, { code: 'question-unavailable' })
    const finished = await harness.waitRun(runId)
    assert.equal(finished.status, committed ? 'completed' : 'failed')
    assert.equal(finished.errorCategory, committed ? undefined : 'state-write-failure')
    assert.equal(writes, 1)
    assert.equal(requests.length, committed ? 2 : 1)
    const saved = await records.getRunOperation(runId, operationId)
    assert.deepEqual(saved.observation?.tool.result, committed ? { answer: 'SQLite' } : undefined)
  })
}
