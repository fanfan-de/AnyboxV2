import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context, FiberState } from '@nya/core'
import { modelsConfigStoragePaths } from '@anybox/models/config-paths'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { createApplicationRuntime } from '../packages/application-api/dist/nya.js'
import { createHarnessServerRuntime } from '../packages/app-harness/dist/server-runtime.js'
import { parseHarnessServerConfig } from '../packages/app-harness/dist/server-config.js'
import { installHarnessServerCore, createHarnessServerAgentComponents } from '../packages/app-harness/dist/core/index.js'
import { createImageAssetsComponent } from '../packages/app-harness/dist/core/image/component.js'
import { runAdmissionServiceKey } from '../packages/app-harness/dist/core/run/component.js'
import { mcpEnvironmentServiceKey } from '../packages/app-harness/dist/core/tool-environments/mcp.js'
import { controlledModels, deferred } from './helpers/controlled-models.mjs'

const agents = [{ id: 'assistant', modelId: 'default', instructions: 'Test.' }]
async function fixture(t, integration) {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-product-runtime-'))
  const root = new Context()
  const config = parseHarnessServerConfig({ ANYBOX_HARNESS_DATABASE: join(directory, 'harness.sqlite'), ANYBOX_MODELS_DATABASE: join(directory, 'models.sqlite') })
  await root.installComponent(createLocalSqliteComponent(config.harnessDatabasePath))
  const secrets = new Map()
  const runtime = createHarnessServerRuntime(root, config, { authenticated: false, models: { catalogAutoRefresh: false,
    openEntry(namespace, id) { const key = `${namespace}:${id}`; return {
      getPassword: async () => secrets.get(key), setPassword: async value => { secrets.set(key, value) }, deleteCredential: async () => secrets.delete(key),
    } },
  } }, integration)
  t.after(async () => { runtime.closeAdmission(); await runtime.awaitIdle(); await root.fiber.dispose(); await rm(directory, { recursive: true, force: true }) })
  return { root, config, runtime, directory }
}

test('harness server owns its full installation and reopening preserves data in the host database', async t => {
  const { root, config, runtime } = await fixture(t)
  const workerDirectory = `${config.harnessDatabasePath}.computer-worker`
  assert.equal(runtime.inspect(), 'disabled')
  assert.equal(existsSync(config.modelsDatabasePath), false)
  for (const path of modelsConfigStoragePaths(config.modelsConfigPath)) assert.equal(existsSync(path), false)
  await runtime.open()
  assert.equal(runtime.inspect(), 'active')
  assert.equal(root.get('app.activity'), undefined, 'business startup requires no Anybox activity service')
  assert.equal(root.get('host.access'), undefined, 'business startup requires no Anybox authentication service')
  for (const key of ['models', 'models.catalog', 'harness.prompts', 'harness.sessions', 'harness.computers', 'harness.workspaces', 'harness.computer-operations', 'computer.worker', 'harness.http']) assert.ok(root.get(key), key)
  for (const key of ['tools.bash', 'tools.apply-patch', 'tools.processes', 'tools.files']) assert.equal(root.get(key), undefined, `${key} is owned by the independent worker`)
  const components = createHarnessServerAgentComponents(root, { agents }, { isClosing: () => false })
  assert.deepEqual(components.find(component => component.name === 'harness-run-runtime').inject,
    ['harness.session-runs', 'harness.execution-environments', 'harness.skills', 'harness.scripts', 'harness.computer-operations',
      'harness.unit-attachments', 'harness.unit-transport', 'computer.local-worker', mcpEnvironmentServiceKey])
  assert.ok(components.find(component => component.name === 'harness-computer-operations').inject.includes('computer.worker'))
  assert.equal(components.some(component => component.inject?.some(key => key.startsWith('tools.'))), false, 'Authority execution depends on durable operations, not worker tool services')
  assert.equal(existsSync(workerDirectory), false, 'opening Authority installs the proxy without activating a worker')
  const models = root.get('models'), prompts = root.get('harness.prompts'), mcp = root.get(mcpEnvironmentServiceKey)
  assert.deepEqual(mcp.connections(), [])
  const prompt = await prompts.createPrompt('owner', { name: 'Remember', kind: 'context', role: 'user', content: 'Keep this content' })
  await runtime.open(); assert.equal(root.get('models'), models)
  await runtime.stop()
  assert.equal(runtime.inspect(), 'disabled'); assert.equal(root.get('models'), undefined)
  assert.equal(root.get('harness.sessions'), undefined); assert.equal(root.get('harness.http'), undefined)
  assert.equal(root.get('computer.worker'), undefined); assert.equal(root.get('harness.computer-operations'), undefined)
  assert.equal(root.get(mcpEnvironmentServiceKey), undefined)
  assert.equal(existsSync(workerDirectory), false)
  assert.ok(root.get('local-storage')); assert.equal(root.fiber.state, FiberState.ACTIVE)
  await runtime.open()
  assert.notEqual(root.get('models'), models)
  assert.notEqual(root.get(mcpEnvironmentServiceKey), mcp)
  assert.deepEqual(root.get(mcpEnvironmentServiceKey).connections(), [])
  assert.equal(root.get('harness.prompts').getPrompt('owner', prompt.id).draft.content, 'Keep this content')
  assert.ok(root.get('computer.worker')); assert.ok(root.get('harness.computer-operations'))
  assert.equal(existsSync(workerDirectory), false, 'reopening Authority still does not allocate execution resources')
})

test('Run admission protects preparation and real exit, and installation close leaves the root dependencies alive', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-run-admission-')), root = new Context()
  const entering = deferred(), releaseOpen = deferred()
  const models = controlledModels({ open: async () => { entering.resolve(); await releaseOpen.promise } })
  await root.installComponent(models.component())
  await root.installComponent(createLocalSqliteComponent(join(directory, 'harness.sqlite')))
  await root.installComponent(createImageAssetsComponent({ directory: join(directory, 'images') }))
  const workerDirectory = join(directory, 'computer-worker')
  const installation = await installHarnessServerCore(root, { agents, localWorkerDirectory: workerDirectory }), harness = installation.api
  const computerOperations = root.get('harness.computer-operations'), workerProxy = root.get('computer.worker')
  assert.ok(computerOperations); assert.ok(workerProxy)
  for (const key of ['tools.bash', 'tools.apply-patch', 'tools.processes', 'tools.files']) assert.equal(root.get(key), undefined)
  t.after(async () => {
    releaseOpen.resolve()
    for (const call of models.calls) { call.result.resolve('done'); call.done.resolve() }
    await root.fiber.dispose(); await rm(directory, { recursive: true, force: true })
  })
  const project = await harness.openProject(directory), session = await harness.createSession(project.id, 'assistant')
  const control = root.get(runAdmissionServiceKey)
  const input = { sessionId: session.id, parentNodeId: null, input: 'hello', idempotencyKey: 'prepare' }
  const starting = harness.startRun(input)
  assert.equal(control.busy(), true)
  assert.equal(control.pauseIfIdle(), undefined)
  await entering.promise
  assert.equal(control.pauseIfIdle(), undefined)
  releaseOpen.resolve()
  const run = await starting
  assert.equal(control.pauseIfIdle(), undefined)
  models.calls[0].result.resolve('completed')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(control.pauseIfIdle(), undefined)
  models.calls[0].done.resolve()
  await harness.waitRun(run.id)
  assert.strictEqual(root.get('harness.computer-operations'), computerOperations)
  assert.strictEqual(root.get('computer.worker'), workerProxy)
  assert.equal(existsSync(workerDirectory), false, 'model preparation, streaming and completion never activate the worker')
  assert.deepEqual(await root.get('harness.computers').list(), [])
  assert.equal(await root.get('harness.workspaces').getForProject(project.id), undefined)
  await new Promise(resolve => setImmediate(resolve))
  const resume = control.pauseIfIdle(), nestedResume = control.pauseIfIdle()
  assert.equal(typeof resume, 'function'); assert.equal(typeof nestedResume, 'function')
  assert.throws(() => harness.startRun({ ...input, idempotencyKey: 'paused' }), /closing/)
  resume()
  assert.throws(() => harness.startRun({ ...input, idempotencyKey: 'still-paused' }), /closing/)
  nestedResume()
  assert.equal(control.busy(), false)
  assert.equal(harness.close, undefined)
  await installation.close()
  assert.ok(root.get('models')); assert.ok(root.get('harness.image-assets'))
  assert.equal(root.get('harness.runs'), undefined)
  assert.equal(root.get('computer.worker'), undefined); assert.equal(root.get('harness.computer-operations'), undefined)
  assert.equal(root.fiber.state, FiberState.ACTIVE)
})

test('the stop guard and shutdown resolve the bound Run admission service', async t => {
  const bound = 'test.harness-admission'
  let guard
  const { root, runtime } = await fixture(t, { serviceBindings: { [runAdmissionServiceKey]: bound },
    registerStopGuard(callback) { guard = callback; return () => { guard = undefined } } })
  await runtime.open()
  const port = root.get(bound)
  const pending = root.get('harness.runs').startRun({ sessionId: 'missing', parentNodeId: null, input: 'test', idempotencyKey: 'test' })
  const busy = port.busy(), pause = guard()
  pause?.()
  await assert.rejects(pending, /unknown session/)
  assert.equal(busy, true)
  assert.equal(pause, undefined)
  await root.get('harness.runs').waitRun('missing')
  const resume = port.pauseIfIdle()
  assert.equal(typeof resume, 'function')
  resume()
  const close = port.closeAdmission.bind(port)
  let closed = 0
  port.closeAdmission = () => { closed++; close() }
  runtime.closeAdmission()
  assert.equal(closed, 1)
  assert.equal(port.pauseIfIdle(), undefined)
})

test('startup failure cleans every registered Fiber and effect, and requires explicit retry', async () => {
  const root = new Context(), shared = {}, release = root.provide('shared', shared)
  let broken = true, cleanups = 0, effects = 0
  const runtime = createApplicationRuntime(root, async install => {
    install.effect(() => () => { effects++ }, 'fixture')
    await install.install(ctx => { ctx.effect(() => () => { cleanups++ }); ctx.provide('app', {}) })
    if (broken) throw new Error('startup failed')
  })
  try {
    await assert.rejects(runtime.open(), /startup failed/)
    assert.equal(runtime.inspect(), 'failed'); assert.equal(root.get('app'), undefined)
    assert.equal(root.get('shared'), shared); assert.equal(cleanups, 1); assert.equal(effects, 1)
    broken = false
    await assert.rejects(runtime.open(), /startup failed/)
    await runtime.retry(); assert.equal(runtime.inspect(), 'active')
    await runtime.stop(); assert.equal(cleanups, 2); assert.equal(effects, 2)
  } finally { await release(); await root.fiber.dispose() }
})

test('cleanup failure retains ownership diagnostics and prevents same-process reinstallation', async () => {
  const root = new Context(); let installations = 0
  const runtime = createApplicationRuntime(root, install => {
    installations++
    install.install(ctx => { ctx.provide('app', {}); ctx.effect(() => () => { throw new Error('private cleanup failure') }) })
  })
  try {
    await runtime.open()
    await assert.rejects(runtime.stop(), error => error.phase === 'cleanup')
    assert.equal(runtime.inspect(), 'failed')
    await assert.rejects(runtime.retry(), error => error.phase === 'cleanup')
    await assert.rejects(runtime.open(), error => error.phase === 'cleanup')
    assert.equal(installations, 1); assert.equal(root.get('app'), undefined)
  } finally { await root.fiber.dispose().catch(() => {}) }
})

test('missing dependencies retain the original installation and recover through Nya', async () => {
  const root = new Context(); let installations = 0, fiber
  const runtime = createApplicationRuntime(root, install => {
    installations++; fiber = install.install({ inject: ['shared'], apply(ctx, _, deps) { ctx.provide('app', deps.shared) } })
  })
  try {
    await runtime.open(); assert.equal(runtime.inspect(), 'blocked')
    await runtime.open(); assert.equal(installations, 1)
    const shared = {}, release = root.provide('shared', shared)
    await fiber.awaitStable()
    assert.equal(runtime.inspect(), 'active'); assert.equal(root.get('app'), shared)
    await release(); await fiber.awaitStable(); assert.equal(runtime.inspect(), 'blocked')
  } finally { await root.fiber.dispose() }
})

test('host admission closes a pending assembly and joins its rollback before returning', async () => {
  const root = new Context(), entered = deferred(), release = deferred(); let cleaned = false, signal
  const runtime = createApplicationRuntime(root, async install => {
    signal = install.signal
    install.install(ctx => { ctx.effect(() => () => { cleaned = true }); ctx.provide('app', {}) })
    entered.resolve(); await release.promise
    install.install(ctx => ctx.provide('late', {}))
  })
  const opening = runtime.open(); void opening.catch(() => {})
  await entered.promise; runtime.closeAdmission()
  assert.equal(signal.aborted, true)
  let exited = false; const idle = runtime.awaitIdle().then(() => { exited = true })
  await Promise.resolve(); assert.equal(exited, false)
  release.resolve(); await assert.rejects(opening); await idle
  assert.equal(cleaned, true); assert.equal(root.get('app'), undefined); assert.equal(root.get('late'), undefined)
  await assert.rejects(runtime.open()); await root.fiber.dispose()
})

test('the Harness runtime and standalone core gate the bound writer before installing any domain or Models owner', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-harness-writer-')), root = new Context()
  t.after(async () => { await root.fiber.dispose(); await rm(directory, { recursive: true, force: true }) })
  const config = parseHarnessServerConfig({ ANYBOX_HARNESS_DATABASE: join(directory, 'harness.sqlite'), ANYBOX_MODELS_DATABASE: join(directory, 'models.sqlite') })
  const calls = [], serviceBindings = { 'local-storage': 'test.execution-storage' }
  root.provide('test.execution-storage', {
    async requireLayout(layout, applicationId) { calls.push([layout, applicationId]); throw Object.assign(new Error('older writer'), { code: 'schema-version' }) },
    migrate() { throw Error('migration before writer check') },
    transaction() { throw Error('owner claim before writer check') },
  })
  const runtime = createHarnessServerRuntime(root, config, { agents }, { serviceBindings })
  await assert.rejects(runtime.open(), { code: 'schema-version' })
  await assert.rejects(installHarnessServerCore(root, { agents, serviceBindings }), { code: 'schema-version' })
  assert.deepEqual(calls, [[3, 'agent'], [3, 'agent']])
  assert.equal(root.get('models'), undefined)
  for (const path of modelsConfigStoragePaths(config.modelsConfigPath)) assert.equal(existsSync(path), false)
  assert.equal(root.get('harness.execution-environments'), undefined)
})
