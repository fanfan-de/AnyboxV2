import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import sharp from 'sharp'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { createComputerWorkerExecutorComponent } from '../packages/app-harness/dist/core/computer/worker-component.js'
import { createWorkerAttachmentsComponent } from '../packages/app-harness/dist/core/computer/worker-attachments.js'
import { connectLocalComputerWorker, createLocalComputerWorkerComponent } from '../packages/app-harness/dist/core/computer/worker-client.js'
import { computerDeclarationDigest } from '../packages/app-harness/dist/core/computer/operations-domain.js'
import { getToolById } from '../packages/app-harness/dist/core/tool/catalog.js'
import { historicalComputerTools } from '@anybox/computer-tools/contracts'
import { createComputerToolManifest, defaultComputerToolManifest, parseComputerToolManifest } from '../packages/app-harness/dist/core/computer/tool-support.js'
import { projectComputerEnvironments } from '../packages/app-harness/dist/core/computer/environments.js'

import { nodeCommand } from './helpers/native-shell.mjs'
async function finish(port, input) {
  for (let n = 0; n < 1000; n++) {
    const op = await port.get(input)
    if (op && ['succeeded', 'failed', 'cancelled', 'outcome-unknown'].includes(op.state)) return op
    await delay(10)
  }
  throw new Error('worker did not finish')
}
async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'anybox-worker-contract-')))
  const port = connectLocalComputerWorker({ directory: join(directory, 'worker') })
  t.after(async () => { try { await port.shutdown(); await port.closeObserver(); assert.equal(port.observedInfo(), undefined) } finally { await rm(directory, { recursive: true, force: true }) } })
  assert.equal(port.observedInfo(), undefined)
  assert.equal(existsSync(join(directory, 'worker')), false, 'reading unobserved tools does not create a worker directory')
  let owner = { runId: 'run', runOwnerEpoch: 1, attachmentId: 'local:computer' }
  const cold = await Promise.all([port.info(), port.info(), port.info()])
  assert.deepEqual(cold[1], cold[0]); assert.deepEqual(cold[2], cold[0])
  const info = cold[0]
  assert.deepEqual(info.toolManifest, defaultComputerToolManifest())
  assert.ok(parseComputerToolManifest(info.toolManifest))
  const observed = port.observedInfo()
  assert.deepEqual(observed, info)
  assert.ok(Object.isFrozen(observed))
  assert.ok(Object.isFrozen(observed.toolManifest))
  assert.ok(Object.isFrozen(observed.toolManifest.tools))
  let binding = { bindingId: 'binding', reservationId: 'reservation', workspaceId: 'workspace', projectId: 'project', scopeId: owner.runId,
    computerId: 'local', computerInstanceId: `${info.workerId}:${info.bootId}`, instanceGeneration: 1, workspaceEpoch: 1,
    revision: 0, path: directory, preparedAt: 'now' }
  await port.claimRun(owner)
  const tool = (operationId, toolId, args, imageInput = false) => {
    const entry = getToolById(toolId)
    const declaration = { schemaVersion: 1, operationId, ...owner, sessionId: 'session', projectId: binding.projectId,
      tool: { toolId: entry.toolId, version: entry.version, definition: entry.definition },
      request: { id: `call-${operationId}`, name: entry.definition.name, arguments: args }, workspaceId: binding.workspaceId,
      workspaceRevision: 0, computerId: 'local', spec: { providerId: 'local', platform: process.platform, architecture: process.arch } }
    return { ...owner, operationId, kind: 'tool', declaration, declarationDigest: computerDeclarationDigest(declaration), binding: { ...binding }, imageInput, workerBootId: info.bootId }
  }
  const close = async id => {
    const input = { ...owner, operationId: id, kind: 'close-scope', declarationDigest: id }
    await port.submit(input); return finish(port, input)
  }
  return { directory, port, tool, close, info, get owner() { return owner }, get binding() { return binding },
    async nextRun(runId, changes) { owner = { runId, runOwnerEpoch: 1, attachmentId: 'local:computer' }; binding = { ...binding, scopeId: runId, bindingId: `binding-${runId}`, reservationId: `reservation-${runId}`, ...changes }; await port.claimRun(owner) } }
}

test('a worker that died since the last call is replaced by the next call instead of failing it', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-worker-respawn-'))
  const port = connectLocalComputerWorker({ directory: join(directory, 'worker') })
  t.after(async () => { try { await port.shutdown(); await port.closeObserver() } finally { await rm(directory, { recursive: true, force: true }) } })
  let phase = 'initial startup'
  try {
    const first = await port.info()
    const endpoint = JSON.parse(await readFile(join(directory, 'worker', 'endpoint.json'), 'utf8'))
    phase = 'waiting for killed worker'
    process.kill(endpoint.pid, 'SIGKILL')
    let exited = false
    for (let n = 0; n < 400; n++) {
      try { process.kill(endpoint.pid, 0); await delay(25) }
      catch (error) { if (error.code !== 'ESRCH') throw error; exited = true; break }
    }
    assert.equal(exited, true, 'the killed fixture worker must exit before requesting a replacement')
    phase = 'replacement startup'
    const second = await port.info()
    assert.equal(second.workerId, first.workerId, 'the directory keeps the worker identity')
    assert.notEqual(second.bootId, first.bootId, 'the first call after the death already talks to a replacement boot')
    assert.equal(port.observedInfo().bootId, second.bootId)
    assert.deepEqual(port.observedInfo().toolManifest, defaultComputerToolManifest())
  } catch (error) {
    // This random fixture has no credentials or user tools. Keep the worker's
    // fixed startup diagnostic before cleanup removes evidence of a failure.
    const log = await readFile(join(directory, 'worker', 'worker.log'), 'utf8').catch(() => '<worker log absent>')
    t.diagnostic(`worker respawn failed during ${phase}: ${log.trim()}`)
    throw error
  }
})

test('installing and disposing the worker proxy does not allocate computer or create a ledger', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-worker-lazy-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const root = new Context()
  await root.installComponent(createLocalComputerWorkerComponent({ directory: join(directory, 'worker') }))
  const observer = root.get('computer.local-worker')
  assert.equal(observer.observedInfo(), undefined)
  assert.equal(observer.observedInfo(), undefined)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(existsSync(join(directory, 'worker')), false, 'the observation getter neither starts nor probes an absent worker')
  await root.fiber.dispose()
  assert.equal(observer.observedInfo(), undefined)
  await assert.rejects(readFile(join(directory, 'worker', 'endpoint.json')), { code: 'ENOENT' })
  const port = connectLocalComputerWorker({ directory: join(directory, 'worker') })
  await port.shutdown(); await port.closeObserver()
  await assert.rejects(readFile(join(directory, 'worker', 'worker.sqlite')), { code: 'ENOENT' })
})

test('legacy worker observations remain read-only and late info replies cannot replace newer reports or refill a closed observer', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-worker-old-info-'))
  const legacy = { workerId: 'legacy-worker', bootId: 'legacy-boot', platform: process.platform, architecture: process.arch }
  let requests = 0, hold = false
  const held = []
  const reply = (response, value) => response.end(JSON.stringify({ value }))
  const server = createServer((request, response) => {
    requests++
    assert.equal(request.url, '/info')
    response.setHeader('content-type', 'application/json')
    if (hold) held.push(response)
    else reply(response, legacy)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  await writeFile(join(directory, 'endpoint.json'), JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token: 'x'.repeat(64), pid: process.pid, workerId: legacy.workerId, bootId: legacy.bootId }))
  const port = connectLocalComputerWorker({ directory, autoStart: false })
  t.after(async () => { await port.closeObserver(); await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true, force: true }) })
  assert.equal(port.observedInfo(), undefined)
  assert.deepEqual(await port.info(), legacy)
  const count = requests
  assert.deepEqual(port.observedInfo(), legacy)
  assert.equal(Object.isFrozen(port.observedInfo()), true)
  assert.equal(port.observedInfo().toolManifest, undefined)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests, count, 'reading cached information does not send another info request')
  const environments = projectComputerEnvironments([{ attachmentId: 'local:computer', unitKind: 'computer', origin: 'local', state: 'approved', unitId: 'computer-local', capabilities: null }],
    { platform: process.platform, architecture: process.arch }, new Map(), port.observedInfo())
  assert.deepEqual(environments.environments[0].toolSupport, { state: 'unknown' })

  const waitFor = async count => {
    for (let n = 0; n < 1_000; n++) { if (held.length >= count) return; await delay(1) }
    assert.fail('the info request did not reach the fixture')
  }
  hold = true
  const earlier = port.info(); await waitFor(1)
  const later = port.info(); await waitFor(2)
  const subset = createComputerToolManifest(['anybox.bash'])
  reply(held[1], { ...legacy, toolManifest: subset }); await later
  assert.deepEqual(port.observedInfo().toolManifest, subset)
  reply(held[0], { ...legacy, toolManifest: createComputerToolManifest() }); await earlier
  assert.deepEqual(port.observedInfo().toolManifest, subset, 'an earlier request completing last cannot overwrite the newer observation')

  const mismatch = port.info(); await waitFor(3)
  reply(held[2], { ...legacy, workerId: 'different-worker', toolManifest: subset })
  assert.equal((await mismatch).workerId, 'different-worker', 'report validation does not change the existing request result')
  assert.equal(port.observedInfo(), undefined, 'a latest mismatched target cannot leave an older report looking current')
  const restored = port.info(); await waitFor(4)
  reply(held[3], { ...legacy, toolManifest: subset }); await restored
  assert.deepEqual(port.observedInfo().toolManifest, subset)

  const duringClose = port.info(); void duringClose.catch(() => {})
  await waitFor(5)
  const closing = port.closeObserver()
  reply(held[4], { ...legacy, toolManifest: createComputerToolManifest() })
  await assert.rejects(duringClose)
  await closing
  assert.equal(port.observedInfo(), undefined)
})

test('a bundled worker advertises read_file and honors only exact historical Read declarations', { timeout: 60000 }, async t => {
  const f = await fixture(t), toolId = 'claude-code.Read'
  const advertised = f.info.toolManifest.tools.filter(tool => tool.toolId === toolId)
  assert.deepEqual(advertised.map(tool => tool.definition.name), ['read_file'])
  await writeFile(join(f.directory, 'message.txt'), 'read both versions')
  const current = f.tool('read-current', toolId, { file_path: 'message.txt' })
  await f.port.submit(current)
  const first = await finish(f.port, current)
  assert.equal(first.state, 'succeeded')
  assert.equal(first.observation.name, 'read_file')
  assert.equal(first.observation.result.text, '1: read both versions')
  await f.close('close-current')
  await f.nextRun('historical')
  const { version, definition } = historicalComputerTools.find(entry => entry.toolId === toolId)
  const previous = f.tool('read-previous', toolId, { file_path: 'message.txt' })
  previous.declaration.tool = { toolId, version, definition }
  previous.declaration.request.name = 'claude_code_Read'
  previous.declarationDigest = computerDeclarationDigest(previous.declaration)
  const mismatched = structuredClone(previous)
  mismatched.declaration.tool.version = advertised[0].version
  mismatched.declarationDigest = computerDeclarationDigest(mismatched.declaration)
  await assert.rejects(f.port.submit(mismatched), { code: 'worker-scope-rejected' })
  await f.port.submit(previous)
  const retained = await finish(f.port, previous)
  assert.equal(retained.state, 'succeeded')
  assert.equal(retained.observation.name, 'claude_code_Read')
  assert.deepEqual(retained.observation.result, first.observation.result)
  await f.close('close-historical')
})

test('worker freezes file bindings and remembers maximum workspace and instance generations after scope exit', { timeout: 60000 }, async t => {
  const f = await fixture(t)
  const initial = f.tool('write', 'claude-code.Write', { file_path: 'value.txt', content: 'one' })
  await f.port.submit(initial)
  assert.equal((await finish(f.port, initial)).state, 'succeeded')
  assert.equal(await readFile(join(f.directory, 'value.txt'), 'utf8'), 'one')
  await assert.rejects(f.port.submit({ ...initial, binding: { ...initial.binding, workspaceEpoch: 2 } }), { code: 'worker-operation-conflict' })
  const old = { ...f.binding }
  await f.close('close-one')
  await f.nextRun('two', { workspaceEpoch: 2, instanceGeneration: 2, computerInstanceId: 'new-instance' })
  const next = f.tool('write-two', 'claude-code.Write', { file_path: 'value.txt', content: 'two' })
  await f.port.submit(next)
  assert.equal((await finish(f.port, next)).state, 'succeeded')
  await f.close('close-two')
  await f.nextRun('stale', { workspaceEpoch: 1, instanceGeneration: 1, computerInstanceId: old.computerInstanceId })
  await assert.rejects(f.port.submit(f.tool('stale-effect', 'anybox.bash', { command: 'touch stale.effect' })), { code: 'worker-binding-conflict' })
  await assert.rejects(readFile(join(f.directory, 'stale.effect')), { code: 'ENOENT' })
})

test('whole Run cancellation persists before acknowledgement and rejects new tools while keeping old facts and cleanup', { timeout: 60000 }, async t => {
  const f = await fixture(t)
  const original = f.tool('command', 'codex.exec_command', { cmd: nodeCommand("process.stdout.write('alive'); setInterval(()=>{},1000)"), yield_time_ms: 100 })
  await f.port.submit(original)
  const observed = await finish(f.port, original)
  assert.equal(observed.state, 'succeeded')
  assert.equal(typeof observed.observation.result.session_id, 'number')
  const cancel = { ...f.owner, operationId: 'cancel-run', kind: 'cancel', declarationDigest: 'cancel-run' }
  const receipt = await f.port.submit(cancel)
  const cancelled = await finish(f.port, cancel)
  assert.equal(cancelled.state, 'succeeded')
  assert.equal((await f.port.submit(cancel)).receipt, receipt.receipt)
  assert.deepEqual((await f.port.submit(original)).observation, observed.observation)
  await assert.rejects(f.port.submit(f.tool('late-command', 'anybox.bash', { command: 'touch late.effect' })), { code: 'worker-run-cancelled' })
  const closed = await f.close('close-cancelled')
  assert.deepEqual(closed.observation, cancelled.observation.cleanup)
  assert.deepEqual((await f.close('close-cancelled')).observation, closed.observation)
})

test('worker image results retain immutable raw bytes and stable receipt through replacement observers', { timeout: 60000 }, async t => {
  const f = await fixture(t)
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#123456' } }).png().toBuffer()
  await writeFile(join(f.directory, 'image.png'), bytes)
  const image = f.tool('image', 'codex.view_image', { path: 'image.png' }, true)
  await f.port.submit(image)
  const result = await finish(f.port, image)
  assert.equal(result.state, 'succeeded')
  assert.deepEqual(Buffer.from(result.images[0].base64, 'base64'), bytes)
  assert.equal(result.images[0].ref.expiresAt, undefined)
  const endpoint = JSON.parse(await readFile(join(f.directory, 'worker', 'endpoint.json'), 'utf8'))
  assert.equal((await fetch(`${endpoint.url}/info`, { method: 'POST', body: '{}' })).status, 401)
  await f.port.closeObserver()
  const next = connectLocalComputerWorker({ directory: join(f.directory, 'worker') })
  t.after(() => next.closeObserver())
  await next.claimRun({ ...f.owner, runOwnerEpoch: 2 })
  const repeated = await next.submit({ ...image, runOwnerEpoch: 2 })
  assert.equal(repeated.receipt, result.receipt)
  assert.deepEqual(repeated.images, result.images)
  await next.submit({ ...f.owner, runOwnerEpoch: 2, operationId: 'close-image', kind: 'close-scope', declarationDigest: 'close-image' })
  await finish(next, { ...f.owner, runOwnerEpoch: 2, operationId: 'close-image' })
  await next.shutdown()
})

test('failed actual exit cannot hang on a missing tool result or certify a scope as safely closed', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-worker-broken-exit-'))
  const root = new Context()
  let disposed = false
  t.after(async () => { try { if (!disposed) await root.fiber.dispose().catch(() => {}) } finally { await rm(directory, { recursive: true, force: true }) } })
  await root.installComponent(createLocalSqliteComponent(join(directory, 'ledger.sqlite')))
  await root.installComponent({ name: 'broken-worker-tools', apply(ctx) {
    ctx.provide('tools.bash', { execute() {
      const done = Promise.reject(new Error('injected actual-exit failure'))
      void done.catch(() => {})
      return { result: new Promise(() => {}), done, cancel() {} }
    } })
    ctx.provide('tools.apply-patch', { execute() {
      const done = Promise.reject(new Error('injected patch cleanup failure'))
      void done.catch(() => {})
      return { result: Promise.resolve({ changes: [{ path: 'written.txt', kind: 'added' }], pending: ['unwritten.txt'] }), done, cancel() {} }
    } })
    ctx.provide('tools.files', {})
    ctx.provide('tools.processes', {})
    ctx.provide('harness.image-assets', {})
  } })
  const memory = new Map()
  await root.installComponent(createWorkerAttachmentsComponent({ openEntry: (service, id) => ({ getPassword: async () => memory.get(`${service}:${id}`), setPassword: async value => { memory.set(`${service}:${id}`, value) }, deleteCredential: async () => memory.delete(`${service}:${id}`) }) }))
  await root.installComponent(createComputerWorkerExecutorComponent({ workerId: 'worker', bootId: 'boot' }))
  const port = root.get('computer.worker'), owner = { runId: 'run', runOwnerEpoch: 1, attachmentId: 'local:computer' }
  await port.claimRun(owner)
  const entry = getToolById('anybox.bash')
  const binding = { bindingId: 'binding', reservationId: 'reservation', workspaceId: 'workspace', projectId: 'project', scopeId: owner.runId,
    computerId: 'local', computerInstanceId: 'instance', instanceGeneration: 1, workspaceEpoch: 1, revision: 0, path: directory, preparedAt: 'now' }
  const declaration = { schemaVersion: 1, operationId: 'broken', runId: owner.runId, sessionId: 'session', projectId: 'project',
    tool: { toolId: entry.toolId, version: entry.version, definition: entry.definition }, request: { id: 'call', name: 'bash', arguments: { command: 'ignored' } },
    workspaceId: 'workspace', workspaceRevision: 0, computerId: 'local', spec: { providerId: 'local', platform: process.platform, architecture: process.arch } }
  const input = { ...owner, operationId: declaration.operationId, kind: 'tool', declaration, declarationDigest: computerDeclarationDigest(declaration), binding, workerBootId: 'boot' }
  await port.submit(input)
  const failure = await finish(port, input)
  assert.equal(failure.state, 'failed')
  assert.equal(failure.error.category, 'cleanup-failure')
  const close = { ...owner, operationId: 'close-broken', kind: 'close-scope', declarationDigest: 'close-broken' }
  await port.submit(close)
  assert.equal((await finish(port, close)).state, 'outcome-unknown')
  const patchOwner = { runId: 'patch-run', runOwnerEpoch: 1, attachmentId: 'local:computer' }
  await port.claimRun(patchOwner)
  const patchEntry = getToolById('codex.apply_patch')
  const patchDeclaration = { ...declaration, runId: patchOwner.runId, operationId: 'partial-patch',
    tool: { toolId: patchEntry.toolId, version: patchEntry.version, definition: patchEntry.definition },
    request: { id: 'patch-call', name: 'apply_patch', arguments: { patch: 'mocked partial patch' } } }
  const partial = { ...patchOwner, operationId: patchDeclaration.operationId, kind: 'tool', declaration: patchDeclaration,
    declarationDigest: computerDeclarationDigest(patchDeclaration), binding: { ...binding, scopeId: patchOwner.runId, bindingId: 'patch-binding', reservationId: 'patch-reservation' }, workerBootId: 'boot' }
  await port.submit(partial)
  const partialFact = await finish(port, partial)
  assert.equal(partialFact.error.category, 'cleanup-failure')
  assert.deepEqual(partialFact.observation, { name: 'apply_patch', result: { changes: [{ path: 'written.txt', kind: 'added' }], pending: ['unwritten.txt'] } })
  await assert.rejects(root.fiber.dispose())
  disposed = true
})
