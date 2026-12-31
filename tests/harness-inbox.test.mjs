import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { createImageAssetsComponent } from '../packages/app-harness/dist/core/image/component.js'
import { inboxChangedEvent } from '../packages/app-harness/dist/core/run/notifications.js'
import { allowedProxyPath } from '../packages/app-harness/dist/client/gateway.js'
import { controlledModels } from './helpers/controlled-models.mjs'
import { createTestHarnessServerCore } from './helpers/harness-server-core.mjs'
import { createFixtureApplicationApiComponent } from './helpers/application-api.mjs'
import { installManagedModels } from './helpers/managed-models.mjs'

async function until(read) {
  for (let i = 0; i < 500; i++) {
    const value = await read()
    if (value) return value
    await delay(5)
  }
  assert.fail('Inbox did not reach the expected state')
}

async function openHarness(directory, web = false) {
  const root = new Context(), llm = controlledModels()
  await root.installComponent(createLocalSqliteComponent(join(directory, 'state.sqlite')))
  await root.installComponent(createImageAssetsComponent({ directory: join(directory, 'images') }))
  if (web) await installManagedModels(root, directory, { controlled: llm })
  else await root.installComponent(llm.component())
  const h = await createTestHarnessServerCore(root, { agents: [{ id: 'assistant', modelId: 'default', instructions: 'Original' }] })
  return { root, llm, h }
}

async function fixture(t, web = false) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-inbox-')))
  const { root, llm, h } = await openHarness(directory, web)
  const project = await h.openProject(directory)
  const { id } = await h.createSession(project.id, 'assistant')
  const finish = (index, output) => {
    llm.calls[index].result.resolve(output)
    llm.calls[index].done.resolve()
  }
  t.after(async () => {
    for (let i = 0; i < llm.calls.length; i++) finish(i, 'cleanup')
    try { await h.close() } finally { rmSync(directory, { recursive: true, force: true }) }
  })
  if (web) await root.installComponent(createFixtureApplicationApiComponent(root, h.listAgents()))
  return { root, h, id, project, llm, finish,
    start: (input, onlyIfIdle) => h.startRun({ sessionId: id, input, parentNodeId: null, idempotencyKey: input, onlyIfIdle }),
    queue: (runId, input, extra = {}) => h.submitInbox(id, { runId, delivery: 'queue', input, idempotencyKey: input, ...extra }),
    bound: key => until(async () => (await h.findInboxMessage(id, key))?.runId),
  }
}

test('queue follows its own successful nodes in FIFO order only after actual exit, even with a parallel sibling', async t => {
  const f = await fixture(t), { h, id, llm } = f
  const a = await f.start('A', true)
  await assert.rejects(f.start('ordinary', true), { code: 'inbox-busy' })
  const x = await f.start('X')
  const [b, duplicate] = await Promise.all([f.queue(a.id, 'B'), f.queue(a.id, 'B')])
  assert.equal(b.id, duplicate.id)
  const c = await f.queue(a.id, 'C')
  assert.equal(c.inboxId, b.inboxId)
  assert.ok(c.sequence > b.sequence)
  const y = await f.queue(x.id, 'Y')
  assert.notEqual(y.inboxId, b.inboxId)
  llm.calls[0].result.resolve('answer A')
  f.finish(1, 'answer X')
  const doneX = await h.waitRun(x.id), runY = await f.bound('Y')
  await until(() => llm.calls[2])
  assert.equal((await h.getRun(runY)).history.parentNodeId, doneX.resultNodeId)
  assert.equal((await h.findInboxMessage(id, 'B')).status, 'pending')
  f.finish(2, 'answer Y')
  await h.waitRun(runY)
  llm.calls[0].done.resolve()
  const doneA = await h.waitRun(a.id), runB = await f.bound('B')
  await until(() => llm.calls[3])
  assert.equal((await h.getRun(runB)).history.parentNodeId, doneA.resultNodeId)
  assert.equal((await h.findInboxMessage(id, 'C')).status, 'pending')
  f.finish(3, 'answer B')
  const doneB = await h.waitRun(runB), runC = await f.bound('C')
  await until(() => llm.calls[4])
  assert.equal((await h.getRun(runC)).history.parentNodeId, doneB.resultNodeId)
  assert.deepEqual(llm.calls[4].input.messages.filter(m => m.role !== 'system').map(m => m.content), ['A', 'answer A', 'B', 'answer B', 'C'])
  f.finish(4, 'answer C')
  const doneC = await h.waitRun(runC), snapshot = await h.getInbox(id)
  assert.equal(snapshot.inboxes.find(item => item.id === c.inboxId).currentNodeId, doneC.resultNodeId)
  assert.equal(snapshot.messages.length, 0)
  assert.equal((await h.listRuns(id)).length, 5)
})

test('cancellation pauses successors until explicit resume and stale actions cannot undo edits', async t => {
  const f = await fixture(t), { h, id, llm } = f
  const a = await f.start('A'), b = await f.queue(a.id, 'B')
  const update = { id: b.id, revision: b.revision, action: 'edit', input: 'updated' }
  await h.updateInbox(id, update)
  await assert.rejects(h.updateInbox(id, update), { code: 'inbox-stale' })
  await h.cancelRun(a.id)
  await llm.calls[0].cancelled.promise
  llm.calls[0].done.resolve()
  assert.equal((await h.waitRun(a.id)).status, 'cancelled')
  const [box] = (await h.getInbox(id)).inboxes
  assert.equal(box.paused, 'cancelled')
  await assert.rejects(h.archiveSession(id), { code: 'inbox-session-pending' })
  assert.equal(llm.calls.length, 1)
  await h.updateInbox(id, { action: 'resume', id: box.id, revision: box.revision })
  const next = await f.bound('B')
  await until(() => llm.calls[1])
  assert.equal(llm.calls[1].input.messages.at(-1).content, 'updated')
  assert.equal((await h.getRun(next)).history.parentNodeId, null)
  f.finish(1, 'success')
  await h.waitRun(next)
})

test('queue preparation errors block the head, preserve successors, and allow withdrawal without a ghost Run', async t => {
  const f = await fixture(t), { h, id } = f
  const a = await f.start('A')
  await f.queue(a.id, 'invalid', { modelId: 'unknown-model' })
  await f.queue(a.id, 'C')
  f.finish(0, 'done')
  const doneA = await h.waitRun(a.id)
  await until(async () => (await h.getInbox(id)).inboxes[0].paused)
  const snapshot = await h.getInbox(id)
  assert.equal(snapshot.messages.length, 2)
  assert.equal((await h.listRuns(id)).length, 1)
  const [bad] = snapshot.messages
  const [box] = (await h.updateInbox(id, { action: 'withdraw', id: bad.id, revision: bad.revision })).inboxes
  await h.updateInbox(id, { action: 'resume', id: box.id, revision: box.revision })
  const c = await f.bound('C')
  await until(() => f.llm.calls[1])
  assert.equal((await h.getRun(c)).history.parentNodeId, doneA.resultNodeId)
  f.finish(1, 'done')
  await h.waitRun(c)
})

test('HTTP and gateway expose scoped, idempotent Inbox writes, atomic promotion, late Steer rejection and safe continuation', async t => {
  const f = await fixture(t, true), { root, id, h } = f
  const origin = root.get('host.http').url, url = '/sessions/' + id + '/inbox'
  assert.ok(root.get('harness.http').capabilities().includes('inbox.v1'))
  const call = async (suffix, data, expected = 200) => {
    const method = data ? 'POST' : 'GET'
    assert.ok(allowedProxyPath(method, url + suffix))
    const response = await fetch(origin + '/api/v1' + url + suffix, { method, headers: { Origin: origin, 'Content-Type': 'application/json' },
      ...(data ? { body: JSON.stringify(data) } : {}) })
    const value = await response.json()
    assert.equal(response.status, expected, JSON.stringify(value))
    return value
  }
  const a = await f.start('A'), post = { delivery: 'queue', input: 'use SQLite', runId: a.id, idempotencyKey: 's' }
  const m = await call('', post)
  assert.equal((await call('/by-key/s')).id, m.id)
  await call('', { ...post, input: 'other' }, 409)
  await call('', { ...post, extra: true }, 400)
  await call('', { ...post, delivery: 'steer', modelId: 'default' }, 400)
  await call('', { ...post, inboxId: m.inboxId }, 400)
  const other = await h.createSession(f.project.id, 'assistant')
  await assert.rejects(h.submitInbox(other.id, post), { code: 'inbox-not-found' })
  const promotion = { action: 'promote', id: m.id, revision: m.revision, runId: a.id }
  await call('/actions', promotion)
  await call('/actions', promotion, 409)
  assert.equal((await call('', post)).delivery, 'steer')
  f.finish(0, 'provisional')
  const second = await until(() => f.llm.calls[1])
  assert.equal(second.input.messages.at(-1).content, 'use SQLite')
  f.finish(1, 'corrected')
  const doneA = await h.waitRun(a.id)
  assert.equal(doneA.output, 'corrected')
  assert.equal((await call('')).messages[0].status, 'responded')
  await call('', { ...post, delivery: 'steer', idempotencyKey: 'late' }, 409)
  await call('', { ...post, input: 'next', idempotencyKey: 'next' })
  const next = await f.bound('next')
  await until(() => f.llm.calls[2])
  assert.equal((await h.getRun(next)).history.parentNodeId, doneA.resultNodeId)
  f.finish(2, 'done')
  await h.waitRun(next)
  assert.equal((await h.listRuns(id)).length, 2)
})

test('an idle continuation preserves the chain across a drained queue and a lost registration acknowledgement', async t => {
  const f = await fixture(t), { h, id, llm } = f
  const records = f.root.get('harness.session-runs')
  const register = records.registerRun.bind(records)
  let registrations = 0
  records.registerRun = async (...args) => {
    const result = await register(...args)
    if (args[5].inbox && ++registrations === 1) throw new Error('lost acknowledgement after commit')
    return result
  }
  const a = await f.start('A', true), b = await f.queue(a.id, 'B')
  f.finish(0, 'answer A')
  const runB = await f.bound('B')
  await until(() => llm.calls[1])
  f.finish(1, 'answer B')
  const doneB = await h.waitRun(runB)
  const c = await h.startRun({ sessionId: id, parentNodeId: doneB.resultNodeId, onlyIfIdle: true, input: 'C', idempotencyKey: 'C' })
  const d = await f.queue(c.id, 'D'), e = await f.queue(a.id, 'E')
  assert.equal(d.inboxId, b.inboxId)
  assert.equal(e.inboxId, b.inboxId)
  assert.equal((await h.getInbox(id)).inboxes.length, 1)
  f.finish(2, 'answer C')
  for (const [index, key] of [[3, 'D'], [4, 'E']]) {
    const runId = await f.bound(key)
    const call = await until(() => llm.calls[index])
    assert.equal(call.input.messages.at(-1).content, key)
    f.finish(index, 'answer ' + key)
    await h.waitRun(runId)
  }
  assert.equal(registrations, 3)
  assert.equal((await h.listRuns(id)).length, 5)
})

test('startup finds a committed queue without a notification, shutdown waits for exit and the next startup preserves the pause', async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-inbox-restart-')))
  let current = await openHarness(directory)
  t.after(async () => {
    for (const call of current.llm.calls) { call.result.resolve('cleanup'); call.done.resolve() }
    try { await current.h.close() } finally { rmSync(directory, { recursive: true, force: true }) }
  })
  const project = await current.h.openProject(directory)
  const { id } = await current.h.createSession(project.id, 'assistant')
  const run = await current.h.startRun({ sessionId: id, parentNodeId: null, input: 'A', idempotencyKey: 'A' })
  current.llm.calls[0].result.resolve('answer A')
  current.llm.calls[0].done.resolve()
  const completed = await current.h.waitRun(run.id)
  // Store a message without a wake, as if the service stopped between commit and notification.
  await current.root.get('harness.session-runs').inbox.submit(id, { delivery: 'queue', runId: run.id, input: 'B', idempotencyKey: 'B' })
  await current.h.close()
  current = await openHarness(directory)
  const call = await until(() => current.llm.calls[0])
  assert.equal(call.input.messages.at(-1).content, 'B')
  const b = await current.h.findInboxMessage(id, 'B')
  assert.equal((await current.h.getRun(b.runId)).history.parentNodeId, completed.resultNodeId)
  await current.h.submitInbox(id, { delivery: 'queue', runId: b.runId, input: 'C', idempotencyKey: 'C' })
  let closed = false
  const shutdown = current.h.close().then(() => { closed = true })
  await call.cancelled.promise
  assert.equal(closed, false)
  call.done.resolve()
  await shutdown
  assert.equal(current.llm.calls.length, 1)
  current = await openHarness(directory)
  assert.equal((await current.h.getRun(b.runId)).status, 'cancelled')
  const snapshot = await current.h.getInbox(id)
  assert.equal(snapshot.inboxes[0].paused, 'cancelled')
  assert.deepEqual(snapshot.messages.map(m => m.input), ['C'])
  assert.equal((await current.h.listRuns(id)).length, 2)
  assert.equal(current.llm.calls.length, 0)
})

test('cancellation between Inbox registration and a lost acknowledgement still settles without calling the model', async t => {
  const f = await fixture(t), { h, id, llm } = f
  const records = f.root.get('harness.session-runs'), register = records.registerRun.bind(records)
  records.registerRun = async (...args) => {
    const receipt = await register(...args)
    if (args[5].inbox) {
      await h.cancelRun(receipt.run.id)
      throw new Error('lost acknowledgement after cancellation')
    }
    return receipt
  }
  const a = await f.start('A')
  await f.queue(a.id, 'B')
  await f.queue(a.id, 'C')
  f.finish(0, 'answer A')
  const b = await f.bound('B')
  await until(async () => (await h.getRun(b)).status === 'cancelled')
  const snapshot = await h.getInbox(id)
  assert.equal(snapshot.inboxes[0].paused, 'cancelled')
  assert.deepEqual(snapshot.messages.map(m => m.input), ['C'])
  assert.equal(llm.calls.length, 1)
})

test('nested admission pauses defer an Inbox notification until the last release', async t => {
  const f = await fixture(t), { h, id, llm, root } = f
  const a = await f.start('A')
  f.finish(0, 'done')
  await h.waitRun(a.id)
  const control = root.get('harness.run-admission')
  await until(() => !control.busy())
  const release = control.pauseIfIdle(), nested = control.pauseIfIdle()
  await assert.rejects(f.queue(a.id, 'blocked'), /closing/)
  await root.get('harness.session-runs').inbox.submit(id, { delivery: 'queue', runId: a.id, idempotencyKey: 'B', input: 'B' })
  await root.parallel(inboxChangedEvent, id)
  release()
  assert.equal(control.busy(), false)
  assert.equal((await h.findInboxMessage(id, 'B')).status, 'pending')
  nested()
  const b = await f.bound('B')
  await until(() => llm.calls[1])
  f.finish(1, 'done')
  await h.waitRun(b)
  assert.equal(llm.calls.length, 2)
})
