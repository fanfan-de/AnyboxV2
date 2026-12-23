import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { createImageAssetsComponent } from '../packages/app-harness/dist/core/image/component.js'
import { createHarnessServerAgentComponents, createHarnessServerPromptComponents, requireHarnessStorage } from '../packages/app-harness/dist/core/index.js'
import { createRunComponent, runAdmissionServiceKey } from '../packages/app-harness/dist/core/run/component.js'
import { modelFailure } from '../packages/app-harness/dist/core/run/model.js'
import { controlledModels, deferred } from './helpers/controlled-models.mjs'
import { sessionInitialization } from './helpers/native-records.mjs'

// The previous owner saved the answer but had not yet sent the follow-up model request.
async function answeredQuestion(root, directory, id) {
  const records = root.get('harness.session-runs')
  const project = await root.get('harness.projects').openProject(directory)
  const session = await root.get('harness.sessions').createSession(project.id, 'assistant')
  const input = { sessionId: session.id, parentNodeId: null, input: 'Choose a database', questions: true, idempotencyKey: id }
  const initialization = sessionInitialization(session)
  const program = await root.get('harness.protocol-agents').prepare({ runId: id, sessionId: session.id, modelId: 'default',
    initialization, signal: new AbortController().signal,
    input: { schemaVersion: 3, raw: input.input, text: input.input, template: null, files: [], images: [], questions: { version: 1 } } })
  try {
    await records.registerRun(id, input, 'now', [], program.modelSnapshot, { binding: program.binding, initialization, input: program.input,
      parentContextRef: null, access: { agentId: session.agentId, functions: [] }, selectionVersion: session.environmentSelection.version })
  } finally { try { await program.close() } finally { program.release() } }
  const exchangeId = 'exchange', operationId = `${id}:tool:${exchangeId}:0`
  const call = { id: 'q', name: 'ask_user', arguments: { question: 'Which database?' } }
  const request = { id: 'req', exchangeId, kind: 'request', formatVersion: 1, payload: { messages: [{ role: 'user', content: input.input }] } }
  const response = { id: 'res', exchangeId, kind: 'response', formatVersion: 1, payload: { choices: [{ index: 0, finish_reason: 'tool_calls',
    message: { role: 'assistant', content: '', tool_calls: [{ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] } }] } }
  await records.startOperation(id, { id: exchangeId, kind: 'model', intent: request.payload, records: [request] }, 'now', 1)
  await records.observeOperation(id, exchangeId, { kind: 'value', records: [request, response],
    protocolCursor: { schemaVersion: 1, protocolId: 'chat-completions', exchangeId } }, 'now', 1)
  await records.saveRunResume(id, 1, { batch: { id: exchangeId, requests: [call], operationIds: [operationId] } }, 'now')
  await records.startOperation(id, { id: operationId, kind: 'tool', tool: call,
    intent: { name: call.name, requestId: call.id, arguments: call.arguments } }, 'now', 1)
  await records.observeOperation(id, operationId, { kind: 'value', tool: { name: call.name, result: { answer: 'SQLite' } } }, 'now', 1)
  return { records, operationId }
}

for (const [boundary, action] of [
  ['no delay', 'continue'],
  ['listRunResumes', 'shutdown'], ['claimRunResume', 'shutdown'], ['prepareResume', 'shutdown'], ['startOperation', 'shutdown'],
  ['listRunResumes', 'withdraw dependency'], ['listRunResumes', 'close admission'], ['startOperation', 'close admission'],
  ['prepareResume', 'failed cleanup'], ['before install', 'shutdown'],
]) {
  test(`answered question recovery at ${boundary}: ${action}`, { timeout: 10000 }, async t => {
    const root = new Context(), directory = await mkdtemp(join(tmpdir(), 'anybox-recovery-'))
    const lifetime = new AbortController(), entered = deferred(), release = deferred()
    t.after(async () => {
      release.resolve()
      try {
        if (action === 'failed cleanup') await assert.rejects(root.fiber.dispose())
        else await root.fiber.dispose()
      } finally { await rm(directory, { recursive: true, force: true }) }
    })
    const calls = [], models = controlledModels({ call(input) {
      calls.push(input.messages.at(-1).role)
      return { result: Promise.resolve('done'), done: Promise.resolve(), cancel() {} }
    } })
    const options = { agents: [{ id: 'assistant', modelId: 'default', instructions: 'Test.' }],
      localWorkerDirectory: join(directory, 'worker'), skillsDirectory: join(directory, 'skills') }
    await root.installComponent(createLocalSqliteComponent(join(directory, 'state.sqlite')))
    await requireHarnessStorage(root)
    await root.installComponent(createImageAssetsComponent({ directory: join(directory, 'images') }))
    await root.installComponent(models.component())
    const components = [...createHarnessServerPromptComponents(options),
      ...createHarnessServerAgentComponents(root, options, { isClosing: () => lifetime.signal.aborted, signal: lifetime.signal })]
    const admission = components.find(component => component.name === 'harness-runs')
    for (const component of components) if (component !== admission) await root.installComponent(component)
    const id = 'recovering', { records, operationId } = await answeredQuestion(root, directory, id)
    const stop = action !== 'continue'
    if (boundary === 'before install') lifetime.abort()
    else if (stop) {
      const port = boundary === 'prepareResume' ? root.get('harness.protocol-agents') : records
      const original = port[boundary].bind(port)
      port[boundary] = async (...args) => {
        if (action === 'failed cleanup') {
          entered.resolve(); await release.promise
          throw modelFailure('cleanup-failure')
        }
        const value = await original(...args)
        if (boundary !== 'startOperation' || args[1].kind === 'model') { entered.resolve(); await release.promise }
        return value
      }
    }
    const owner = root.installComponent(admission)
    await owner
    if (boundary === 'before install') {
      await root.get('harness.runs').waitRun(id)
      assert.equal(root.get(runAdmissionServiceKey).pauseIfIdle(), undefined)
    } else if (action === 'close admission' || action === 'failed cleanup') {
      // HTTP consumers can still be draining before Nya disposes Run.
      await entered.promise
      root.get(runAdmissionServiceKey).closeAdmission()
      release.resolve()
      await root.get('harness.runs').waitRun(id)
    } else if (stop) {
      await entered.promise
      if (action === 'shutdown') lifetime.abort()
      let disposed = false
      const closing = owner.dispose().then(() => { disposed = true })
      await tick()
      assert.equal(disposed, false)
      release.resolve()
      await closing
    } else await root.get('harness.runs').waitRun(id)
    const settled = await records.getRun(id)
    assert.deepEqual(calls, stop ? [] : ['tool'])
    if (action === 'withdraw dependency' || action === 'failed cleanup') {
      assert.equal(settled.status, 'failed')
      assert.equal(settled.errorCategory, action === 'failed cleanup' ? 'cleanup-failure' : 'dependency-unavailable')
    } else assert.equal(settled.status, stop ? 'cancelled' : 'completed')
    assert.equal(Boolean(settled.resultNodeId), !stop)
    const execution = await records.getRunExecution(id)
    // At startOperation the intent already exists, yet no model handle may be created.
    assert.equal(execution.modelCalls, !stop || boundary === 'startOperation' ? 2 : 1)
    assert.equal(execution.toolCalls, 1)
    assert.deepEqual((await records.getRunOperation(id, operationId)).observation.tool.result, { answer: 'SQLite' })
  })
}

for (const failure of ['scope exit', 'drain setup']) {
  test(`a failed ${failure} cannot abandon a sibling recovery during shutdown`, { timeout: 5000 }, async () => {
    const root = new Context(), entered = deferred(), sibling = deferred()
    const component = createRunComponent({ now: () => 'now', newId: () => 'id' }, [])
    const fault = new Error(failure)
    const ports = {
      'harness.session-runs': { async listRunResumes() { return [] } },
      'harness.run-runtime': { async recoverStoppedScopes() {
        return { runIds: [], done: failure === 'scope exit' ? Promise.reject(fault) : sibling.promise }
      } },
      'harness.computer-operations': { recoverCancelledRuns() {
        entered.resolve()
        if (failure === 'drain setup') throw fault
        return sibling.promise
      } },
    }
    await root.installComponent({ name: 'recovery-ports', apply(ctx) {
      for (const key of component.inject) ctx.provide(key, ports[key] ?? {})
    } })
    await root.installComponent(component)
    await entered.promise
    await tick()
    const admission = root.get(runAdmissionServiceKey)
    const busy = admission.busy(), pause = admission.pauseIfIdle()
    pause?.()
    let exited = false
    const closing = root.fiber.dispose().finally(() => { exited = true })
    const rejected = assert.rejects(closing, error => error === fault || error.errors?.includes(fault))
    await tick()
    const earlyExit = exited
    sibling.resolve()
    await rejected
    assert.equal(busy, true)
    assert.equal(pause, undefined)
    assert.equal(earlyExit, false)
  })
}
