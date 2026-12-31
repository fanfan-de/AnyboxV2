import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { createImageAssetsComponent } from '../packages/app-harness/dist/core/image/component.js'
import { createProjectComponent } from '../packages/app-harness/dist/core/project/component.js'
import { createProjectFilesComponent } from '../packages/app-harness/dist/core/project-files/component.js'
import { createSessionComponent } from '../packages/app-harness/dist/core/session/component.js'
import { inboxChangedEvent } from '../packages/app-harness/dist/core/run/notifications.js'
import { installComputerServices, installComputerWorkerStub } from './helpers/computer-services.mjs'
import { ids } from './helpers/controlled-models.mjs'
import { completeNativeRun, registerNativeRun } from './helpers/native-records.mjs'

async function fixture(t) {
  const root = new Context(), directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-inbox-')))
  t.after(async () => { try { await root.fiber.dispose() } finally { rmSync(directory, { recursive: true, force: true }) } })
  let now = '2026-01-01T00:00:00.000Z', fiber
  const inputs = { now: () => now, newId: ids() }
  await root.installComponent(createLocalSqliteComponent(join(directory, 'state.sqlite')))
  await root.installComponent(createImageAssetsComponent({ directory: join(directory, 'images'), ...inputs }))
  await installComputerWorkerStub(root)
  await root.installComponent(createProjectComponent(inputs))
  await root.installComponent(createProjectFilesComponent(inputs))
  await installComputerServices(root, inputs)
  const restart = async () => {
    if (fiber) await fiber.dispose()
    fiber = root.installComponent(createSessionComponent(inputs, [{ id: 'assistant', modelId: 'default', instructions: 'Fixed' }]))
    await fiber
  }
  await restart()
  const project = await root.get('harness.projects').openProject(directory)
  const session = await root.get('harness.sessions').createSession(project.id, 'assistant')
  const f = {
    root, directory, session, db: root.get('local-storage'), restart, advance: () => { now = '2026-01-03T00:00:00.000Z' },
    get records() { return root.get('harness.session-runs') },
    get sessions() { return root.get('harness.sessions') },
    get store() { return f.records.inbox },
    submit: (key, extra) => f.store.submit(session.id, { delivery: 'queue', runId: 'first', idempotencyKey: key, input: key, ...extra }),
    snapshot: () => f.store.snapshot(session.id),
    act: ({ id, revision }, action, extra) => f.store.act(session.id, { id, revision, action, ...extra }),
    accept: (claim, id, extra) => registerNativeRun(f.records, id, claim.input, now, [], undefined, undefined, { inbox: claim, ...extra }),
    finish: id => completeNativeRun(f.records, id, 'reply', now),
  }
  await registerNativeRun(f.records, 'first', { sessionId: session.id, input: 'first', parentNodeId: null, idempotencyKey: 'first' }, now,
    [], undefined, { schemaVersion: 2, prompts: [], toolContractVersion: 'tool-library-v1', toolSelection: session.toolSelection,
      tools: session.toolSelection.tools.map(tool => tool.definition) })
  return f
}
async function joinCall(call) {
  try { return await call.result } finally { await call.done }
}

test('one queue per execution chain, conditional registration and idempotency survive edits, claims, completion and archive', async t => {
  const f = await fixture(t), sessionId = f.session.id
  assert.deepEqual(await f.snapshot(), { inboxes: [], messages: [] })
  const [a, duplicate] = await Promise.all([f.submit('a'), f.submit('a')])
  assert.deepEqual(a, duplicate)
  const other = await f.sessions.createSession(f.session.projectId, 'assistant')
  await assert.rejects(f.store.submit(other.id, { delivery: 'queue', runId: 'first', input: 'x', idempotencyKey: 'a' }), { code: 'inbox-not-found' })
  await assert.rejects(f.submit('a', { modelId: 'changed' }), { code: 'inbox-idempotency-conflict' })
  await f.act(a, 'edit', { input: 'edited a' })
  await assert.rejects(f.act(a, 'withdraw'), { code: 'inbox-stale' })
  assert.equal((await f.submit('a')).input, 'edited a')
  const parent = await f.finish('first')
  await assert.rejects(f.sessions.archiveSession(sessionId), { code: 'inbox-session-pending' })
  await assert.rejects(registerNativeRun(f.records, 'racer', { sessionId, input: 'race', idempotencyKey: 'race',
    parentNodeId: parent.resultNodeId, onlyIfIdle: true }, 'now'), { code: 'inbox-busy' })
  const [winner, loser] = await Promise.all([f.store.claim(a.inboxId, 'first'), f.store.claim(a.inboxId, 'first')])
  assert.equal(loser, undefined)
  assert.equal(winner.input.parentNodeId, parent.resultNodeId)
  assert.equal(winner.input.input, 'edited a')
  await f.submit('b')
  await assert.rejects(f.accept({ ...winner, input: { ...winner.input, input: 'substitute' } }, 'forged'), { code: 'inbox-stale' })
  assert.equal(await f.records.getRun('forged'), undefined)
  await f.accept(winner, 'second')
  await f.store.block(winner, 'stale')
  assert.equal((await f.submit('a')).runId, 'second')
  const c = await f.submit('c', { runId: 'second' })
  assert.equal(c.inboxId, a.inboxId)
  await f.act(c, 'withdraw')
  const second = await f.finish('second')
  assert.equal(await f.store.claim(a.inboxId, 'first'), undefined)
  const b = await f.store.claim(a.inboxId, 'second')
  assert.equal(b.input.input, 'b')
  assert.equal(b.input.parentNodeId, second.resultNodeId)
  await f.accept(b, 'third')
  const third = await f.finish('third')
  assert.equal((await f.snapshot()).inboxes[0].currentNodeId, third.resultNodeId)
  await f.sessions.archiveSession(sessionId)
  assert.equal((await f.submit('a')).runId, 'second')
  assert.equal((await f.submit('c', { runId: 'second' })).status, 'withdrawn')
  await assert.rejects(f.submit('new'), { code: 'session-archived' })
})

test('cancelled and uncertain predecessors pause a chain without automatically repeating an admission', async t => {
  const f = await fixture(t)
  const a = await f.submit('a')
  await f.records.requestCancellation('first', 'now')
  await f.records.settleRun('first', { kind: 'cancelled' }, 'now')
  let [target] = (await f.snapshot()).inboxes
  assert.equal(target.paused, 'cancelled')
  assert.deepEqual(await f.store.ready(), [])
  await f.act(target, 'resume')
  const claim = await f.store.claim(target.id, 'first')
  assert.equal(claim.input.parentNodeId, null)
  await f.restart()
  await f.store.recover()
  ;[target] = (await f.snapshot()).inboxes
  assert.equal(target.paused, 'preparation-interrupted')
  await f.act(target, 'resume')
  const retried = await f.store.claim(target.id, 'first')
  await assert.rejects(f.accept(claim, 'stale'), { code: 'inbox-stale' })
  await f.store.block(claim, 'stale')
  await f.accept(retried, 'replacement')
  assert.equal((await f.submit('a')).id, a.id)
})

test('retrying a lost settlement acknowledgement wakes the waiting chain without adding a second node or terminal event', async t => {
  const f = await fixture(t), notifications = []
  await f.root.installComponent({ name: 'inbox-observer', apply(ctx) {
    ctx.on(inboxChangedEvent, sessionId => { notifications.push(sessionId) })
  } })
  await f.submit('next')
  const original = f.db.transaction
  f.db.transaction = async (...args) => {
    const value = await original.call(f.db, ...args)
    if (value?.id === 'first' && value.status === 'completed') throw new Error('lost after commit')
    return value
  }
  try { await assert.rejects(f.finish('first'), /lost after commit/) }
  finally { f.db.transaction = original }
  assert.deepEqual(notifications, [])
  const done = await f.finish('first')
  assert.deepEqual(notifications, [f.session.id])
  assert.equal((await f.sessions.listNodes(f.session.id, null)).nodes.length, 1)
  assert.equal((await f.sessions.getRunEvents('first')).filter(row => row.kind === 'terminal').length, 1)
  assert.equal((await f.store.claim('first', 'first')).input.parentNodeId, done.resultNodeId)
})

test('an unconfirmed exit fences only its predecessor and cannot be bypassed by resume, withdrawal or restart', async t => {
  const f = await fixture(t), queued = await f.submit('next')
  const terminal = await f.finish('first')
  const [target] = await f.store.ready()
  assert.equal(await f.store.failedExit({ ...target, previousRunId: 'wrong' }), undefined)
  assert.equal(await f.store.failedExit(target), f.session.id)
  assert.equal(await f.store.failedExit(target), undefined)
  assert.deepEqual(await f.store.ready(), [])
  assert.equal(await f.store.claim(target.id, target.previousRunId), undefined)
  const [paused] = (await f.snapshot()).inboxes
  assert.equal(paused.paused, 'exit-unconfirmed')
  await assert.rejects(f.act(paused, 'resume'), { code: 'inbox-exit-unconfirmed' })
  await assert.rejects(f.act(queued, 'edit', { input: 'change' }), { code: 'inbox-exit-unconfirmed' })
  await f.act(queued, 'withdraw')
  await f.restart()
  await f.store.recover()
  await assert.rejects(f.submit('new'), { code: 'inbox-exit-unconfirmed' })
  assert.deepEqual(await f.records.getRun('first'), terminal)
})

test('promoting appends to the exact Run in promotion order, consumption and closing are transactional', async t => {
  const f = await fixture(t)
  const queued = await f.submit('queued'), direct = await f.submit('direct', { delivery: 'steer' })
  await assert.rejects(f.act(queued, 'promote', { runId: 'unknown' }), { code: 'inbox-no-active-run' })
  await f.act(queued, 'promote', { runId: 'first' })
  await assert.rejects(f.act(direct, 'withdraw'), { code: 'inbox-stale' })
  await assert.rejects(f.records.readSteers('first', 2), { code: 'stale-run-owner' })
  const conclusion = { kind: 'completed', output: 'ok', resultRecordIds: ['reply'] }
  const steers = await f.records.readSteers('first', 1, conclusion)
  assert.deepEqual(steers.map(row => row.id), [direct.id, queued.id])
  const descriptors = { id: 'op1', kind: 'model', intent: {}, steerIds: steers.map(row => row.id) }
  await assert.rejects(f.records.startOperation('first', { ...descriptors, steerIds: [direct.id] }, 'now'), { code: 'operation-intent-conflict' })
  assert.equal(await f.records.getRunOperation('first', 'op1'), undefined)
  const late = await f.submit('late', { delivery: 'steer' })
  for (let i = 0; i < 2; i++) assert.equal(await f.records.startOperation('first', descriptors, 'now'), true)
  assert.deepEqual((await f.records.getRunOperation('first', 'op1')).start.steerIds, descriptors.steerIds)
  await f.records.observeOperation('first', 'op1', { kind: 'value', protocolCursor: {} }, 'now')
  assert.deepEqual((await f.snapshot()).messages.map(row => row.status), ['responded','responded','pending'])
  assert.deepEqual(await f.records.readSteers('first', 1), [{ id: late.id, input: 'late' }])
  await f.records.startOperation('first', { ...descriptors, id: 'op2', steerIds: [late.id] }, 'now')
  await f.records.observeOperation('first', 'op2', { kind: 'value', protocolCursor: {} }, 'now')
  assert.deepEqual(await f.records.readSteers('first', 1, conclusion), [])
  assert.deepEqual((await f.records.loadRunResumeState('first')).conclusion, conclusion)
  await assert.rejects(f.submit('too late', { delivery: 'steer' }), { code: 'inbox-no-active-run' })
  assert.equal((await f.submit('queued')).delivery, 'steer')
})

test('restart preserves skipped tool decisions and never replays an unobserved model request or retargets a Steer', async t => {
  const f = await fixture(t)
  await f.submit('queue')
  await f.records.startOperation('first', { id: 'prior', kind: 'model', intent: {} }, 'now')
  await f.records.observeOperation('first', 'prior', { kind: 'value', protocolCursor: {} }, 'now')
  const a = await f.submit('a', { delivery: 'steer' })
  const tool = { id: 'tool', kind: 'tool', intent: {}, tool: { id: 'call', name: 'view_image', arguments: { path: 'x.png' } } }
  assert.equal(await f.records.startOperation('first', tool, 'now'), 'skipped')
  await f.restart()
  const resume = await f.records.claimRunResume('first', 1, 'now')
  assert.equal(resume.state.runOwnerEpoch, 2)
  assert.equal(await f.records.startOperation('first', tool, 'now', 2), 'skipped')
  assert.equal(await f.records.getRunOperation('first', 'tool'), undefined)
  assert.deepEqual(await f.db.read(reader => reader.all('SELECT * FROM harness_computer_operations')), [])
  assert.equal((await f.sessions.getRunEvents('first')).filter(row => row.kind === 'tool-skipped').length, 1)
  await assert.rejects(f.records.startOperation('first', { ...tool, intent: { other: true } }, 'now', 2), { code: 'operation-intent-conflict' })
  assert.deepEqual(await f.records.readSteers('first', 2), [{ id: a.id, input: 'a' }])
  await f.records.startOperation('first', { id: 'call2', kind: 'model', intent: {}, steerIds: [a.id] }, 'now', 2)
  await f.submit('b', { delivery: 'steer' })
  await f.restart()
  assert.equal((await f.records.getRun('first')).status, 'interrupted')
  const { messages, inboxes } = await f.snapshot()
  assert.deepEqual(messages.map(row => row.status), ['pending', 'unknown', 'undelivered'])
  assert.equal(inboxes[0].paused, 'interrupted')
  assert.deepEqual(await f.store.ready(), [])
})

test('queue image and file retention rolls back on failure, survives expiry, and transfers or releases only its own references', async t => {
  const f = await fixture(t)
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#336699' } }).png().toBuffer()
  const { expiresAt: _old, ...image } = await joinCall(f.sessions.importImage(f.session.id, (async function* () { yield bytes })()))
  writeFileSync(join(f.directory, 'a.txt'), 'original')
  const [{ expiresAt: _expires, ...file }] = await joinCall(f.sessions.prepareProjectFiles(f.session.id, 'files', [{ kind: 'project-file', path: 'a.txt' }]))
  const refs = { images: [{ assetId: image.assetId }], files: [{ snapshotId: file.snapshotId }] }
  const owners = table => f.db.read(reader => reader.all('SELECT owner_key FROM ' + table + ' ORDER BY owner_key').map(row => row.owner_key))
  await assert.rejects(f.submit('bad', { ...refs, files: [{ snapshotId: 'missing' }] }), { code: 'file-missing' })
  assert.deepEqual(await owners('harness_image_retentions'), [])
  const a = await f.submit('use files', refs), b = await f.submit('b', refs)
  await assert.rejects(f.act(a, 'promote', { runId: 'first' }), { code: 'inbox-text-only' })
  f.advance()
  await f.act(b, 'withdraw')
  for (const table of ['harness_image_retentions', 'harness_file_retentions']) assert.deepEqual(await owners(table), ['queue-input:' + a.id])
  await f.act(a, 'withdraw')
  const [restored] = await f.records.describeImages(f.session.id, [image.assetId])
  assert.ok(restored.expiresAt)
  assert.equal((await joinCall(f.sessions.getFileSnapshot(f.session.id, file.snapshotId))).text, 'original')
  const c = await f.submit('c', refs)
  await f.finish('first')
  const claim = await f.store.claim(c.inboxId, 'first')
  const native = { schemaVersion: 3, raw: 'c', text: 'c', images: [image], files: [file], template: null }
  await assert.rejects(f.accept({ ...claim, revision: 0 }, 'forged', { input: native }), { code: 'inbox-stale' })
  for (const table of ['harness_image_retentions', 'harness_file_retentions']) assert.deepEqual(await owners(table), ['queue-input:' + c.id])
  await f.accept(claim, 'second', { input: native })
  for (const table of ['harness_image_retentions', 'harness_file_retentions']) assert.deepEqual(await owners(table), ['run-input:second'])
})
