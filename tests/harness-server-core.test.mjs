import { createComputerToolEnvironmentBinding } from '../packages/app-harness/dist/core/tool-environments/computer.js'
import { installComputerServices, installComputerWorkerStub } from './helpers/computer-services.mjs'
import { createProjectFilesComponent } from '../packages/app-harness/dist/core/project-files/component.js'
import { createImageAssetsComponent } from '../packages/app-harness/dist/core/image/component.js'
import { installTestProtocolAgents, prepareTestProgram, registerNativeRun, completeNativeRun, nativeRegistration, sessionInitialization } from './helpers/native-records.mjs'
import { createSessionComponent } from '../packages/app-harness/dist/core/session/component.js'
import { sessionServiceKey, sessionRunServiceKey } from '../packages/app-harness/dist/core/session/port.js'
import { createApplyPatchComponent } from '@anybox/computer-tools/apply-patch'
import { createFileToolsComponent } from '@anybox/computer-tools/files'
import { createProcessToolsComponent } from '@anybox/computer-tools/processes'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context, FiberState } from '@nya/core'
import { createTestHarnessServerCore } from './helpers/harness-server-core.mjs'
import { createHarnessServerApi } from '../packages/app-harness/dist/core/index.js'
import { createAgentPromptComponent } from '../packages/app-harness/dist/core/agent/prompt-binding-component.js'
import { modelsServiceKey } from '@anybox/models'
import { createRunComponent, runServiceKey } from '../packages/app-harness/dist/core/run/component.js'
import { createRunRuntimeComponent, runRuntimeServiceKey } from '../packages/app-harness/dist/core/run/runtime-component.js'
import { createProjectComponent, projectServiceKey } from '../packages/app-harness/dist/core/project/component.js'
import { createBashComponent } from '@anybox/computer-tools/bash'
import { createPromptComponent } from '../packages/app-harness/dist/core/prompt/component.js'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { localStorageServiceKey } from '../packages/storage-sqlite/dist/port.js'
import { controlledModels, modelSnapshot, deferred, ids } from './helpers/controlled-models.mjs'

const agents = [{ id: 'assistant', modelId: 'default', instructions: 'Answer briefly.' }]

test('forwarded commands resolve the current bound service, preserve call ownership and stop at closing', async t => {
  const root = new Context(), signal = new AbortController().signal, original = deferred()
  t.after(() => root.fiber.dispose())
  let closing = false
  const serviceBindings = { [projectServiceKey]: 'test.projects', [sessionServiceKey]: 'test.sessions', [runServiceKey]: 'test.runs' }
  const api = createHarnessServerApi(root, { agents, serviceBindings }, { isClosing: () => closing })
  assert.throws(() => api.listProjects(), /project service is unavailable/)
  const project = { listProjects() { assert.equal(this, project); return Promise.resolve(['project']) } }
  const owned = { result: Promise.resolve([]), done: Promise.resolve(), cancel() {} }
  const session = { searchProjectFiles(...args) { assert.equal(this, session); assert.deepEqual(args, ['s', 'needle', signal]); return owned } }
  root.provide('test.projects', project)
  root.provide('test.sessions', session)
  const release = root.provide('test.runs', { waitRun(...args) { assert.deepEqual(args, ['r', signal]); return original.promise } })
  const wait = api.waitRun
  assert.deepEqual(await api.listProjects(), ['project'])
  assert.equal(api.searchProjectFiles('s', 'needle', signal), owned)
  assert.equal(wait('r', signal), original.promise)
  await release()
  assert.throws(() => wait('r'), /run service is unavailable/)
  root.provide('test.runs', { waitRun: id => Promise.resolve('next-' + id) })
  assert.equal(await wait('r'), 'next-r')
  closing = true
  for (const call of [() => wait('r'), () => api.listProjects(), () => api.searchProjectFiles('s', 'needle')]) {
    assert.throws(call, /closing/)
  }
  original.resolve('first-r')
  assert.equal(await original.promise, 'first-r')
})

/** The application installs its Models component and SQLite before the harness server core. */
async function createHarnessServerCoreHost({ llm, databasePath, ...options }) {
  const root = new Context()
  try {
    const api = root.installComponent(llm.component())
    const database = root.installComponent(createLocalSqliteComponent(databasePath))
    await database
    await root.installComponent(createImageAssetsComponent({ directory: (databasePath) + ".images" }))
    await api
    await database
    const harness = await createTestHarnessServerCore(root, options)
    return { root, api, harness }
  } catch (error) { await root.fiber.dispose(); throw error }
}

async function createHarnessServerFixture({ llm = controlledModels(), ...options } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-harness-'))
  try {
    const host = await createHarnessServerCoreHost({ ...options, llm, databasePath: join(directory, 'harness.sqlite') })
    return {
      ...host, llm, directory,
      async close() {
        try { await host.harness.close() } finally { rmSync(directory, { recursive: true, force: true }) }
      },
    }
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
}

/** Resolves once Nya can start a consumer of the named service. */
async function serviceReady(root, name) {
  let ready
  const started = new Promise(resolve => { ready = resolve })
  const probe = root.inject([name], () => ready())
  await started
  await probe.dispose()
}

const start = async harness => {
  const session = await createSession(harness)
  return await harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Hello', idempotencyKey: 'one' })
}

async function createSession(harness, agentId = 'assistant') {
  const project = await harness.openProject(process.cwd())
  return harness.createSession(project.id, agentId)
}

async function createRootSession(root) {
  const project = await root.get(projectServiceKey).openProject(process.cwd())
  return root.get(sessionServiceKey).createSession(project.id, 'assistant')
}

test('Runs deduplicate requests and build explicit immutable history', async () => {
  const f = await createHarnessServerFixture({ agents, newId: ids(), now: () => '2026-09-23T00:00:00.000Z' })
  const { harness, llm } = f
  try {
    const session = await createSession(harness)
    assert.equal(session.id, 'id-3')
    const input = { sessionId: session.id, parentNodeId: null, input: 'Hello', idempotencyKey: 'first' }
    const run = await harness.startRun(input)
    assert.equal(run.status, 'running')
    assert.deepEqual(run.modelSnapshot, modelSnapshot())
    assert.equal((await harness.startRun(input)).id, run.id)
    assert.equal(llm.calls.length, 1)
    assert.deepEqual(llm.calls[0].input.execution.snapshot, run.modelSnapshot)
    assert.deepEqual(llm.calls[0].input.messages, [
      { role: 'system', content: 'Answer briefly.' }, { role: 'user', content: 'Hello' },
    ])
    await assert.rejects(async () => await harness.startRun({ ...input, input: 'Different' }), /idempotency key/)

    let finished = false
    const waiting = harness.waitRun(run.id).then(value => { finished = true; return value })
    llm.calls[0].result.resolve('Hi')
    await Promise.resolve()
    assert.equal(finished, false)
    assert.equal((await harness.getRun(run.id)).status, 'running')
    llm.calls[0].done.resolve()
    const completed = await waiting
    assert.equal(completed.status, 'completed')
    assert.equal(completed.output, 'Hi')
    assert.ok(completed.resultNodeId)
    assert.deepEqual((await harness.listNodes(session.id, null)).nodes.map(({ input, output }) => ({ input, output })), [{ input: 'Hello', output: 'Hi' }])

    const second = await harness.startRun({ sessionId: session.id, parentNodeId: completed.resultNodeId, input: 'Again', idempotencyKey: 'second' })
    assert.deepEqual(llm.calls[1].input.messages, [
      { role: 'system', content: 'Answer briefly.' },
      { role: 'user', content: 'Hello' }, { role: 'assistant', content: 'Hi' },
      { role: 'user', content: 'Again' },
    ])
    llm.calls[1].result.resolve('Again answered')
    llm.calls[1].done.resolve()
    assert.equal((await harness.waitRun(second.id)).status, 'completed')
    assert.equal((await harness.getNodePath(session.id, (await harness.getRun(second.id)).resultNodeId)).length, 2)
  } finally {
    for (const call of llm.calls) call.done.resolve()
    await f.close()
  }
})

test('Run admission rejects unknown models without state writes', async () => {
  const f = await createHarnessServerFixture({ agents, newId: ids() })
  try {
    const session = await createSession(f.harness)
    await assert.rejects(async () => await f.harness.startRun({
      sessionId: session.id, parentNodeId: null, input: 'Hello', idempotencyKey: 'x', modelId: 'other',
    }), /model is unavailable/)
    assert.equal(f.llm.calls.length, 0)
  } finally { await f.close() }

  const missing = await createHarnessServerFixture({ agents, newId: ids() })
  try {
    const session = await createSession(missing.harness)
    await assert.rejects(async () => await missing.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Hello', idempotencyKey: 'x', modelId: 'missing' }),
      /model is unavailable/)
    assert.equal(missing.llm.calls.length, 0)
    assert.deepEqual((await missing.harness.listNodes(session.id, null)).nodes.map(({ input, output }) => ({ input, output })), [])
  } finally { await missing.close() }
  assert.deepEqual(missing.llm.events, ['disposed'])
})

test('cancelling while RunRuntime loads a persisted Run never starts a model call', async () => {
  const f = await createHarnessServerFixture({ agents })
  const release = deferred()
  try {
    const session = await createSession(f.harness)
    const state = f.root.get(sessionRunServiceKey)
    const originalGetRun = state.getRun.bind(state)
    const loading = deferred()
    let held = false
    state.getRun = async id => {
      const value = await originalGetRun(id)
      if (!held) {
        held = true
        loading.resolve()
        await release.promise
      }
      return value
    }
    const starting = f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Race', idempotencyKey: 'race' })
    await loading.promise
    const [accepted] = await f.harness.listRuns(session.id)
    assert.equal(accepted.status, 'running')
    assert.equal((await f.harness.cancelRun(accepted.id))?.status, 'cancelling')
    release.resolve()
    assert.equal((await starting).status, 'cancelled')
    assert.equal(f.llm.calls.length, 0)
  } finally {
    release.resolve()
    await f.close()
  }
})

for (const phase of ['model call', 'settlement proposal']) {
  test(`owner cancellation during ${phase} survives revocation and waits for one durable write`, { timeout: 5000 }, async () => {
    const f = await createHarnessServerFixture({ agents })
    const records = f.root.get(sessionRunServiceKey), runtime = f.root.get(runRuntimeServiceKey)
    const write = records.requestCancellation.bind(records), entered = deferred(), release = deferred()
    const proposed = deferred(), resume = deferred()
    let writes = 0
    try {
      const run = await start(f.harness)
      if (phase === 'settlement proposal') {
        const save = records.saveRunResume.bind(records)
        records.saveRunResume = async (...args) => {
          const result = await save(...args)
          if (args[2].stage === 'settling') { proposed.resolve(); await resume.promise }
          return result
        }
        f.llm.calls[0].result.resolve('too late'); f.llm.calls[0].done.resolve()
        await proposed.promise
      }
      records.requestCancellation = async (...args) => {
        writes++
        entered.resolve()
        await release.promise
        return write(...args)
      }
      const owner = runtime.cancel(run.id, 'owner-disposed')
      await entered.promise
      const revoked = runtime.cancel(run.id, 'dependency-unavailable')
      f.llm.calls[0].done.resolve()
      resume.resolve()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal((await records.getRun(run.id)).status, 'running', 'the cancellation has not reached SQLite yet')
      const repeated = runtime.cancel(run.id, 'owner-disposed')
      release.resolve()
      await Promise.all([owner, revoked, repeated])
      assert.equal((await runtime.wait(run.id)).status, 'cancelled')
      assert.equal(writes, 1)
      assert.deepEqual((await f.harness.listNodes(run.sessionId, null)).nodes, [])
    } finally {
      release.resolve(); resume.resolve()
      f.llm.calls[0]?.done.resolve()
      await f.close()
    }
  })
}

test('shutdown, revocation and a repeated cancellation stop one owned call exactly once', { timeout: 5000 }, async () => {
  const f = await createHarnessServerFixture({ agents }), result = deferred(), done = deferred()
  const reasons = []
  try {
    const session = await createSession(f.harness), runtime = f.root.get(runRuntimeServiceKey)
    const { run, program } = await prepareTestProgram(f.root, 'one-cancel', {
      sessionId: session.id, parentNodeId: null, input: 'Wait', idempotencyKey: 'cancel',
    })
    let stopping
    await runtime.start({ runId: run.id, program: { ...program, async execute(host) {
      await host.perform({ id: 'wait', kind: 'operation', intent: {}, observe: () => ({}) }, () => {
        // Synchronous revocation can arrive before the provider hands back its call.
        stopping = runtime.cancel(run.id, 'owner-disposed')
        return { result: result.promise, done: done.promise, cancel(reason) { reasons.push(reason); result.reject(new Error('cancelled')) } }
      })
    } } })
    assert.deepEqual(reasons, ['owner-disposed'])
    await Promise.all([stopping, runtime.cancel(run.id, 'dependency-unavailable'), runtime.cancel(run.id, 'owner-disposed')])
    assert.equal((await f.harness.getRun(run.id)).status, 'cancelling')
    done.resolve()
    assert.equal((await runtime.wait(run.id)).status, 'cancelled')
    assert.deepEqual(reasons, ['owner-disposed'])
  } finally { result.resolve(); done.resolve(); await f.close() }
})

test('cancellation and close wait until the model call actually exits', async () => {
  const f = await createHarnessServerFixture({ agents, newId: ids() })
  const { harness, llm } = f
  const session = await createSession(harness)
  const run = await harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Wait', idempotencyKey: 'wait' })
  const waiting = harness.waitRun(run.id)
  assert.equal((await harness.cancelRun(run.id)).status, 'cancelling')
  assert.ok(llm.calls[0].cancellations.length > 0)
  let closed = false
  const closing = f.close().then(() => { closed = true })
  await Promise.resolve()
  assert.equal(closed, false)
  assert.ok(llm.calls[0].cancellations.length > 0)
  await assert.rejects(async () => await harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Late', idempotencyKey: 'late' }), /closing/)
  llm.calls[0].result.reject(new Error('aborted'))
  await Promise.resolve()
  assert.equal(closed, false)
  assert.deepEqual(llm.events, [])
  llm.calls[0].done.resolve()
  assert.equal((await waiting).status, 'cancelled')
  await closing
  assert.equal(closed, true)
  assert.deepEqual(llm.events, ['disposed'])
})

/** U0 assertions may fail while an exchange is held; fixture cleanup must release both operation barriers. */
async function closeUnitTestHost(host, llm, close = () => host.harness.close()) {
  for (const call of llm.calls) { call.result.resolve('fixture cleanup'); call.done.resolve() }
  try { await close() } finally { await host.root.fiber.dispose() }
}

async function withUnitAttachmentFixture(options, exercise) {
  const f = await createHarnessServerFixture(options)
  try { return await exercise(f) }
  finally { await closeUnitTestHost(f, f.llm, () => f.close()) }
}

test('accepted Runs fix the local unit attachments of this harness server', async () => {
  await withUnitAttachmentFixture({ agents, newId: ids() }, async ({ harness, llm }) => {
    const session = await createSession(harness)
    const run = await harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Hello', idempotencyKey: 'units' })
    assert.deepEqual(run.units, { schemaVersion: 1,
      models: { attachmentId: 'local:models', unitKind: 'models', unitId: 'models-local', epoch: 1, bootId: 'id-1' },
      computer: { attachmentId: 'local:computer', unitKind: 'computer', unitId: 'computer-local', epoch: 1 } })
    assert.deepEqual((await harness.getRun(run.id)).units, run.units)
    assert.deepEqual((await harness.listUnitAttachments()).map(a => [a.attachmentId, a.origin, a.state, a.epoch, a.credential]),
      [['local:computer', 'local', 'approved', 1, 'none'], ['local:models', 'local', 'approved', 1, 'none']])
    await assert.rejects(harness.revokeUnitAttachment('local:models'), { code: 'unit-attachment-local' })
    const issued = await harness.createUnitAttachCode({ unitKind: 'models', scope: { kind: 'models', access: 'execute', configurations: ['default'] } })
    assert.equal(issued.attachment.state, 'pending')
    assert.equal((await harness.revokeUnitAttachment(issued.attachment.attachmentId)).state, 'revoked')
    llm.calls[0].result.resolve('Hi'); llm.calls[0].done.resolve()
    assert.equal((await harness.waitRun(run.id)).status, 'completed')
  })
})

test('a stale unit attachment epoch settles an accepted Run on recovery instead of rebinding it', async () => {
  await withUnitAttachmentFixture({ agents }, async f => {
    const databasePath = join(f.directory, 'harness.sqlite')
    const session = await createSession(f.harness)
    const records = f.root.get(sessionRunServiceKey), units = f.root.get('harness.unit-attachments')
    const bindings = { schemaVersion: 1, models: (await units.local('models')).binding, computer: (await units.local('computer')).binding }
    const input = { sessionId: session.id, parentNodeId: null, input: 'resume', idempotencyKey: 'resume' }
    await records.registerRun('resume', input, 'now', [], modelSnapshot(), {
      ...nativeRegistration(input, modelSnapshot(), [], null, sessionInitialization(session)), units: bindings,
      access: { agentId: session.agentId, functions: [] }, selectionVersion: session.environmentSelection.version,
    })
    const request = { id: 'resume:request', exchangeId: 'resume:exchange', kind: 'request', formatVersion: 1, payload: { messages: [{ role: 'user', content: 'resume' }] } }
    const response = { id: 'resume:response', exchangeId: 'resume:exchange', kind: 'response', formatVersion: 1,
      payload: { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'saved response' } }] } }
    await records.startOperation('resume', { id: 'resume:exchange', kind: 'model', intent: {}, records: [request] }, 'now', 1)
    await records.observeOperation('resume', 'resume:exchange', { kind: 'value', records: [request, response],
      protocolCursor: { schemaVersion: 1, protocolId: 'chat-completions', exchangeId: 'resume:exchange' } }, 'now', 1)
    assert.equal((await records.listRunResumes()).length, 1)
    await f.harness.close()
    // Only direct ledger edits can invalidate a local attachment; the API refuses to revoke it.
    const patch = new Context()
    try {
      await patch.installComponent(createLocalSqliteComponent(databasePath))
      await patch.get(localStorageServiceKey).transaction(tx => tx.execute("UPDATE harness_unit_attachments SET epoch = 2 WHERE attachment_id = 'local:models'"))
    } finally { await patch.fiber.dispose() }
    const next = controlledModels()
    const reopened = await createHarnessServerCoreHost({ llm: next, agents, databasePath })
    try {
      const settled = await reopened.harness.waitRun('resume')
      assert.equal(settled.status, 'failed')
      assert.equal(settled.errorCategory, 'dependency-unavailable')
      assert.match(settled.error, /unit attachment/)
      assert.equal(next.calls.length, 0, 'no model exchange starts for a Run bound to an invalid attachment')
      assert.deepEqual(settled.units.models, { ...bindings.models })
    } finally { await closeUnitTestHost(reopened, next) }
  })
})

test('a failing unit assertion releases its pending model exchange and closes the fixture root', { timeout: 5000 }, async () => {
  let fixture
  await assert.rejects(withUnitAttachmentFixture({ agents }, async f => {
    fixture = f
    const accepted = await start(f.harness)
    assert.equal(accepted.units.models.attachmentId, 'local:models')
    assert.equal(f.llm.calls.length, 1)
    assert.fail('injected unit assertion failure while model result and done are pending')
  }), { code: 'ERR_ASSERTION', message: 'injected unit assertion failure while model result and done are pending' })
  assert.deepEqual(fixture.llm.events, ['disposed'], 'the test does not finish before the Models component exits')
  assert.equal(fixture.root.get(localStorageServiceKey), undefined)
  assert.equal(existsSync(fixture.directory), false, 'the closed fixture releases and removes its storage')
})

test('Run acceptance rejects a stale local attachment before writing a Run or starting a model exchange', async () => {
  await withUnitAttachmentFixture({ agents }, async f => {
    const session = await createSession(f.harness)
    const units = f.root.get('harness.unit-attachments'), local = units.local.bind(units)
    units.local = async kind => {
      const selected = await local(kind)
      return kind === 'models' ? { ...selected, binding: { ...selected.binding, epoch: selected.binding.epoch + 1 } } : selected
    }
    try {
      await assert.rejects(f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'stale', idempotencyKey: 'stale-units' }),
        { code: 'unit-attachment-mismatch' })
      assert.deepEqual(await f.harness.listRuns(session.id), [])
      assert.equal(f.llm.calls.length, 0)
    } finally { units.local = local }
  })
})

test('closing the application host joins its call, releases Models and storage, and lets a fresh root reopen storage', async () => {
  const f = await createHarnessServerFixture({ agents })
  const { harness, llm } = f
  try {
    const run = await start(harness)
    const waiting = harness.waitRun(run.id)
    const directRuns = f.root.get(runServiceKey)
    let closed = false
    const closing = harness.close().then(() => { closed = true })
    assert.throws(() => directRuns.startRun({ sessionId: run.sessionId, parentNodeId: null, input: 'late', idempotencyKey: 'late' }), /closing/)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(closed, false)
    assert.ok(llm.calls[0].cancellations.length > 0)
    assert.deepEqual(llm.events, [])
    llm.calls[0].result.reject(new Error('private abort detail'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(closed, false)
    assert.deepEqual(llm.events, [])
    llm.calls[0].done.resolve()
    assert.equal((await waiting).status, 'cancelled')
    await closing
    assert.deepEqual(llm.events, ['disposed'])
    assert.equal(f.root.get(modelsServiceKey), undefined)
    assert.equal(f.root.get(runServiceKey), undefined)
    assert.equal(f.root.get(localStorageServiceKey), undefined)
    await assert.rejects(async () => await createSession(harness), /closing/)

    const next = controlledModels()
    const reopened = await createHarnessServerCoreHost({ llm: next, agents, databasePath: join(f.directory, 'harness.sqlite') })
    try {
      const again = await start(reopened.harness)
      assert.deepEqual(again.modelSnapshot, modelSnapshot())
      next.calls[0].result.resolve('Reopened')
      next.calls[0].done.resolve()
      assert.equal((await reopened.harness.waitRun(again.id)).output, 'Reopened')
      await reopened.harness.close()
      assert.deepEqual(next.events, ['disposed'])
    } finally { await reopened.root.fiber.dispose() }
  } finally { await f.close() }
})

test('removing the Models component waits for the run consumer and its call', async () => {
  const root = new Context()
  const directory = mkdtempSync(join(tmpdir(), 'anybox-harness-'))
  const llm = controlledModels()
  const inputs = { newId: ids(), now: () => 'now' }
  await installComputerWorkerStub(root)
  const projects = root.installComponent(createProjectComponent(inputs))
  root.installComponent(createProjectFilesComponent(inputs))
  root.installComponent(createBashComponent())
  root.installComponent(createApplyPatchComponent())
  root.installComponent(createFileToolsComponent())
  root.installComponent(createProcessToolsComponent())
  const database = root.installComponent(createLocalSqliteComponent(join(directory, 'harness.sqlite')))
  await database
  await root.installComponent(createImageAssetsComponent({ directory: (join(directory, 'harness.sqlite')) + ".images" }))
  await installComputerServices(root, inputs)
  const sessions = root.installComponent(createSessionComponent(inputs, agents))
  const prompts = root.installComponent(createPromptComponent(inputs))
  const agentPrompts = root.installComponent(createAgentPromptComponent(inputs, agents, () => true))
  const api = root.installComponent(llm.component())
  const loop = root.installComponent(createRunRuntimeComponent(inputs, createComputerToolEnvironmentBinding()))
  await installTestProtocolAgents(root)
  const owner = root.installComponent(createRunComponent(inputs, agents))
  try {
    await Promise.all([sessions, database, api])
    await loop
    await sessions
    await prompts
    await agentPrompts
    await owner
    assert.equal(owner.state, FiberState.ACTIVE)
    const service = root.get(runServiceKey)
    const session = await createRootSession(root)
    const run = await service.startRun({ sessionId: session.id, parentNodeId: null, input: 'Work', idempotencyKey: 'key' })
    const waiting = service.waitRun(run.id)
    let disposed = false
    const stopping = api.dispose().then(() => { disposed = true })
    await llm.calls[0].cancelled.promise
    assert.equal(disposed, false)
    assert.deepEqual(llm.events, [])
    llm.calls[0].result.reject(new Error('aborted'))
    llm.calls[0].done.resolve()
    const terminal = await waiting
    assert.equal(terminal.status, 'failed')
    assert.equal(terminal.errorCategory, 'dependency-unavailable')
    await stopping
    assert.deepEqual(llm.events, ['disposed'])
    assert.equal(root.get(runServiceKey), undefined)
    assert.equal((await root.get(sessionServiceKey).getSession(session.id)).id, session.id)

    const replacement = controlledModels({ version: 'v2' })
    await root.installComponent(replacement.component())
    await loop
    await owner
    assert.equal(owner.state, FiberState.ACTIVE)
    const current = root.get(runServiceKey)
    const next = await current.startRun({ sessionId: session.id, parentNodeId: null, input: 'Again', idempotencyKey: 'next' })
    assert.equal(next.modelSnapshot.protocolVersion, 'v2')
    assert.equal(replacement.calls.length, 1)
    assert.equal(llm.calls.length, 1)
    replacement.calls[0].result.resolve('new model')
    replacement.calls[0].done.resolve()
    assert.equal((await current.waitRun(next.id)).output, 'new model')
  } finally {
    for (const call of llm.calls) call.done.resolve()
    await root.fiber.dispose()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('replacing the Models component serves only new Run keys', async () => {
  const f = await createHarnessServerFixture({ agents })
  const first = f.llm
  try {
    const session = await createSession(f.harness)
    const sessionService = f.root.get(sessionServiceKey)
    const request = { sessionId: session.id, parentNodeId: null, input: 'First', idempotencyKey: 'first' }
    const old = await f.harness.startRun(request)
    first.calls[0].result.resolve('Old')
    first.calls[0].done.resolve()
    await f.harness.waitRun(old.id)
    await f.api.dispose()
    assert.deepEqual(first.events, ['disposed'])
    const next = controlledModels({ version: 'v2' })
    await f.root.installComponent(next.component())
    await serviceReady(f.root, runServiceKey)
    assert.equal(f.root.get(sessionServiceKey), sessionService)
    assert.deepEqual(await f.harness.startRun(request), await f.harness.getRun(old.id))
    assert.equal(next.calls.length, 0)
    const fresh = await f.harness.startRun({ ...request, idempotencyKey: 'second' })
    assert.equal(fresh.modelSnapshot.protocolVersion, 'v2')
    assert.equal(next.calls.length, 1)
    next.calls[0].result.resolve('New')
    next.calls[0].done.resolve()
    assert.equal((await f.harness.waitRun(fresh.id)).output, 'New')
  } finally { await f.close() }
})

test('RunRuntime owns in-flight calls while Session and Run state survive its replacement', async () => {
  const root = new Context()
  const directory = mkdtempSync(join(tmpdir(), 'anybox-harness-'))
  const llm = controlledModels()
  const inputs = { newId: ids(), now: () => 'now' }
  await installComputerWorkerStub(root)
  const projects = root.installComponent(createProjectComponent(inputs))
  root.installComponent(createProjectFilesComponent(inputs))
  root.installComponent(createBashComponent())
  root.installComponent(createApplyPatchComponent())
  root.installComponent(createFileToolsComponent())
  root.installComponent(createProcessToolsComponent())
  const database = root.installComponent(createLocalSqliteComponent(join(directory, 'harness.sqlite')))
  await database
  await root.installComponent(createImageAssetsComponent({ directory: (join(directory, 'harness.sqlite')) + ".images" }))
  await installComputerServices(root, inputs)
  const sessions = root.installComponent(createSessionComponent(inputs, agents))
  const prompts = root.installComponent(createPromptComponent(inputs))
  const agentPrompts = root.installComponent(createAgentPromptComponent(inputs, agents, () => true))
  const api = root.installComponent(llm.component())
  const loop = root.installComponent(createRunRuntimeComponent(inputs, createComputerToolEnvironmentBinding()))
  await installTestProtocolAgents(root)
  const runs = root.installComponent(createRunComponent(inputs, agents))
  try {
    await Promise.all([sessions, database, api])
    await prompts
    await agentPrompts
    await sessions
    await loop
    await runs
    const session = await createRootSession(root)
    const run = await root.get(runServiceKey).startRun({ sessionId: session.id, parentNodeId: null, input: 'Work', idempotencyKey: 'one' })
    const waiting = root.get(runServiceKey).waitRun(run.id)
    let stopped = false
    const stopping = loop.dispose().then(() => { stopped = true })
    await llm.calls[0].cancelled.promise
    assert.equal(stopped, false)
    assert.equal((await root.get(sessionServiceKey).getSession(session.id)).id, session.id)
    assert.equal(root.get(runServiceKey), undefined)
    llm.calls[0].result.reject(new Error('aborted'))
    llm.calls[0].done.resolve()
    assert.equal((await waiting).status, 'failed')
    await stopping
    assert.equal(root.get(runRuntimeServiceKey), undefined)
    assert.deepEqual(llm.events, [])
    const replacement = root.installComponent(createRunRuntimeComponent(inputs, createComputerToolEnvironmentBinding()))
    await replacement
    await runs
    const next = await root.get(runServiceKey).startRun({ sessionId: session.id, parentNodeId: null, input: 'Next', idempotencyKey: 'two' })
    llm.calls[1].result.resolve('Done')
    llm.calls[1].done.resolve()
    assert.equal((await root.get(runServiceKey).waitRun(next.id)).status, 'completed')
  } finally {
    for (const call of llm.calls) call.done.resolve()
    await root.fiber.dispose()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('invalid input and synchronous model failure become explicit outcomes', async () => {
  const llm = controlledModels({ call() { throw new Error('model unavailable') } })
  const f = await createHarnessServerFixture({ agents, llm, newId: ids() })
  try {
    await assert.rejects(async () => await createSession(f.harness, 'missing'), /unknown agent/)
    const session = await createSession(f.harness)
    await assert.rejects(async () => await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: ' ', idempotencyKey: 'x' }), /input/)
    const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Hello', idempotencyKey: 'x' })
    const run = await f.harness.waitRun(accepted.id)
    assert.equal(run.status, 'failed')
    assert.equal(run.error, 'model provider failed')
    assert.equal(run.errorCategory, 'provider-failure')
    assert.deepEqual((await f.harness.listNodes(session.id, null)).nodes.map(({ input, output }) => ({ input, output })), [])
  } finally {
    await f.close()
  }
})

test('a result failure waits for cleanup before becoming terminal', async () => {
  const f = await createHarnessServerFixture({ agents, newId: ids() })
  const { harness, llm } = f
  try {
    const run = await start(harness)
    llm.calls[0].result.reject(new Error('model failed'))
    await Promise.resolve()
    assert.equal((await harness.getRun(run.id)).status, 'running')
    llm.calls[0].done.resolve()
    const terminal = await harness.waitRun(run.id)
    assert.equal(terminal.status, 'failed')
    assert.equal(terminal.error, 'model provider failed')
    assert.equal(terminal.errorCategory, 'provider-failure')
    assert.deepEqual((await harness.listNodes(run.sessionId, null)).nodes.map(({ input, output }) => ({ input, output })), [])
  } finally {
    for (const call of llm.calls) call.done.resolve()
    await f.close()
  }
})

test('an early cleanup rejection settles the run without its result and stays observable at close', async () => {
  const f = await createHarnessServerFixture({ agents, newId: ids() })
  const run = await start(f.harness)
  f.llm.calls[0].done.reject(new Error('secret transport detail'))
  await Promise.resolve()
  assert.equal((await f.harness.getRun(run.id)).status, 'running')
  const terminal = await f.harness.waitRun(run.id)
  assert.equal(terminal.status, 'failed')
  assert.equal(terminal.error, 'Run resources could not be released')
  assert.equal(terminal.errorCategory, 'cleanup-failure')
  assert.equal(JSON.stringify(terminal).includes('secret'), false)
  await assert.rejects(f.close())
})

test('cancellation exceptions wait for done and fail cleanup safely', async () => {
  const llm = controlledModels()
  llm.call = input => {
    const entry = { input, result: deferred(), done: deferred() }
    llm.calls.push(entry)
    return {
      result: entry.result.promise, done: entry.done.promise,
      cancel() { throw new Error('secret cancel detail') },
    }
  }
  const f = await createHarnessServerFixture({ agents, llm })
  const run = await start(f.harness)
  await f.harness.cancelRun(run.id)
  assert.equal((await f.harness.getRun(run.id)).status, 'cancelling')
  llm.calls[0].result.reject(new Error('aborted'))
  llm.calls[0].done.resolve()
  const terminal = await f.harness.waitRun(run.id)
  assert.equal(terminal.status, 'failed')
  assert.equal(terminal.errorCategory, 'cleanup-failure')
  assert.equal(JSON.stringify(terminal).includes('secret'), false)
  await assert.rejects(f.close())
})

test('harness server startup names missing services and its host releases a failed application root', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-harness-start-'))
  const file = join(directory, 'db.sqlite')
  try {
    const noStorageRoot = new Context()
    const noStorage = controlledModels()
    try {
      await noStorageRoot.installComponent(noStorage.component())
      await assert.rejects(createTestHarnessServerCore(noStorageRoot, { agents }), /waiting for (harness.image-assets|local-storage)/)
      assert.deepEqual(noStorage.events, ['disposed'])
      assert.equal(noStorageRoot.get(modelsServiceKey), undefined)
    } finally { await noStorageRoot.fiber.dispose() }

    const noApiRoot = new Context()
    try {
      await noApiRoot.installComponent(createLocalSqliteComponent(file))
      await noApiRoot.installComponent(createImageAssetsComponent({ directory: (file) + ".images" }))
      await assert.rejects(createTestHarnessServerCore(noApiRoot, { agents }), /waiting for models/)
      assert.equal(noApiRoot.get(localStorageServiceKey), undefined)
    } finally { await noApiRoot.fiber.dispose() }

    const invalidRoot = new Context()
    const invalid = controlledModels()
    try {
      await invalidRoot.installComponent(createLocalSqliteComponent(file))
      await invalidRoot.installComponent(createImageAssetsComponent({ directory: (file) + ".images" }))
      await invalidRoot.installComponent(invalid.component())
      await assert.rejects(createTestHarnessServerCore(invalidRoot, { agents: [] }), /agents/)
      assert.deepEqual(invalid.events, ['disposed'])
      assert.equal(invalidRoot.get(localStorageServiceKey), undefined)
    } finally { await invalidRoot.fiber.dispose() }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})


test('a synchronous handoff refusal settles the accepted Run and keeps its idempotency key', async () => {
  const f = await createHarnessServerFixture({ agents })
  try {
    const session = await createSession(f.harness)
    const loop = f.root.get(runRuntimeServiceKey)
    const originalStart = loop.start, exits = []
    const protocols = f.root.get('harness.protocol-agents'), prepare = protocols.prepare.bind(protocols)
    protocols.prepare = async input => {
      const program = await prepare(input)
      return { ...program, close() { exits.push('close'); return program.close() }, release() { exits.push('release'); program.release() } }
    }
    loop.start = () => { throw new Error('execution owner unavailable') }
    const input = { sessionId: session.id, parentNodeId: null, input: 'Refused', idempotencyKey: 'handoff' }
    const run = await f.harness.startRun(input)
    assert.equal(run.status, 'failed')
    assert.equal(run.errorCategory, 'dependency-unavailable')
    assert.deepEqual(exits, ['close', 'release'])
    assert.deepEqual(await f.harness.waitRun(run.id), run)
    assert.equal((await f.harness.getRunEvents(run.id)).at(-1).status, 'failed')
    assert.deepEqual((await f.harness.listNodes(session.id, null)).nodes, [])
    loop.start = originalStart
    assert.deepEqual(await f.harness.startRun(input), run)
    assert.equal(f.llm.calls.length, 0)
  } finally { await f.close() }
})

test('an execution that differs from the accepted snapshot cannot start execution', async () => {
  const f = await createHarnessServerFixture({ agents })
  try {
    const session = await createSession(f.harness)
    const records = f.root.get(sessionRunServiceKey)
    const prepared = await prepareTestProgram(f.root, 'mismatched-plan', {
      sessionId: session.id, parentNodeId: null, input: 'Mismatch', idempotencyKey: 'mismatch',
    })
    const run = prepared.run
    const program = { ...prepared.program, modelSnapshot: { ...prepared.program.modelSnapshot, protocolVersion: 'another-version' } }
    const terminal = await f.root.get(runRuntimeServiceKey).start({ runId: run.id, program })
    assert.equal(terminal.status, 'failed')
    assert.equal(terminal.errorCategory, 'model-unavailable')
    assert.equal(f.llm.calls.length, 0)
    assert.deepEqual((await f.harness.listNodes(session.id, null)).nodes, [])
    assert.deepEqual((await f.harness.getRunEvents(run.id)).map(event => event.kind), ['terminal'])
  } finally { await f.close() }
})

test('host close aborts preparation before a dependent request owner waits for its request to exit', { timeout: 5000 }, async () => {
  const entered = deferred(), released = deferred()
  const llm = controlledModels({ open: async input => { entered.resolve(); input.signal.addEventListener('abort', () => released.resolve(), { once: true }); await released.promise } })
  const f = await createHarnessServerFixture({ llm, agents }); let request
  try {
    await f.root.installComponent({ name: 'test-request-owner', inject: [runServiceKey], apply(ctx) {
      ctx.effect(() => async () => { await request?.catch(() => {}) }, 'join HTTP-like admission')
    } })
    const session = await createSession(f.harness)
    request = f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'preparing', idempotencyKey: 'preparing' })
    const rejected = assert.rejects(request)
    await entered.promise
    await f.harness.close(); await rejected
    assert.equal(llm.calls.length, 0)
  } finally { released.resolve(); await f.close() }
})
