import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@nya/core'
import { environmentToolKey } from '@anybox/execution-environments'
import { defineTool } from '@anybox/tool-api'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { createImageAssetsComponent } from '../packages/app-harness/dist/core/image/component.js'
import { createRunRuntimeComponent } from '../packages/app-harness/dist/core/run/runtime-component.js'
import { createToolEnvironmentRegistry } from '../packages/app-harness/dist/core/tool-environments/registry.js'
import { createTestHarnessServerCore } from './helpers/harness-server-core.mjs'
import { controlledModels, deferred, modelSnapshot } from './helpers/controlled-models.mjs'
import { completedOutcome, nativeRegistration, sessionInitialization } from './helpers/native-records.mjs'

const immediate = result => ({ result: Promise.resolve(result), done: Promise.resolve(), cancel() {} })
const echo = Object.freeze({ toolId: 'sample.echo', version: '1', definition: {
  name: 'sample_echo', description: 'Echo a value from the inserted sample environment.',
  parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
} })

function environment(events, options = {}) {
  const openScope = context => {
    events.push({ kind: 'open', scopeId: context.scopeId })
    let used = false
    return {
      execute(request) {
        used = true
        events.push({ kind: 'execute', request })
        return options.execute?.(request, context) ?? immediate({ result: request.arguments.value })
      },
      hasResources: () => used,
      async cancel() { events.push({ kind: 'cancel' }); await options.cancel?.() },
      close() { events.push({ kind: 'close', aborted: context.signal.aborted }); return options.close?.() ?? immediate({ closed: true }) },
    }
  }
  return { environmentId: 'sample', resourceId: 'test-echo-service', version: '1', tools: [echo], openScope,
    ...(options.recovery === undefined ? {} : { recovery: options.recovery }), ...(options.restorable ? { restoreScope: openScope } : {}) }
}

async function echoAuthorization(f) {
  const { agentId } = f.session
  const { grants } = await f.root.get('harness.execution-environments').get(agentId)
  const grant = grants.find(value => value.tool.environmentId === 'sample' && value.tool.toolId === echo.toolId)
  assert.ok(grant, 'a trusted echo resource must have an explicit grant before direct Run registration')
  return { access: { agentId, functions: [{ name: echo.definition.name, grant }] },
    selectionVersion: f.session.environmentSelection.version }
}

async function recordPriorScope(f, runId) {
  const { access } = await echoAuthorization(f)
  const { grant } = access.functions[0]
  const { environmentId, targetId } = grant.tool
  const operationId = JSON.stringify([runId, 'scope', environmentId, targetId])
  // Model the durable receipt held by the previous process after losing its resources locally.
  await f.root.get('local-storage').transaction(tx => {
    tx.execute("INSERT INTO environment_admissions VALUES (?, ?, 'prior-runtime', 'unknown', 'run-scope')", [access.agentId, operationId])
    tx.execute('INSERT INTO environment_admission_tools VALUES (?, ?, ?, ?)', [access.agentId, operationId, environmentToolKey(grant.tool), grant.generation])
  })
}

/** Stop after durable tool admission, leaving the original native reply available for takeover. */
async function admitUnobservedTool(f, runId, admitted) {
  const records = f.root.get('harness.session-runs'), protocols = f.root.get('harness.protocol-agents')
  const input = { sessionId: f.session.id, parentNodeId: null, input: 'Recover the original tool operation', idempotencyKey: runId }
  const initialization = sessionInitialization(f.session, [], f.session.toolSelection.tools.map(tool => tool.definition))
  const controller = new AbortController()
  const program = await protocols.prepare({ runId, sessionId: f.session.id, modelId: 'default', signal: controller.signal,
    initialization, input: { schemaVersion: 1, raw: input.input, text: input.input, template: null } })
  let operationId
  try {
    await records.registerRun(runId, input, 'now', [], program.modelSnapshot,
      { binding: program.binding, initialization, input: program.input, parentContextRef: null, ...await echoAuthorization(f) })
    const executing = program.execute({ signal: controller.signal, publish() {},
      async perform(descriptor, start) {
        await records.startOperation(runId, { id: descriptor.id, kind: descriptor.kind, intent: descriptor.intent, records: descriptor.records }, 'now', 1)
        const call = start()
        let value
        try { value = await call.result } finally { await call.done }
        await records.observeOperation(runId, descriptor.id, { kind: 'value', ...descriptor.observe(value) }, 'now', 1)
        return value
      },
      async executeTools(requests, scheduling, batchId) {
        assert.equal(scheduling, 'serial')
        assert.equal(requests.length, 1)
        operationId = `${runId}:tool:${batchId}:0`
        await records.saveRunResume(runId, 1, { batch: { id: batchId, requests, operationIds: [operationId] } }, 'now')
        const request = requests[0]
        await records.startOperation(runId, { id: operationId, kind: 'tool', tool: request,
          intent: { name: request.name, requestId: request.id, arguments: request.arguments } }, 'now', 1)
        admitted(operationId)
        throw new Error('simulated Runtime loss before observing the accepted tool operation')
      },
    })
    await until(() => f.llm.calls.length === 1)
    f.llm.calls[0].result.resolve({ toolCalls: [{ id: 'original-call', name: echo.definition.name, arguments: { value: 'original argument' } }] })
    f.llm.calls[0].done.resolve()
    await executing
    assert.ok(operationId)
    assert.equal((await records.getRunOperation(runId, operationId)).observation, undefined)
  } finally { try { await program.close() } finally { program.release() } }
  return { records, protocols, operationId, resume: await records.claimRunResume(runId, 1, 'takeover') }
}

async function fixture(provider, environmentIds = ['sample']) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-tool-environment-')))
  const root = new Context(), llm = controlledModels()
  await root.installComponent(llm.component())
  await root.installComponent(createLocalSqliteComponent(join(directory, 'state.sqlite')))
  await root.installComponent(createImageAssetsComponent({ directory: join(directory, 'images') }))
  const harness = await createTestHarnessServerCore(root, {
    agents: ['assistant', 'reviewer'].map(id => ({ id, instructions: 'Use only the tools supplied by your environments.',
      modelId: 'default', environmentIds })),
    registerTools: tools => tools.register(provider),
  }, { useLoopTools: false })
  const project = await harness.openProject(directory), session = await harness.createSession(project.id, 'assistant')
  return { directory, root, llm, harness, session,
    async close(expectedFailure = false) {
      llm.calls.forEach(call => call.done.resolve())
      try { if (expectedFailure) await assert.rejects(harness.close()); else await harness.close() }
      finally { rmSync(directory, { recursive: true, force: true }) }
    },
  }
}

async function until(check) {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('tool environment did not reach the expected lifecycle boundary')
}

/** The execution boundary needs only Session records and a bound environment, never Computer services. */
async function isolatedRuntime(provider, { runId = 'standalone-environment', legacyCleanup, settlement } = {}) {
  const root = new Context(), registry = createToolEnvironmentRegistry([provider]), operations = new Map()
  const snapshot = registry.snapshot([provider.environmentId]), model = modelSnapshot()
  const initialization = { schemaVersion: 3, prompts: [], toolContractVersion: 'tool-environments-v1', toolEnvironments: snapshot,
    toolSelection: { schemaVersion: 1, tools: snapshot.environments.flatMap(environment => environment.tools) },
    tools: snapshot.environments.flatMap(environment => environment.tools.map(tool => tool.definition)) }
  const binding = { protocolId: 'chat-completions', generationId: 'isolated-generation' }
  let run = { id: runId, sessionId: 'isolated-session', status: 'running', contextVersion: 'native-local-v1',
    protocolBinding: binding, modelSnapshot: model }
  let state = { schemaVersion: 1, runOwnerEpoch: settlement ? 2 : 1, revision: 1, stage: settlement ? 'settling' : 'response',
    totalToolOutputBytes: 0, ...(settlement ? { settlement } : {}) }
  const starts = [], observations = []
  if (legacyCleanup) operations.set(legacyCleanup.start.id, structuredClone(legacyCleanup))
  const records = {
    async getRun() { return run },
    async loadRunContext() { return { projectId: 'isolated-project' } },
    async getRunOperation(_runId, id) { return operations.get(id) },
    async startOperation(_runId, start) {
      starts.push(structuredClone(start))
      const prior = operations.get(start.id)
      if (prior) assert.deepEqual(start, prior.start, 'an accepted operation identity and intent are immutable')
      else operations.set(start.id, { start: structuredClone(start) })
      return true
    },
    async observeOperation(_runId, id, observation) {
      const prior = operations.get(id)
      assert.ok(prior)
      if (prior.observation) assert.deepEqual(observation, prior.observation, 'an acknowledged receipt is immutable')
      else prior.observation = structuredClone(observation)
      observations.push({ id, observation: structuredClone(observation) })
    },
    async saveRunResume(_runId, _ownerEpoch, patch) { state = { ...state, ...patch } },
    async loadRunResumeState() { return state },
    async requestCancellation() { run = { ...run, status: 'cancelling' } },
    async settleRun(_runId, outcome) {
      run = { ...run, status: outcome.kind === 'completed' ? 'completed' : 'failed', output: outcome.output,
        ...(outcome.kind === 'completed' ? { resultNodeId: 'isolated-result' } : { errorCategory: outcome.category }) }
      return run
    },
  }
  await root.installComponent({ name: 'isolated-session-records', apply(ctx) { ctx.provide('harness.session-runs', records) } })
  await root.installComponent(createRunRuntimeComponent({ now: () => 'now', newId: () => 'isolated-operation' },
    { inject: [], bind: () => registry }))
  const runtime = root.get('harness.run-runtime')
  return { root, runtime, runId, operations, starts, observations, initialization, binding, model,
    resume: settlement ? { run, projectId: 'isolated-project', initialization, records: [], state } : undefined,
    program: {
      initialization, binding, modelSnapshot: model, signal: new AbortController().signal,
      async execute() { assert.fail('a settling recovery must not execute the program') },
      async close() { return { records: [], checkpoint: null, cleanup: 'completed' } }, release() {},
    },
    async close(failed = false) { if (failed) await assert.rejects(root.fiber.dispose()); else await root.fiber.dispose() },
  }
}

test('Runtime executes and settles an inserted environment without installing Computer Operations', { timeout: 5000 }, async () => {
  const events = [], f = await isolatedRuntime(environment(events))
  try {
    assert.equal(f.root.get('harness.computer-operations'), undefined)
    const program = { ...f.program, async execute(host) {
      const observations = await host.executeTools([{ id: 'independent-call', name: 'sample_echo', arguments: { value: 'independent result' } }], 'serial', 'independent')
      return { kind: 'completed', output: observations[0].result, resultRecordIds: ['isolated-response'] }
    } }
    await f.runtime.start({ runId: f.runId, program })
    const finished = await f.runtime.wait(f.runId)
    assert.equal(finished.status, 'completed')
    assert.equal(finished.output, 'independent result')
    assert.equal(finished.resultNodeId, 'isolated-result')
    assert.equal(events.filter(event => event.kind === 'execute').length, 1)
    assert.equal(events.filter(event => event.kind === 'close').length, 1)
    assert.equal(f.root.get('harness.computer-operations'), undefined)
    const cleanup = f.operations.get(`${f.runId}:tool-environment-scope-close`)
    assert.equal(cleanup.start.intent.kind, 'tool-environment-cleanup')
    assert.deepEqual(cleanup.observation.result, { environments: [{ environmentId: 'sample', result: { closed: true } }] })
  } finally { await f.close() }
})

for (const acknowledged of [false, true]) test(`Runtime reuses a historical Computer cleanup ${acknowledged ? 'receipt' : 'intent'} without changing its identity or raw result`, { timeout: 5000 }, async () => {
  const id = `historical-computer-close-${acknowledged}`, receipt = { processes: [{ sessionId: 7, exitCode: 0 }] }
  const start = { id: `${id}:computer-scope-close`, kind: 'operation', cleanup: true, intent: { kind: 'tool-process-cleanup' } }
  const events = [], f = await isolatedRuntime({ ...environment(events, { close: () => immediate(receipt) }), environmentId: 'computer' },
    { runId: id, legacyCleanup: { start, ...(acknowledged ? { observation: { kind: 'value', result: receipt } } : {}) },
      settlement: { kind: 'completed', output: 'saved completion', resultRecordIds: ['saved-response'], records: [], checkpoint: null } })
  try {
    await f.runtime.start({ runId: id, program: f.program, resume: f.resume })
    const finished = await f.runtime.wait(id)
    assert.equal(finished.status, 'completed')
    assert.equal(finished.output, 'saved completion')
    assert.equal(events.filter(event => event.kind === 'execute').length, 0)
    assert.equal(events.filter(event => event.kind === 'close').length, 1)
    assert.deepEqual(f.starts, [start])
    assert.equal(f.operations.has(`${id}:tool-environment-scope-close`), false)
    assert.deepEqual(f.operations.get(start.id).observation, { kind: 'value', result: receipt })
    assert.equal(f.observations.length, acknowledged ? 0 : 1)
  } finally { await f.close() }
})

test('an acknowledged historical Computer receipt cannot hide a newly failed actual exit', { timeout: 5000 }, async () => {
  const id = 'historical-computer-new-exit-failure', receipt = { processes: [{ sessionId: 7, exitCode: 0 }] }
  const start = { id: `${id}:computer-scope-close`, kind: 'operation', cleanup: true, intent: { kind: 'computer-scope-cleanup' } }
  const events = [], f = await isolatedRuntime({ ...environment(events, { close() {
    const done = Promise.reject(new Error('actual exit remains unknown')); void done.catch(() => {})
    return { result: Promise.resolve({ processes: [{ sessionId: 7, exit: 'unknown' }] }), done, cancel() {} }
  } }), environmentId: 'computer' }, { runId: id, legacyCleanup: { start, observation: { kind: 'value', result: receipt } },
    settlement: { kind: 'completed', output: 'saved success', resultRecordIds: ['saved-response'], records: [], checkpoint: null } })
  try {
    await f.runtime.start({ runId: id, program: f.program, resume: f.resume })
    const finished = await f.runtime.wait(id)
    assert.equal(finished.status, 'failed')
    assert.equal(finished.errorCategory, 'tool-cleanup-failure')
    assert.equal(finished.resultNodeId, undefined)
    assert.deepEqual(f.operations.get(start.id).observation, { kind: 'value', result: receipt })
    assert.equal(f.observations.length, 0)
    assert.equal(f.operations.has(`${id}:tool-environment-scope-close`), false)
  } finally { await f.close(true) }
})

test('an inserted non-Computer environment determines tools and runs through the native Agent loop', { timeout: 15000 }, async () => {
  const events = [], f = await fixture(environment(events))
  try {
    const run = await f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'Echo this task', idempotencyKey: 'echo' })
    assert.deepEqual(f.llm.calls[0].input.tools.map(tool => tool.name), ['sample_echo'])
    assert.deepEqual(f.session.toolEnvironments.environments.map(value => value.environmentId), ['sample'])
    f.llm.calls[0].result.resolve({ toolCalls: [{ id: 'echo-call', name: 'sample_echo', arguments: { value: 'environment result' } }] })
    f.llm.calls[0].done.resolve()
    await until(() => f.llm.calls.length === 2)
    assert.equal(JSON.parse(f.llm.calls[1].input.messages.find(message => message.role === 'tool').content), 'environment result')
    f.llm.calls[1].result.resolve('complete'); f.llm.calls[1].done.resolve()
    const finished = await f.harness.waitRun(run.id)
    assert.equal(finished.status, 'completed', JSON.stringify(finished))
    assert.ok(finished.resultNodeId)
    assert.equal(finished.units, undefined)
    const observed = (await f.harness.getRunEvents(run.id)).find(event => event.kind === 'tool-observed')
    assert.equal(observed.name, 'sample_echo'); assert.equal(observed.result, 'environment result')
    assert.equal(events.filter(event => event.kind === 'execute').length, 1)
    assert.equal(events.find(event => event.kind === 'execute').request.resuming, false)
    assert.equal(events.filter(event => event.kind === 'close').length, 1)
    assert.equal(await f.root.get('local-storage').read(reader => Number(reader.get('SELECT COUNT(*) AS count FROM harness_computer_operations').count)), 0)
  } finally { await f.close() }
})

test('a standalone tool registers by schema and executes through an authorized native Run', { timeout: 15000 }, async () => {
  const calls = []
  const tool = defineTool({ ...echo, resourceId: 'test-standalone-echo', execute(args, context) {
    calls.push({ args, operationId: context.operationId })
    return args.value
  } })
  const f = await fixture(tool, [echo.toolId])
  try {
    const run = await f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'Echo', idempotencyKey: 'standalone' })
    assert.deepEqual(f.llm.calls[0].input.tools, [echo.definition])
    f.llm.calls[0].result.resolve({ toolCalls: [{ id: 'standalone-call', name: echo.definition.name, arguments: { value: 'echoed' } }] })
    f.llm.calls[0].done.resolve()
    await until(() => f.llm.calls.length === 2)
    assert.equal(JSON.parse(f.llm.calls[1].input.messages.find(message => message.role === 'tool').content), 'echoed')
    f.llm.calls[1].result.resolve('complete'); f.llm.calls[1].done.resolve()
    assert.equal((await f.harness.waitRun(run.id)).status, 'completed')
    assert.equal(calls.length, 1)
    assert.ok(calls[0].operationId.startsWith(`${run.id}:tool:`))
    assert.equal(calls[0].args.value, 'echoed')
  } finally { await f.close() }
})

test('Runtime resumes an admitted custom operation by observing its original receipt without replaying its side effect', { timeout: 15000 }, async () => {
  const events = [], receipts = new Map()
  let executeCount = 0
  const f = await fixture(environment(events, { recovery: 'observe-existing', execute(request) {
    assert.equal(request.resuming, true)
    assert.ok(receipts.has(request.operationId), 'recovery must find the original operation')
    assert.equal(request.toolId, echo.toolId)
    assert.equal(request.version, echo.version)
    return immediate({ result: receipts.get(request.operationId) })
  } }))
  try {
    const runId = 'custom-receipt-takeover'
    const saved = await admitUnobservedTool(f, runId, operationId => {
      // The external operation completed once, but its result never reached the Run ledger.
      executeCount++
      receipts.set(operationId, 'original durable result')
    })
    await recordPriorScope(f, runId)
    assert.equal(saved.resume.state.runOwnerEpoch, 2)
    const program = await saved.protocols.prepareResume({ resume: saved.resume, signal: new AbortController().signal })
    const runtime = f.root.get('harness.run-runtime'), starting = runtime.start({ runId, program, resume: saved.resume })
    await until(() => f.llm.calls.length === 2)
    assert.equal(executeCount, 1)
    const recovered = events.filter(event => event.kind === 'execute')
    assert.equal(recovered.length, 1)
    assert.equal(recovered[0].request.operationId, saved.operationId)
    assert.equal(recovered[0].request.resuming, true)
    const feedback = f.llm.calls[1].input.messages.filter(message => message.role === 'tool')
    assert.equal(feedback.length, 1)
    assert.equal(JSON.parse(feedback[0].content), 'original durable result')
    f.llm.calls[1].result.resolve('recovered completion'); f.llm.calls[1].done.resolve()
    await starting
    const finished = await runtime.wait(runId)
    assert.equal(finished.status, 'completed')
    assert.equal(finished.output, 'recovered completion')
    assert.equal(executeCount, 1)
    assert.equal(f.llm.calls.length, 2, 'only one additional model request follows the recovered tool result')
    assert.equal((await saved.records.getRunOperation(runId, saved.operationId)).observation.tool.result, 'original durable result')
  } finally { await f.close() }
})

test('Runtime does not redispatch an admitted custom operation when its environment has no recovery contract', { timeout: 15000 }, async () => {
  const events = [], f = await fixture(environment(events, { execute() { assert.fail('an unknown operation must never be executed again') } }))
  try {
    const runId = 'custom-unknown-takeover'
    const saved = await admitUnobservedTool(f, runId, () => {})
    const program = await saved.protocols.prepareResume({ resume: saved.resume, signal: new AbortController().signal })
    const runtime = f.root.get('harness.run-runtime')
    await runtime.start({ runId, program, resume: saved.resume })
    const finished = await runtime.wait(runId)
    assert.equal(finished.status, 'failed')
    assert.equal(finished.errorCategory, 'tool-unavailable')
    assert.equal(finished.resultNodeId, undefined)
    assert.equal(events.filter(event => event.kind === 'execute').length, 0)
    assert.equal(f.llm.calls.length, 1, 'the committed native reply is restored without another model request')
    assert.equal((await saved.records.getRunOperation(runId, saved.operationId)).observation.kind, 'error')
  } finally { await f.close() }
})

test('Computer and another environment supply independent tools to the same Run', { timeout: 15000 }, async () => {
  const events = [], f = await fixture(environment(events), ['computer', 'sample'])
  try {
    writeFileSync(join(f.directory, 'environment.txt'), 'Computer bytes')
    const run = await f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'Use both environments', idempotencyKey: 'mixed' })
    assert.ok(f.llm.calls[0].input.tools.some(tool => tool.name === 'sample_echo'))
    assert.ok(f.llm.calls[0].input.tools.some(tool => tool.name === 'read_file'))
    f.llm.calls[0].result.resolve({ toolCalls: [
      { id: 'read', name: 'read_file', arguments: { file_path: 'environment.txt' } },
      { id: 'echo', name: 'sample_echo', arguments: { value: 'Other environment' } },
    ] })
    f.llm.calls[0].done.resolve()
    await until(() => f.llm.calls.length === 2)
    const feedback = f.llm.calls[1].input.messages.filter(message => message.role === 'tool')
    assert.match(feedback[0].content, /Computer bytes/)
    assert.equal(JSON.parse(feedback[1].content), 'Other environment')
    f.llm.calls[1].result.resolve('both completed'); f.llm.calls[1].done.resolve()
    assert.equal((await f.harness.waitRun(run.id)).status, 'completed')
    assert.equal(events.filter(event => event.kind === 'execute').length, 1)
  } finally { await f.close() }
})

test('cancelling a custom environment waits for the call and scope to actually exit', { timeout: 15000 }, async () => {
  const events = [], result = deferred(), exited = deferred(), closed = deferred()
  const f = await fixture(environment(events, {
    execute: () => ({ result: result.promise, done: exited.promise, cancel() { events.push({ kind: 'call-cancel' }) } }),
    cancel: () => { result.reject(Object.assign(new Error('cancelled'), { category: 'cancelled' })); return exited.promise },
    close: () => ({ result: Promise.resolve({ closed: true }), done: closed.promise, cancel() {} }),
  }))
  try {
    const run = await f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'Wait', idempotencyKey: 'cancel' })
    f.llm.calls[0].result.resolve({ toolCalls: [{ id: 'wait', name: 'sample_echo', arguments: { value: 'waiting' } }] })
    f.llm.calls[0].done.resolve()
    await until(() => events.some(event => event.kind === 'execute'))
    let settled = false
    const waiting = f.harness.waitRun(run.id).then(value => { settled = true; return value })
    await f.harness.cancelRun(run.id)
    await until(() => events.some(event => event.kind === 'call-cancel'))
    await until(() => events.some(event => event.kind === 'cancel'))
    assert.equal(settled, false)
    exited.resolve()
    await until(() => events.some(event => event.kind === 'close'))
    assert.equal(settled, false)
    assert.equal(events.find(event => event.kind === 'close').aborted, true)
    closed.resolve()
    const finished = await waiting
    assert.equal(finished.status, 'cancelled')
    assert.equal(finished.resultNodeId, undefined)
    assert.equal(f.llm.calls.length, 1)
  } finally { exited.resolve(); closed.resolve(); await f.close() }
})

test('revoking a tool while it runs waits for the real scope, preserves the other Agent and fences the old Session after regrant', { timeout: 15000 }, async () => {
  const events = [], result = deferred(), exited = deferred(), closed = deferred()
  const f = await fixture(environment(events, {
    execute: () => ({ result: result.promise, done: exited.promise, cancel() { result.reject(new Error('revoked tool')) } }),
    close: () => ({ result: Promise.resolve({ closed: true }), done: closed.promise, cancel() {} }),
  }))
  const manager = f.root.get('harness.execution-environments')
  try {
    const initial = await manager.get('assistant'), other = await manager.get('reviewer')
    const [permission] = initial.grants
    assert.equal(permission.tool.toolId, echo.toolId)
    const run = await f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'wait for echo', idempotencyKey: 'active' })
    f.llm.calls[0].result.resolve({ toolCalls: [{ id: 'echo', name: 'sample_echo', arguments: { value: 'pending' } }] })
    f.llm.calls[0].done.resolve()
    await until(() => events.some(event => event.kind === 'execute'))
    const revoke = { agentId: 'assistant', requestId: 'revoke-active', expectedRevision: initial.revision, tools: [] }
    const changed = await manager.set(revoke)
    assert.equal(changed.state, 'draining')
    assert.ok(changed.affectedCount >= 2, 'both the call and its resource-owning Run scope need exit proof')
    assert.deepEqual((await manager.get('assistant')).grants, [])
    exited.resolve()
    await until(() => events.some(event => event.kind === 'close'))
    assert.equal((await manager.observe(revoke.requestId)).state, 'draining')
    assert.deepEqual(await manager.get('reviewer'), other)
    closed.resolve()
    const finished = await f.harness.waitRun(run.id)
    assert.notEqual(finished.status, 'completed')
    assert.equal(finished.resultNodeId, undefined)
    assert.equal(f.llm.calls.length, 1)
    const observed = await manager.set(revoke)
    assert.equal(observed.state, 'completed')
    const selection = await f.harness.getAgentEnvironmentSelection('assistant')
    assert.deepEqual(selection.environmentIds, ['sample'])
    await manager.set({ agentId: 'assistant', requestId: 'new-grant', expectedRevision: changed.revision, tools: [permission.tool] })
    assert.notEqual((await manager.get('assistant')).grants[0].generation, permission.generation)
    await assert.rejects(f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'stale Session', idempotencyKey: 'stale' }),
      error => error.code === 'environment-authorization-changed')
    assert.equal(f.llm.calls.length, 1)
    const session = await f.harness.createSession(f.session.projectId, 'reviewer')
    const review = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'still authorized', idempotencyKey: 'review' })
    assert.deepEqual(f.llm.calls[1].input.tools.map(tool => tool.name), [echo.definition.name])
    f.llm.calls[1].result.resolve('reviewed'); f.llm.calls[1].done.resolve()
    assert.equal((await f.harness.waitRun(review.id)).status, 'completed')
  } finally { result.resolve({ result: 'cleanup' }); exited.resolve(); closed.resolve(); await f.close() }
})

for (const [read, failedExit] of [['loadRunResumeState', false], ['getRunOperation', false], ['loadRunResumeState', true]]) {
  test(`persistent ${read} failure still joins the environment exit (failed exit: ${failedExit})`, { timeout: 10000 }, async () => {
    const events = [], exit = deferred()
    const f = await fixture(environment(events, {
      close: () => ({ result: Promise.resolve({ closed: true }), done: exit.promise, cancel() {} }),
    }), failedExit ? ['computer', 'sample'] : ['sample'])
    const records = f.root.get('harness.session-runs'), manager = f.root.get('harness.execution-environments')
    const original = records[read]
    let releaseFailed = false
    try {
      const run = await f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'echo', idempotencyKey: 'read-failure' })
      const toolCalls = [{ id: 'echo', name: 'sample_echo', arguments: { value: 'value' } }]
      if (failedExit) {
        // The Computer target will exit, while the sample provider cannot prove exit.
        writeFileSync(join(f.directory, 'environment.txt'), 'Computer bytes')
        toolCalls.push({ id: 'read', name: 'read_file', arguments: { file_path: 'environment.txt' } })
      }
      f.llm.calls[0].result.resolve({ toolCalls })
      f.llm.calls[0].done.resolve()
      await until(() => f.llm.calls.length === 2)
      const { agentId, functions } = await records.getRunEnvironmentAccess(run.id)
      const scopes = toolCalls.map(call => {
        const { environmentId, targetId } = functions.find(route => route.name === call.name).grant.tool
        return JSON.stringify([run.id, 'scope', environmentId, targetId])
      })
      assert.deepEqual(await manager.outstandingScopes(agentId, scopes), new Set(scopes))
      let reads = 0, settled = false
      records[read] = async () => { reads++; throw new Error('storage unavailable') }
      const waiting = f.harness.waitRun(run.id).finally(() => { settled = true })
      void waiting.catch(() => {})
      f.llm.calls[1].result.resolve('must not publish'); f.llm.calls[1].done.resolve()
      await until(() => settled || events.some(event => event.kind === 'close'))
      assert.equal(settled, false, 'a read failure must not bypass close or its actual exit')
      assert.ok((await manager.outstandingTargetScopeRunIds()).includes(run.id))
      if (failedExit) { releaseFailed = true; exit.reject(new Error('no exit proof')) }
      else exit.resolve()
      const finished = await waiting
      assert.equal(reads, 1)
      assert.equal(finished.status, 'failed')
      assert.equal(finished.errorCategory, failedExit ? 'tool-cleanup-failure' : 'state-write-failure')
      assert.equal(finished.resultNodeId, undefined)
      assert.deepEqual(await manager.outstandingScopes(agentId, scopes), new Set(failedExit ? [scopes[0]] : []))
      assert.deepEqual(events.map(event => event.kind), ['open', 'execute', 'cancel', 'close'])
    } finally {
      records[read] = original
      exit.resolve()
      await f.close(releaseFailed)
    }
  })
}

test('unwritable terminal state still closes resources and releases the program lease', { timeout: 5000 }, async () => {
  const events = [], f = await isolatedRuntime(environment(events))
  const records = f.root.get('harness.session-runs'), fault = new Error('durable storage unavailable')
  try {
    const program = { ...f.program, async execute(host) {
      await host.executeTools([{ id: 'echo', name: 'sample_echo', arguments: { value: 'ok' } }], 'serial', 'sample')
      records.loadRunResumeState = async () => { throw fault }
      records.settleRun = async () => { events.push({ kind: 'commit' }); throw fault }
      return { kind: 'completed', output: 'not published', resultRecordIds: ['response'] }
    },
    async close() { events.push({ kind: 'program-close' }); return f.program.close() },
    release() { events.push({ kind: 'release' }) } }
    await f.runtime.start({ runId: f.runId, program })
    await assert.rejects(f.runtime.wait(f.runId), fault)
    assert.deepEqual(events.map(event => event.kind), ['open', 'execute', 'cancel', 'close', 'program-close', 'commit', 'commit', 'release'])
  } finally { await f.close(true) }
})

for (const fault of ['proposal', 'commit', 'acknowledgement']) {
  test(`a lost settlement ${fault} cannot cancel or reopen an already closed environment`, { timeout: 10000 }, async () => {
    const events = [], f = await fixture(environment(events))
    try {
      const run = await f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'echo', idempotencyKey: 'settle' })
      const records = f.root.get('harness.session-runs'), method = fault === 'proposal' ? 'saveRunResume' : 'settleRun'
      const original = records[method].bind(records)
      let injected = false
      records[method] = async (...args) => {
        if (injected || fault === 'proposal' && args[2].stage !== 'settling') return original(...args)
        injected = true
        if (fault === 'acknowledgement') await original(...args)
        throw new Error('lost settlement')
      }
      f.llm.calls[0].result.resolve({ toolCalls: [{ id: 'echo', name: 'sample_echo', arguments: { value: 'value' } }] })
      f.llm.calls[0].done.resolve()
      await until(() => f.llm.calls.length === 2)
      f.llm.calls[1].result.resolve('once'); f.llm.calls[1].done.resolve()
      const settled = await f.harness.waitRun(run.id)
      assert.equal(injected, true)
      assert.equal(settled.status, fault === 'acknowledgement' ? 'completed' : 'failed')
      assert.equal(settled.errorCategory, fault === 'acknowledgement' ? undefined : 'state-write-failure')
      assert.equal((await f.harness.listNodes(f.session.id, null)).nodes.length, fault === 'acknowledgement' ? 1 : 0)
      assert.deepEqual(events.map(event => event.kind), ['open', 'execute', 'close'])
    } finally { await f.close() }
  })
}

test('custom environment cleanup failure preserves partial facts and prevents a successful node', { timeout: 15000 }, async () => {
  const events = [], partial = { remaining: 'resource-1' }
  const f = await fixture(environment(events, { close: () => {
    const done = Promise.reject(new Error('resource did not exit')); void done.catch(() => {})
    return { result: Promise.resolve(partial), done, cancel() {} }
  } }))
  try {
    const run = await f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'cleanup', idempotencyKey: 'cleanup' })
    f.llm.calls[0].result.resolve({ toolCalls: [{ id: 'echo', name: 'sample_echo', arguments: { value: 'done' } }] }); f.llm.calls[0].done.resolve()
    await until(() => f.llm.calls.length === 2)
    f.llm.calls[1].result.resolve('must not publish'); f.llm.calls[1].done.resolve()
    const finished = await f.harness.waitRun(run.id)
    assert.equal(finished.status, 'failed'); assert.equal(finished.errorCategory, 'tool-cleanup-failure')
    assert.equal(finished.resultNodeId, undefined)
    const rows = await f.root.get('local-storage').read(reader => reader.all('SELECT intent_json, observation_json FROM harness_run_operations WHERE run_id = ?', [run.id]))
    const cleanup = rows.find(row => JSON.parse(row.intent_json).kind === 'tool-environment-cleanup')
    const fact = JSON.parse(cleanup.observation_json)
    assert.equal(fact.kind, 'cleanup-failed')
    assert.deepEqual(fact.result.environments, [{ environmentId: 'sample', result: partial }])
  } finally { await f.close(true) }
})

test('a recovered success proposal cannot override a newly failed environment exit', { timeout: 15000 }, async () => {
  const events = [], f = await fixture(environment(events, { restorable: true, close: () => {
    const done = Promise.reject(new Error('old environment exit is unknown')); void done.catch(() => {})
    return { result: Promise.resolve({ remaining: true }), done, cancel() {} }
  } }))
  let failedCleanup = false
  try {
    const records = f.root.get('harness.session-runs'), id = 'settling-environment-run'
    const input = { sessionId: f.session.id, parentNodeId: null, input: 'resume cleanup', idempotencyKey: id }
    const initialization = sessionInitialization(f.session, [], f.session.toolSelection.tools.map(tool => tool.definition))
    const registration = { ...nativeRegistration(input, modelSnapshot(), [], null, initialization), ...await echoAuthorization(f) }
    await records.registerRun(id, input, 'now', [], modelSnapshot(), registration)
    const settlement = completedOutcome(id, 'saved success')
    await records.startOperation(id, { id: `exchange:${id}`, kind: 'model', intent: {}, records: [settlement.records[0]] }, 'now', 1)
    await records.observeOperation(id, `exchange:${id}`, { kind: 'value', records: settlement.records,
      protocolCursor: { schemaVersion: 1, protocolId: 'chat-completions', exchangeId: `exchange:${id}` } }, 'now', 1)
    await records.saveRunResume(id, 1, { stage: 'settling', settlement }, 'now')
    await recordPriorScope(f, id)
    const resume = await records.claimRunResume(id, 1, 'takeover')
    const program = { initialization, binding: registration.binding, modelSnapshot: modelSnapshot(), input: registration.input,
      signal: new AbortController().signal,
      async execute() { assert.fail('settling recovery must not execute the model') },
      async close() { return { records: [], checkpoint: null, cleanup: 'completed' } }, release() {},
    }
    const finished = await f.root.get('harness.run-runtime').start({ runId: id, program, resume })
    failedCleanup = finished.errorCategory === 'tool-cleanup-failure'
    assert.equal(finished.status, 'failed'); assert.equal(finished.errorCategory, 'tool-cleanup-failure')
    assert.equal(finished.resultNodeId, undefined)
    assert.equal(f.llm.calls.length, 0)
    assert.equal(events.filter(event => event.kind === 'close').length, 1)
  } finally { await f.close(failedCleanup) }
})

test('a Runtime that takes over a Run waits again on its unobserved ask_user call and continues with the answer', { timeout: 15000 }, async () => {
  const f = await fixture(environment([]))
  try {
    const runId = 'question-takeover'
    const records = f.root.get('harness.session-runs'), protocols = f.root.get('harness.protocol-agents')
    const input = { sessionId: f.session.id, parentNodeId: null, input: 'Ask before choosing a branch', idempotencyKey: runId, questions: true }
    const initialization = sessionInitialization(f.session, [], f.session.toolSelection.tools.map(tool => tool.definition))
    const controller = new AbortController()
    const program = await protocols.prepare({ runId, sessionId: f.session.id, modelId: 'default', signal: controller.signal, initialization,
      input: { schemaVersion: 3, raw: input.input, text: input.input, images: [], files: [], template: null, questions: { version: 1 } } })
    let operationId
    try {
      await records.registerRun(runId, input, 'now', [], program.modelSnapshot,
        { binding: program.binding, initialization, input: program.input, parentContextRef: null, ...await echoAuthorization(f) })
      const executing = program.execute({ signal: controller.signal, publish() {},
        async perform(descriptor, start) {
          await records.startOperation(runId, { id: descriptor.id, kind: descriptor.kind, intent: descriptor.intent, records: descriptor.records }, 'now', 1)
          const call = start()
          let value
          try { value = await call.result } finally { await call.done }
          await records.observeOperation(runId, descriptor.id, { kind: 'value', ...descriptor.observe(value) }, 'now', 1)
          return value
        },
        async executeTools(requests, _scheduling, batchId) {
          operationId = `${runId}:tool:${batchId}:0`
          await records.saveRunResume(runId, 1, { batch: { id: batchId, requests, operationIds: [operationId] } }, 'now')
          const request = requests[0]
          await records.startOperation(runId, { id: operationId, kind: 'tool', tool: request,
            intent: { name: request.name, requestId: request.id, arguments: request.arguments } }, 'now', 1)
          throw new Error('simulated Runtime loss while the question waits')
        },
      })
      await until(() => f.llm.calls.length === 1)
      assert.ok(f.llm.calls[0].input.tools.some(tool => tool.name === 'ask_user'))
      f.llm.calls[0].result.resolve({ toolCalls: [{ id: 'question', name: 'ask_user', arguments: { question: 'Which branch?' } }] })
      f.llm.calls[0].done.resolve()
      await executing
      assert.equal((await records.getRunOperation(runId, operationId)).observation, undefined)
    } finally { try { await program.close() } finally { program.release() } }

    const resume = await records.claimRunResume(runId, 1, 'takeover')
    const resumed = await protocols.prepareResume({ resume, signal: new AbortController().signal })
    const runtime = f.root.get('harness.run-runtime')
    await runtime.start({ runId, program: resumed, resume })
    assert.equal(f.llm.calls.length, 1, 'the new owner asks again instead of repeating the model request')
    assert.deepEqual(await runtime.answer(runId, 'question', 'main'), { requestId: 'question', answer: 'main' })
    assert.deepEqual((await records.getRunOperation(runId, operationId)).observation.tool.result, { answer: 'main' })
    await until(() => f.llm.calls.length === 2)
    const feedback = f.llm.calls[1].input.messages.filter(message => message.role === 'tool')
    assert.deepEqual(feedback.map(message => JSON.parse(message.content)), [{ answer: 'main' }])
    f.llm.calls[1].result.resolve('continued on main'); f.llm.calls[1].done.resolve()
    const finished = await runtime.wait(runId)
    assert.equal(finished.status, 'completed')
    assert.equal(finished.output, 'continued on main')
  } finally { await f.close() }
})
