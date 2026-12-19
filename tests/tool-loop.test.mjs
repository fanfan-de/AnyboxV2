import { createComputerToolEnvironmentBinding } from '../packages/app-harness/dist/core/tool-environments/computer.js'
import { installComputerServices, createControlledComputerWorker } from './helpers/computer-services.mjs'
import { createProjectFilesComponent } from '../packages/app-harness/dist/core/project-files/component.js'
import { createImageAssetsComponent } from '../packages/app-harness/dist/core/image/component.js'
import { installTestProtocolAgents, prepareTestProgram, registerNativeRun, completeNativeRun } from './helpers/native-records.mjs'
import { createSessionComponent } from '../packages/app-harness/dist/core/session/component.js'
import { sessionServiceKey, sessionRunServiceKey } from '../packages/app-harness/dist/core/session/port.js'
import { createApplyPatchComponent } from '@anybox/computer-tools/apply-patch'
import { createProcessToolsComponent } from '@anybox/computer-tools/processes'
import { createFileToolsComponent } from '@anybox/computer-tools/files'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@nya/core'
import { createAgentPromptComponent } from '../packages/app-harness/dist/core/agent/prompt-binding-component.js'
import { createTestHarnessServerCore } from './helpers/harness-server-core.mjs'
import { modelsServiceKey } from '@anybox/models'
import { createPromptComponent } from '../packages/app-harness/dist/core/prompt/component.js'
import { createProjectComponent, projectServiceKey } from '../packages/app-harness/dist/core/project/component.js'
import { runRuntimeServiceKey, createRunRuntimeComponent } from '../packages/app-harness/dist/core/run/runtime-component.js'
import { createRunComponent, runServiceKey } from '../packages/app-harness/dist/core/run/component.js'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { localStorageServiceKey } from '../packages/storage-sqlite/dist/port.js'
import { bashServiceKey, bashToolDefinition } from '@anybox/computer-tools/bash'
import { controlledModels, modelSnapshot, deferred } from './helpers/controlled-models.mjs'
import { nodeCommand } from './helpers/native-shell.mjs'

const agents = [{ id: 'assistant', instructions: 'Use Bash when useful.', modelId: 'default' }]

async function fixture() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-tool-loop-')))
  const root = new Context()
  const llm = controlledModels()
  try {
    await root.installComponent(llm.component())
    await root.installComponent(createLocalSqliteComponent(join(directory, 'state.sqlite')))
    await root.installComponent(createImageAssetsComponent({ directory: (join(directory, 'state.sqlite')) + ".images" }))
    const harness = await createTestHarnessServerCore(root, { agents })
    const project = await harness.openProject(directory)
    const session = await harness.createSession(project.id, 'assistant')
    return {
      directory, root, llm, harness, session,
      records: root.get(sessionRunServiceKey), sessions: root.get(sessionServiceKey),
      async close() {
        try { await harness.close() }
        finally { rmSync(directory, { recursive: true, force: true }) }
      },
    }
  } catch (error) {
    await root.fiber.dispose()
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
}

async function until(check) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('expected tool-loop progress did not occur')
}

const request = (id, command) => ({ id, name: 'bash', arguments: { command } })

test('one Bash result is persisted, returned to the model, and followed by a final answer', async () => {
  const f = await fixture()
  try {
    const run = await f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'Inspect this project', idempotencyKey: 'one' })
    assert.ok(f.llm.calls[0].input.tools.some(tool => tool.name === 'bash'))
    f.llm.calls[0].result.resolve({ status: 'completed', text: '', toolCalls: [request('tool-1', 'printf hello')] })
    f.llm.calls[0].done.resolve()
    await until(() => f.llm.calls.length === 2)
    const messages = f.llm.calls[1].input.messages
    assert.equal(messages[2].role, 'assistant')
    assert.deepEqual(messages[2].toolCalls, [request('tool-1', 'printf hello')])
    assert.equal(messages[2].tool_calls[0].id, 'tool-1')
    assert.equal(messages[3].role, 'tool')
    assert.equal(messages[3].callId, 'tool-1')
    assert.deepEqual(JSON.parse(messages[3].content),
      { exitCode: 0, signal: null, stdout: 'hello', stderr: '', truncated: false })
    f.llm.calls[1].result.resolve('The command printed hello.')
    f.llm.calls[1].done.resolve()
    const terminal = await f.harness.waitRun(run.id)
    assert.equal(terminal.status, 'completed')
    assert.equal(terminal.output, 'The command printed hello.')
    assert.deepEqual((await f.sessions.getRunEvents(run.id)).map(event => event.kind), [
      'operation-started', 'operation-observed', 'tool-started', 'tool-observed', 'operation-started', 'operation-observed',
      'operation-started', 'operation-observed', 'terminal',
    ])
    assert.deepEqual((await f.harness.listNodes(f.session.id, null)).nodes.map(({ input, output }) => ({ input, output })),
      [{ input: 'Inspect this project', output: 'The command printed hello.' }])
  } finally { for (const call of f.llm.calls) call.done.resolve(); await f.close() }
})

test('a Bash batch executes serially and returns nonzero exit codes as observations', async () => {
  const f = await fixture()
  try {
    const run = await f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'Run both', idempotencyKey: 'batch' })
    f.llm.calls[0].result.resolve({ status: 'completed', text: '', toolCalls: [
      request('first', 'printf ready > first-started; while [ ! -f release ]; do sleep 0.02; done; exit 7'),
      request('second', 'printf ready > second-started; printf second'),
    ] })
    f.llm.calls[0].done.resolve()
    await until(() => existsSync(join(f.directory, 'first-started')))
    assert.equal(existsSync(join(f.directory, 'second-started')), false)
    assert.equal(f.llm.calls.length, 1)
    writeFileSync(join(f.directory, 'release'), '')
    await until(() => f.llm.calls.length === 2)
    assert.equal(existsSync(join(f.directory, 'second-started')), true)
    const toolMessages = f.llm.calls[1].input.messages.filter(message => message.role === 'tool')
    assert.deepEqual(toolMessages.map(message => message.callId), ['first', 'second'])
    assert.equal(JSON.parse(toolMessages[0].content).exitCode, 7)
    assert.equal(JSON.parse(toolMessages[1].content).stdout, 'second')
    f.llm.calls[1].result.resolve('Both commands finished.')
    f.llm.calls[1].done.resolve()
    assert.equal((await f.harness.waitRun(run.id)).status, 'completed')
    assert.deepEqual((await f.sessions.getRunEvents(run.id)).map(event => event.kind), [
      'operation-started', 'operation-observed', 'tool-started', 'tool-observed',
      'tool-started', 'tool-observed', 'operation-started', 'operation-observed', 'operation-started', 'operation-observed', 'terminal',
    ])
  } finally { for (const call of f.llm.calls) call.done.resolve(); await f.close() }
})

test('one invalid request returns correction feedback for the complete batch before any Bash command starts', async () => {
  const f = await fixture()
  try {
    const run = await f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'Invalid batch', idempotencyKey: 'invalid' })
    f.llm.calls[0].result.resolve({ status: 'completed', text: '', toolCalls: [
      request('valid', 'printf bad > should-not-exist'),
      { id: 'invalid', name: 'other', arguments: { command: 'pwd' } },
    ] })
    f.llm.calls[0].done.resolve()
    await until(() => f.llm.calls.length === 2)
    const feedback = f.llm.calls[1].input.messages.filter(message => message.role === 'tool')
    assert.deepEqual(feedback.map(message => message.callId), ['valid', 'invalid'])
    assert.deepEqual(feedback.map(message => JSON.parse(message.content).error.reason), ['batch-rejected', 'unknown-tool'])
    assert.ok(feedback.every(message => JSON.parse(message.content).error.executed === false))
    assert.equal(existsSync(join(f.directory, 'should-not-exist')), false)
    f.llm.calls[1].result.resolve('The batch was rejected without running either command.')
    f.llm.calls[1].done.resolve()
    const terminal = await f.harness.waitRun(run.id)
    assert.equal(terminal.status, 'completed')
    assert.equal(existsSync(join(f.directory, 'should-not-exist')), false)
    assert.equal((await f.sessions.getRunEvents(run.id)).some(event => event.kind === 'tool-started'), false)
  } finally { for (const call of f.llm.calls) call.done.resolve(); await f.close() }
})

test('a Run completes multiple batches beyond the former model and Bash call limits', async () => {
  const f = await fixture()
  try {
    const run = await f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'Finish all steps', idempotencyKey: 'many-steps' })
    for (let step = 0; step < 6; step++) {
      f.llm.calls[step].result.resolve({ status: 'completed', text: '', toolCalls: Array.from({ length: step === 0 ? 5 : 1 }, (_, index) =>
        request(`call-${step}-${index}`, `printf 'step-${step}-${index}'`)) })
      f.llm.calls[step].done.resolve()
      await until(() => f.llm.calls.length === step + 2)
    }
    assert.equal(f.llm.calls[6].input.messages.filter(message => message.role === 'tool').length, 10)
    f.llm.calls[6].result.resolve('All steps completed.')
    f.llm.calls[6].done.resolve()
    const terminal = await f.harness.waitRun(run.id)
    assert.equal(terminal.status, 'completed')
    assert.equal(terminal.output, 'All steps completed.')
    const execution = await f.records.getRunExecution(run.id)
    assert.equal(execution.modelCalls, 7)
    assert.equal(execution.toolCalls, 10)
    assert.equal(execution.phase, 'terminal')
    assert.equal((await f.sessions.getRunEvents(run.id)).filter(event => event.kind === 'tool-observed').length, 10)
  } finally { for (const call of f.llm.calls) call.done.resolve(); await f.close() }
})

test('cumulative Bash output above 128 KiB permits later tools and a final answer', async () => {
  const f = await fixture()
  try {
    const run = await f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'Large output', idempotencyKey: 'output-limit' })
    f.llm.calls[0].result.resolve({ status: 'completed', text: '', toolCalls: [1, 2, 3, 4].map(number =>
      request(`call-${number}`, "printf '%*s' 65536 '' | tr ' ' a")) })
    f.llm.calls[0].done.resolve()
    await until(() => f.llm.calls.length === 2)
    const feedback = f.llm.calls[1].input.messages.filter(message => message.role === 'tool')
    assert.deepEqual(feedback.map(message => message.callId), ['call-1', 'call-2', 'call-3', 'call-4'])
    for (const message of feedback) assert.equal(JSON.parse(message.content).stdout, 'a'.repeat(65_536))
    f.llm.calls[1].result.resolve({ toolCalls: [request('after-large-output', 'printf continued')] })
    f.llm.calls[1].done.resolve()
    await until(() => f.llm.calls.length === 3)
    const last = f.llm.calls[2].input.messages.filter(message => message.role === 'tool').at(-1)
    assert.equal(last.callId, 'after-large-output')
    assert.equal(JSON.parse(last.content).stdout, 'continued')
    f.llm.calls[2].result.resolve('Large output processed.')
    f.llm.calls[2].done.resolve()
    const terminal = await f.harness.waitRun(run.id)
    assert.equal(terminal.status, 'completed')
    assert.equal(terminal.output, 'Large output processed.')
    assert.ok(terminal.resultNodeId)
    assert.equal((await f.records.loadRunResume(run.id)).state.totalToolOutputBytes, 4 * 65_536 + Buffer.byteLength('continued'))
    assert.equal((await f.sessions.getRunEvents(run.id)).filter(event => event.kind === 'tool-observed').length, 5)
  } finally { for (const call of f.llm.calls) call.done.resolve(); await f.close() }
})

test('an oversized final answer fails without adding a Session turn', async () => {
  const f = await fixture()
  try {
    const run = await f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'Too long', idempotencyKey: 'final-limit' })
    f.llm.calls[0].result.resolve('x'.repeat(65_537))
    f.llm.calls[0].done.resolve()
    const terminal = await f.harness.waitRun(run.id)
    assert.equal(terminal.status, 'failed')
    assert.equal(terminal.errorCategory, 'limit-exceeded')
    assert.deepEqual((await f.harness.listNodes(f.session.id, null)).nodes.map(({ input, output }) => ({ input, output })), [])
  } finally { for (const call of f.llm.calls) call.done.resolve(); await f.close() }
})

test('cancelling an active Bash command waits for exit and starts no subsequent tool', async () => {
  const f = await fixture()
  try {
    const run = await f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'Cancel', idempotencyKey: 'cancel' })
    f.llm.calls[0].result.resolve({ status: 'completed', text: '', toolCalls: [
      request('first', "trap 'sleep 0.3; exit' TERM; printf ready > started; while :; do sleep 1; done"),
      request('second', 'printf bad > should-not-exist'),
    ] })
    f.llm.calls[0].done.resolve()
    await until(() => existsSync(join(f.directory, 'started')))
    await f.harness.cancelRun(run.id)
    assert.equal((await f.harness.getRun(run.id)).status, 'cancelling')
    const terminal = await f.harness.waitRun(run.id)
    assert.equal(terminal.status, 'cancelled')
    assert.equal(existsSync(join(f.directory, 'should-not-exist')), false)
    assert.equal(f.llm.calls.length, 1)
    assert.deepEqual((await f.sessions.getRunEvents(run.id)).map(event => event.kind), [
      'operation-started', 'operation-observed', 'tool-started', 'tool-failed', 'operation-started', 'operation-observed', 'terminal',
    ])
  } finally { for (const call of f.llm.calls) call.done.resolve(); await f.close() }
})

test('closing Harness waits for an active Bash command to exit', async () => {
  const f = await fixture()
  const releaseExit = deferred(), actualExit = deferred()
  try {
    const bash = f.root.get(bashServiceKey), execute = bash.execute.bind(bash)
    bash.execute = input => {
      const call = execute(input)
      return { ...call, done: call.done.then(async () => { actualExit.resolve(); await releaseExit.promise }) }
    }
    const run = await f.harness.startRun({ sessionId: f.session.id, parentNodeId: null, input: 'Close', idempotencyKey: 'close-bash' })
    const waiting = f.harness.waitRun(run.id)
    f.llm.calls[0].result.resolve({ status: 'completed', text: '', toolCalls: [
      request('tool-1', nodeCommand("const fs=require('node:fs');fs.writeFileSync('pid',String(process.pid));fs.writeFileSync('started','ready');setInterval(()=>{},1000)", true)),
    ] })
    f.llm.calls[0].done.resolve()
    await until(() => existsSync(join(f.directory, 'started')))
    const pid = Number(readFileSync(join(f.directory, 'pid'), 'utf8'))
    process.kill(pid, 0)
    let closed = false
    const closing = f.harness.close().then(() => { closed = true })
    await actualExit.promise
    assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH')
    assert.equal(closed, false)
    releaseExit.resolve()
    await closing
    assert.equal(closed, true)
    assert.equal((await waiting).status, 'cancelled')
    assert.equal(f.llm.calls.length, 1)
  } finally { releaseExit.resolve(); for (const call of f.llm.calls) call.done.resolve(); await f.close() }
})

test('cancelling while the first model step starts cannot settle ahead of its call', async () => {
  const f = await fixture()
  try {
    const { program } = await prepareTestProgram(f.root, 'starting-run', {
      sessionId: f.session.id, parentNodeId: null, input: 'Cancel at startup', idempotencyKey: 'starting',
    })
    const originalGetRun = f.records.getRun.bind(f.records)
    const entered = deferred()
    const release = deferred()
    let reads = 0
    f.records.getRun = async id => {
      if (id === 'starting-run' && ++reads === 1) {
        entered.resolve()
        await release.promise
      }
      return originalGetRun(id)
    }
    const loop = f.root.get(runRuntimeServiceKey)
    const starting = loop.start({ runId: 'starting-run', program })
    await entered.promise
    await loop.cancel('starting-run', 'user-requested')
    assert.equal((await originalGetRun('starting-run')).status, 'cancelling')
    release.resolve()
    await starting
    assert.equal((await loop.wait('starting-run')).status, 'cancelled')
    assert.equal(f.llm.calls.length, 0)
  } finally { for (const call of f.llm.calls) call.done.resolve(); await f.close() }
})

test('cancelling before the first Run read finishes still reaches a terminal state', async () => {
  const f = await fixture()
  const entered = deferred()
  const release = deferred()
  try {
    const { program } = await prepareTestProgram(f.root, 'early-cancel-run', {
      sessionId: f.session.id, parentNodeId: null, input: 'Cancel before read', idempotencyKey: 'early-cancel',
    })
    const originalGetRun = f.records.getRun.bind(f.records)
    let held = false
    f.records.getRun = async id => {
      if (id === 'early-cancel-run' && !held) {
        held = true
        entered.resolve()
        await release.promise
      }
      return originalGetRun(id)
    }
    const loop = f.root.get(runRuntimeServiceKey)
    const starting = loop.start({ runId: 'early-cancel-run', program })
    await entered.promise
    await loop.cancel('early-cancel-run', 'user-requested')
    assert.equal((await originalGetRun('early-cancel-run')).status, 'cancelling')
    release.resolve()
    assert.equal((await starting).status, 'cancelled')
    assert.equal((await loop.wait('early-cancel-run')).status, 'cancelled')
    assert.equal(f.llm.calls.length, 0)
  } finally {
    release.resolve()
    for (const call of f.llm.calls) call.done.resolve()
    await f.close()
  }
})

async function stateHost(file) {
  const root = new Context()
  const inputs = { now: () => '2026-09-26T00:00:00.000Z', newId: () => 'project-1' }
  try {
    await root.installComponent(createLocalSqliteComponent(file))
    await root.installComponent(createImageAssetsComponent({ directory: (file) + ".images" }))
    await root.installComponent(createProjectComponent(inputs))
    await root.installComponent(createProjectFilesComponent(inputs))
    await installComputerServices(root, inputs)
    await root.installComponent(createSessionComponent(inputs, agents))
    return { root, records: root.get(sessionRunServiceKey), sessions: root.get(sessionServiceKey), projects: root.get(projectServiceKey) }
  } catch (error) { await root.fiber.dispose(); throw error }
}

test('a persisted Bash intent becomes interrupted on restart and is never replayed', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-tool-recovery-')))
  const file = join(directory, 'state.sqlite')
  let first
  let second
  try {
    first = await stateHost(file)
    const project = await first.projects.openProject(directory)
    await first.sessions.setAgentTools('assistant', { toolIds: ['anybox.bash'], expectedRevision: 0 })
    const session = await first.sessions.createSession(project.id, 'assistant')
    const accepted = await registerNativeRun(first.records, 'run-1', {
      sessionId: session.id, parentNodeId: null, input: 'Maybe execute', idempotencyKey: 'once',
    }, 'now', [], modelSnapshot(), { schemaVersion: 2, prompts: [], toolContractVersion: 'tool-library-v1', toolSelection: session.toolSelection,
      tools: session.toolSelection.tools.map(tool => tool.definition) })
    assert.equal(accepted.created, true)
    const tool = request('tool-1', 'printf duplicate >> marker')
    await first.records.startOperation('run-1', { id: 'tool-operation', kind: 'tool', tool, intent: tool }, 'now')
    // The process might have performed this side effect before losing its result.
    writeFileSync(join(directory, 'marker'), 'already-executed')
    await first.root.fiber.dispose()
    second = await stateHost(file)
    assert.equal((await second.records.getRun('run-1')).status, 'interrupted')
    assert.equal((await second.records.getRunExecution('run-1')).phase, 'terminal')
    assert.deepEqual((await second.sessions.getRunEvents('run-1')).map(event => event.kind), [
      'tool-started', 'interrupted',
    ])
    assert.equal((await import('node:fs')).readFileSync(join(directory, 'marker'), 'utf8'), 'already-executed')
    assert.equal((await second.records.findAcceptedRun({ sessionId: session.id, parentNodeId: null,
      input: 'Maybe execute', idempotencyKey: 'once' })).id, 'run-1')
  } finally {
    await second?.root.fiber.dispose()
    await first?.root.fiber.dispose()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the Run state migration preserves legacy completed Runs and interrupts old in-flight Runs', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-tool-migration-')))
  const root = new Context()
  const inputs = { now: () => '2026-09-26T00:00:00.000Z', newId: () => 'project-1' }
  try {
    await root.installComponent(createLocalSqliteComponent(join(directory, 'state.sqlite')))
    await root.installComponent(createImageAssetsComponent({ directory: (join(directory, 'state.sqlite')) + ".images" }))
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
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        prompts_json TEXT NOT NULL, llm_snapshot_json TEXT NOT NULL,
        output TEXT, error TEXT, error_category TEXT, UNIQUE(session_id, idempotency_key)
      )`)
      tx.execute('CREATE INDEX harness_runs_session ON harness_runs(session_id, created_at, id)')
    } }])
    await db.transaction(tx => {
      tx.execute('INSERT INTO harness_sessions VALUES (?, ?, ?, ?, ?)',
        ['session-1', project.id, 'assistant', 'old', '[{"input":"Saved","output":"Answer"}]'])
      const sql = `INSERT INTO harness_runs (id, session_id, idempotency_key, input, status,
        created_at, updated_at, prompts_json, llm_snapshot_json, output) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      const snapshot = '{"profileId":"default","configVersion":"v1"}'
      tx.execute(sql, ['completed-1', 'session-1', 'completed', 'Saved', 'completed', 'old', 'old', '[]', snapshot, 'Answer'])
      tx.execute(sql, ['running-1', 'session-1', 'running', 'Pending', 'running', 'old', 'old', '[]', snapshot, null])
    })
    await installComputerServices(root, inputs)
    await root.installComponent(createSessionComponent(inputs, agents))
    const state = root.get(sessionRunServiceKey), sessions = root.get(sessionServiceKey)
    assert.equal((await state.getRun('completed-1')).output, 'Answer')
    assert.equal((await state.getRunExecution('completed-1')).phase, 'terminal')
    assert.deepEqual(await sessions.getRunEvents('completed-1'), [])
    assert.equal((await state.getRun('running-1')).status, 'interrupted')
    assert.deepEqual((await sessions.getRunEvents('running-1')).map(event => event.kind), ['interrupted'])
  } finally { await root.fiber.dispose(); rmSync(directory, { recursive: true, force: true }) }
})

test('revoking the worker waits for its Bash done and prevents another model step', { timeout: 15000 }, async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'anybox-tool-revoke-')))
  const root = new Context()
  const llm = controlledModels()
  const bashCalls = []
  const inputs = { now: () => 'now', newId: (() => { let id = 0; return () => `id-${++id}` })() }
  try {
    await root.installComponent(createLocalSqliteComponent(join(directory, 'state.sqlite')))
    await root.installComponent(createImageAssetsComponent({ directory: (join(directory, 'state.sqlite')) + ".images" }))
    await root.installComponent(createProjectComponent(inputs))
    await root.installComponent(createProjectFilesComponent(inputs))
    await root.installComponent(llm.component())
    const bashFiber = root.installComponent({
      name: 'controlled-bash',
      inject: [projectServiceKey],
      apply(ctx) {
        ctx.provide(bashServiceKey, {
          definition: bashToolDefinition,
          execute(input) {
            const result = deferred()
            const done = deferred()
            const cancelled = deferred()
            const entry = { input, result, done, cancelled }
            bashCalls.push(entry)
            return { result: result.promise, done: done.promise,
              cancel(reason) { cancelled.resolve(reason) } }
          },
        })
      },
    })
    await bashFiber
    await root.installComponent(createApplyPatchComponent())
    await root.installComponent(createProcessToolsComponent())
    const fileTools = root.installComponent(createFileToolsComponent())
    const worker = createControlledComputerWorker(root, { inject: [bashServiceKey] })
    const { workerFiber } = await installComputerServices(root, inputs, { worker })
    await fileTools
    await root.installComponent(createSessionComponent(inputs, agents))
    await root.installComponent(createPromptComponent(inputs))
    await root.installComponent(createAgentPromptComponent(inputs, agents, () => true))
    await root.installComponent(createRunRuntimeComponent(inputs, createComputerToolEnvironmentBinding()))
    await installTestProtocolAgents(root)
    await root.installComponent(createRunComponent(inputs, agents))
    const project = await root.get(projectServiceKey).openProject(directory)
    await root.get(sessionServiceKey).setAgentTools('assistant', { toolIds: ['anybox.bash', 'codex.apply_patch'], expectedRevision: 0 })
    const session = await root.get(sessionServiceKey).createSession(project.id, 'assistant')
    const runs = root.get(runServiceKey)
    const run = await runs.startRun({ sessionId: session.id, parentNodeId: null, input: 'Use Bash', idempotencyKey: 'one' })
    const waiting = runs.waitRun(run.id)
    llm.calls[0].result.resolve({ status: 'completed', text: '', toolCalls: [request('tool-1', 'printf hello')] })
    llm.calls[0].done.resolve()
    await until(() => bashCalls.length === 1)
    bashCalls[0].result.resolve({ exitCode: 0, signal: null, stdout: 'hello', stderr: '', truncated: false })
    await Promise.resolve()
    assert.equal(llm.calls.length, 1)
    assert.equal((await root.get(sessionRunServiceKey).getRun(run.id)).status, 'running')
    let disposed = false
    const stopping = workerFiber.dispose().then(() => { disposed = true })
    assert.equal(typeof await bashCalls[0].cancelled.promise, 'string')
    assert.equal(disposed, false)
    bashCalls[0].done.resolve()
    const terminal = await waiting
    assert.equal(terminal.status, 'failed')
    assert.equal(terminal.errorCategory, 'dependency-unavailable')
    await stopping
    assert.equal(llm.calls.length, 1)
  } finally {
    for (const call of llm.calls) call.done.resolve()
    for (const call of bashCalls) call.done.resolve()
    await root.fiber.dispose()
    rmSync(directory, { recursive: true, force: true })
  }
})
