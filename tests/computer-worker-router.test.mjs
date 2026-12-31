import assert from 'node:assert/strict'
import { grantComputerTools } from './helpers/computer-grants.mjs'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { createHostAccessComponent, hostAccessServiceKey } from '../packages/host/dist/access.js'
import { hostHttpServiceKey } from '../packages/host/dist/component.js'
import { createHarnessServerRuntime } from '../packages/app-harness/dist/server-runtime.js'
import { parseHarnessServerConfig } from '../packages/app-harness/dist/server-config.js'
import { createHarnessServerAgentComponents, installHarnessServerCore } from '../packages/app-harness/dist/core/index.js'
import { createImageAssetsComponent } from '../packages/app-harness/dist/core/image/component.js'
import { imageAssetsServiceKey } from '../packages/app-harness/dist/core/image/port.js'
import { createUnitAttachmentsComponent } from '../packages/app-harness/dist/core/unit/component.js'
import { unitAttachmentsServiceKey } from '../packages/app-harness/dist/core/unit/port.js'
import { fullScope, localComputerUnitId, localModelsUnitId } from '../packages/app-harness/dist/core/unit/domain.js'
import { createUnitTransportComponent, unitTransportServiceKey } from '../packages/app-harness/dist/core/unit/transport-component.js'
import { createWorkerRouterComponent } from '../packages/app-harness/dist/core/computer/worker-router.js'
import { computerInstanceProviderServiceKey, computerServiceKey } from '../packages/app-harness/dist/core/computer/port.js'
import { computerWorkerServiceKey, localComputerWorkerServiceKey, localComputerWorkerControlServiceKey } from '../packages/app-harness/dist/core/computer/worker-port.js'
import { unitComputerId, computerDeclarationDigest } from '../packages/app-harness/dist/core/computer/operations-domain.js'
import { openComputerWorker } from '../packages/app-harness/dist/core/computer/worker-server.js'
import { connectLocalComputerWorker } from '../packages/app-harness/dist/core/computer/worker-client.js'
import { getToolById } from '../packages/app-harness/dist/core/tool/catalog.js'
import { defaultComputerToolManifest, parseComputerToolManifest } from '../packages/app-harness/dist/core/computer/tool-support.js'
import { createFixtureApplicationApiComponent } from './helpers/application-api.mjs'
import { startHarnessServerHttp } from './helpers/harness-server-http.mjs'
import { controlledModels } from './helpers/controlled-models.mjs'

const terminal = state => ['succeeded', 'failed', 'cancelled', 'outcome-unknown'].includes(state)
const memoryEntries = () => {
  const memory = new Map()
  return { memory, openEntry: (service, id) => ({ getPassword: async () => memory.get(`${service}:${id}`), setPassword: async value => { memory.set(`${service}:${id}`, value) }, deleteCredential: async () => memory.delete(`${service}:${id}`) }) }
}
async function until(check, message, limit = 15_000) {
  const deadline = Date.now() + limit
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await delay(25) }
  throw new Error(`timed out: ${message}`)
}
const spec = { providerId: 'unit', platform: process.platform, architecture: process.arch }

test('startup has no global Computer selection and rejects obsolete selectors with migration guidance', () => {
  assert.equal('computerUnit' in parseHarnessServerConfig({}), false)
  for (const env of [{ ANYBOX_COMPUTER_UNIT: 'local' }, { ANYBOX_COMPUTER_UNIT: 'remote', ANYBOX_COMPUTER_ATTACHMENT: 'att-1' }, { ANYBOX_COMPUTER_ATTACHMENT: 'att-1' }]) {
    assert.throws(() => parseHarnessServerConfig(env), /no longer supported; remove it and select the Computer environment per project/)
  }
})

test('JavaScript callers cannot silently retain the removed remote Computer selector', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-obsolete-computer-option-')), root = new Context()
  t.after(async () => { await root.fiber.dispose(); await rm(directory, { recursive: true, force: true }) })
  const localWorkerDirectory = join(directory, 'never-started-worker'), database = join(directory, 'never-created.sqlite')
  const options = { agents: [{ id: 'assistant', instructions: 'test' }], localWorkerDirectory, initialProjects: [directory],
    computerUnit: { kind: 'remote', attachmentId: 'old-remote' } }
  const expected = /computerUnit is no longer supported; remove it and select the Computer environment per project/
  assert.throws(() => createHarnessServerAgentComponents(root, options, { isClosing: () => false }), expected)
  await assert.rejects(installHarnessServerCore(root, options), expected)
  assert.throws(() => createHarnessServerRuntime(root, parseHarnessServerConfig({ ANYBOX_HARNESS_DATABASE: database }), options), expected)
  assert.equal(root.get('models'), undefined, 'the legacy option is rejected before Models installation')
  assert.equal(root.get('harness.projects'), undefined, 'no project registration can occur')
  assert.equal(existsSync(localWorkerDirectory), false, 'no local worker is started')
  assert.equal(existsSync(database), false, 'no business storage is opened')
})

const unavailableLocalWorker = () => Object.fromEntries(['info', 'claimRun', 'submit', 'get', 'query', 'shutdown'].map(method => [method,
  async () => { throw Object.assign(new Error('local unavailable'), { code: 'worker-unavailable' }) }]))

test('the worker router installs without a reachable unit and reports unavailability at admission', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-unit-proxy-offline-')), root = new Context()
  t.after(async () => { await root.fiber.dispose(); await rm(directory, { recursive: true, force: true }) })
  const inputs = { now: () => new Date().toISOString(), newId: (() => { let n = 0; return () => `id-${++n}` })() }
  await root.installComponent(createLocalSqliteComponent(join(directory, 'state.sqlite')))
  await root.installComponent(createUnitAttachmentsComponent(inputs, { localUnits: [{ unitKind: 'models', unitId: localModelsUnitId }] }))
  await root.installComponent(createUnitTransportComponent(inputs))
  root.provide(localComputerWorkerServiceKey, unavailableLocalWorker())
  const started = Date.now()
  await root.installComponent(createWorkerRouterComponent({ claimTimeoutMs: 150 }))
  assert.ok(Date.now() - started < 1_000, 'apply does not wait for the unit')
  const worker = root.get(computerWorkerServiceKey), provider = root.get(computerInstanceProviderServiceKey)
  assert.equal(provider.providerId, 'local'); assert.deepEqual(provider.providerIds, ['local', 'unit'])
  await assert.rejects(worker.info(), { code: 'worker-unavailable' }, 'a failed local environment does not prevent remote routing')
  await assert.rejects(worker.claimRun({ runId: 'r', runOwnerEpoch: 1, attachmentId: 'ghost' }), { code: 'worker-unreachable' })
  await assert.rejects(worker.claimRun({ runId: 'r', runOwnerEpoch: 1, attachmentId: 'local:computer' }), { code: 'worker-unavailable' }, 'local calls still reach the local environment')
  await assert.rejects(worker.get({ runId: 'r', runOwnerEpoch: 1, attachmentId: 'ghost', operationId: 'op' }), { code: 'worker-unreachable' })
  await assert.rejects(worker.query({ attachmentId: 'ghost', query: { kind: 'stat', path: '/tmp' } }), { code: 'worker-unreachable' })
  await assert.rejects(worker.shutdown(), { code: 'worker-unavailable' }, 'shutdown targets only the unavailable local worker')
  const activation = provider.activate({ resource: { computerId: unitComputerId('ghost'), spec, activationRevision: 1, createdAt: 'now' }, activationId: 'a1' })
  await assert.rejects(activation.result, { code: 'computer-unavailable' }); await activation.done
  const local = provider.activate({ resource: { computerId: 'local', spec: { ...spec, providerId: 'local' }, activationRevision: 1, createdAt: 'now' }, activationId: 'a2' })
  await assert.rejects(local.result, { code: 'computer-unavailable' }); await local.done
  const cancelled = provider.activate({ resource: { computerId: unitComputerId('ghost'), spec, activationRevision: 1, createdAt: 'now' }, activationId: 'a3' })
  cancelled.cancel('test'); await assert.rejects(cancelled.result, { code: 'computer-cancelled' }); await cancelled.done
})

/** A remote harness server's attachment ledger, transport and authenticated listener, with the proxy on the same root. */
async function remoteHarness(t, directory, proxyOptions) {
  const root = new Context()
  const inputs = { now: () => new Date().toISOString(), newId: (() => { let n = 0; return () => `remote-${++n}` })() }
  await root.installComponent(createLocalSqliteComponent(join(directory, 'remote.sqlite')))
  await root.installComponent(createImageAssetsComponent({ directory: join(directory, 'remote-images') }))
  await root.installComponent(createHostAccessComponent('remote harness'))
  await root.installComponent(createUnitAttachmentsComponent(inputs, { localUnits: [{ unitKind: 'models', unitId: localModelsUnitId }] }))
  await root.installComponent(createUnitTransportComponent(inputs))
  const access = root.get(hostAccessServiceKey), units = root.get(unitAttachmentsServiceKey), transport = root.get(unitTransportServiceKey), images = root.get(imageAssetsServiceKey)
  const commands = { instanceId: () => access.instance.instanceId, listAgents: () => [],
    listUnitAttachments: () => units.list(), createUnitAttachCode: input => units.createAttachCode(input), revokeUnitAttachment: id => units.revoke(id),
    attachUnit: input => units.attach(input), authenticateUnit: header => transport.authenticate(header),
    pollUnit: (id, registration, signal) => transport.poll(id, registration, signal), replyUnit: (id, replies) => transport.reply(id, replies),
    importImage: (scope, bytes, signal) => images.importImage({ scopeId: scope, bytes }, signal) }
  const web = await startHarnessServerHttp(commands, 0, { access })
  t.after(async () => { await web.close(); await root.fiber.dispose() })
  const { code } = await units.createAttachCode({ unitKind: 'computer', scope: fullScope('computer') })
  const { memory, openEntry } = memoryEntries()
  const worker = await openComputerWorker(join(directory, 'unit-worker'), { openEntry, dialout: { pollWaitMs: 300, getWaitMs: 200 } })
  const local = connectLocalComputerWorker({ directory: join(directory, 'unit-worker') })
  t.after(async () => { await local.closeObserver(); await worker.close() })
  const attached = await local.control.consumeAttachCode({ harnessUrl: web.url, code, ceiling: fullScope('computer') })
  await until(() => transport.connection(attached.attachmentId)?.connected, 'unit polls')
  root.provide(localComputerWorkerServiceKey, unavailableLocalWorker())
  const proxyFiber = root.installComponent(createWorkerRouterComponent({ ...proxyOptions })); await proxyFiber
  return { root, web, units, transport, worker, local, attached, memory, proxyFiber, inputs, images }
}

test('the router routes by attachment and its Effect abandons only local observations while the unit keeps executing', { timeout: 120_000 }, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'anybox-unit-proxy-effect-')))
  const f = await remoteHarness(t, directory)
  t.after(() => rm(directory, { recursive: true, force: true }))
  const worker = f.root.get(computerWorkerServiceKey)
  const activation = f.root.get(computerInstanceProviderServiceKey).activate({ resource: { computerId: unitComputerId(f.attached.attachmentId), spec, activationRevision: 1, createdAt: 'now' }, activationId: 'a' })
  assert.deepEqual(await activation.result, { providerRef: `${f.worker.endpoint.workerId}:${f.worker.endpoint.bootId}`, platform: process.platform, architecture: process.arch }); await activation.done
  const remoteInfo = await f.local.info()
  assert.equal(remoteInfo.workerId, f.worker.endpoint.workerId)
  assert.equal(remoteInfo.bootId, f.worker.endpoint.bootId)
  assert.deepEqual(parseComputerToolManifest(remoteInfo.toolManifest), defaultComputerToolManifest())
  // The read-only query surface answers from the unit under its ceiling and never touches the operation ledger.
  const listed = await worker.query({ attachmentId: f.attached.attachmentId, query: { kind: 'list', root: directory, path: '' } })
  assert.equal(listed.kind, 'list'); assert.ok(listed.entries.some(entry => entry.name === 'unit-worker' && entry.kind === 'directory'))
  const stat = await worker.query({ attachmentId: f.attached.attachmentId, query: { kind: 'stat', path: directory } })
  assert.deepEqual(stat, { kind: 'stat', directory: true, canonical: directory })
  assert.deepEqual(await worker.query({ attachmentId: f.attached.attachmentId, query: { kind: 'stat', path: join(directory, 'missing') } }), { kind: 'stat', directory: false, canonical: null })
  await assert.rejects(worker.query({ attachmentId: f.attached.attachmentId, query: { kind: 'read', root: directory, path: '../escape' } }), { code: 'file-invalid', name: 'ProjectFileError' })
  const owner = { runId: 'remote-run', runOwnerEpoch: 1, attachmentId: f.attached.attachmentId }
  await worker.claimRun(owner); await worker.claimRun(owner)
  const entry = getToolById('bash')
  const binding = { bindingId: 'binding', reservationId: 'reservation', workspaceId: 'workspace', projectId: 'project', scopeId: owner.runId,
    computerId: unitComputerId(f.attached.attachmentId), computerInstanceId: `${f.worker.endpoint.workerId}:${f.worker.endpoint.bootId}`, instanceGeneration: 1, workspaceEpoch: 1, revision: 0, path: directory, preparedAt: 'now' }
  const declaration = { schemaVersion: 1, operationId: 'slow', runId: owner.runId, sessionId: 'session', projectId: 'project', tool: { toolId: entry.toolId, version: entry.version, definition: entry.definition },
    request: { id: 'call-slow', name: 'bash', arguments: { command: 'sleep 1; echo finished > slow.txt; cat slow.txt' } }, workspaceId: 'workspace', workspaceRevision: 0, computerId: binding.computerId, spec }
  const submission = { ...owner, operationId: 'slow', kind: 'tool', declaration, declarationDigest: computerDeclarationDigest(declaration), binding, workerBootId: f.worker.endpoint.bootId }
  const accepted = await worker.submit(submission)
  assert.equal(accepted.state, 'queued')
  const retried = await worker.submit(submission)
  assert.equal(retried.receipt, accepted.receipt, 'retries return the original receipt through the transport'); assert.equal(retried.declarationDigest, accepted.declarationDigest)
  const observing = worker.get({ ...owner, operationId: 'slow' })
  await f.proxyFiber.dispose()
  await assert.rejects(observing, { code: 'worker-observer-closed' })
  await assert.rejects(worker.get({ ...owner, operationId: 'slow' }), { code: 'worker-observer-closed' })
  await until(async () => existsSync(join(directory, 'slow.txt')), 'the unit keeps executing after the proxy is gone')
  const again = f.root.installComponent(createWorkerRouterComponent()); await again
  const replacement = f.root.get(computerWorkerServiceKey)
  let fact = await replacement.get({ ...owner, operationId: 'slow' })
  while (!terminal(fact.state)) fact = await replacement.get({ ...owner, operationId: 'slow' })
  assert.equal(fact.state, 'succeeded'); assert.equal(fact.receipt, accepted.receipt); assert.equal(fact.executeCount, 1)
  assert.equal(fact.observation.result.stdout, 'finished\n')
  await assert.rejects(replacement.get({ ...owner, attachmentId: 'other', operationId: 'slow' }), { code: 'worker-unreachable' }, 'another attachment has no unit behind it')
  await assert.rejects(f.local.get({ ...owner, attachmentId: 'local:computer', operationId: 'slow' }), { code: 'worker-owner-rejected' })

  // Byte channel: a tool image is pushed to the harness server before the fact is reported; only the receipt crosses the network.
  const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#123456' } }).png().toBuffer()
  await writeFile(join(directory, 'image.png'), png)
  const imageOwner = { runId: 'image-run', runOwnerEpoch: 1, attachmentId: f.attached.attachmentId }
  await replacement.claimRun(imageOwner)
  const view = getToolById('view_image')
  const imageDeclaration = { ...declaration, operationId: 'image', runId: imageOwner.runId, tool: { toolId: view.toolId, version: view.version, definition: view.definition },
    request: { id: 'call-image', name: view.definition.name, arguments: { path: 'image.png' } } }
  const imageSubmission = { ...imageOwner, operationId: 'image', kind: 'tool', declaration: imageDeclaration, declarationDigest: computerDeclarationDigest(imageDeclaration),
    binding: { ...binding, scopeId: imageOwner.runId, bindingId: 'image-binding', reservationId: 'image-reservation' }, imageInput: true, workerBootId: f.worker.endpoint.bootId }
  let imageFact = await replacement.submit(imageSubmission)
  while (!terminal(imageFact.state)) imageFact = await replacement.get({ ...imageOwner, operationId: 'image' })
  assert.equal(imageFact.state, 'succeeded', JSON.stringify(imageFact.error ?? null))
  assert.equal(imageFact.sessionId, 'session')
  assert.equal(imageFact.images.length, 1)
  const [delivered] = imageFact.images
  assert.equal(delivered.base64, undefined, 'no base64 crosses the unit transport')
  const sha256 = createHash('sha256').update(png).digest('hex')
  assert.deepEqual(delivered.pushed, { assetId: delivered.pushed.assetId, sha256, byteLength: png.byteLength, mimeType: 'image/png' })
  assert.equal(delivered.ref.sha256, sha256)
  const [described] = await f.images.describe('session', [delivered.pushed.assetId])
  assert.equal(described.sha256, sha256); assert.equal(described.byteLength, png.byteLength); assert.equal(typeof described.expiresAt, 'string', 'the pushed bytes are a draft until the Run retains them')
  const stored = await f.images.readImage('session', delivered.pushed.assetId)
  assert.deepEqual(Buffer.from(await stored.result), png); await stored.done
  const again2 = await replacement.get({ ...imageOwner, operationId: 'image' })
  assert.deepEqual(again2.images[0].pushed, delivered.pushed, 'repeated facts quote the same receipt instead of pushing again')
  const read = await replacement.query({ attachmentId: f.attached.attachmentId, query: { kind: 'read', root: directory, path: 'slow.txt' } })
  assert.equal(read.kind, 'read'); assert.equal(read.preview.text, 'finished\n'); assert.equal(read.preview.canReference, true)
  const found = await replacement.query({ attachmentId: f.attached.attachmentId, query: { kind: 'search', root: directory, query: 'slow' } })
  assert.deepEqual(found, { kind: 'search', search: { paths: ['slow.txt'], incomplete: false } })
  const bytesRoute = await fetch(`${f.web.url}/api/v1/apps/agent/units/unit/bytes?scope=session`, { method: 'POST', headers: { 'content-type': 'image/png', 'x-anybox-sha256': sha256, 'x-anybox-byte-length': String(png.byteLength) }, body: png })
  assert.equal(bytesRoute.status, 401, 'the byte channel requires the unit credential')
})

test('remote project bindings survive reassembly while the local environment remains the default', { timeout: 180_000 }, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'anybox-unit-proxy-run-')))
  const projectDirectory = join(directory, 'project'); await mkdir(projectDirectory)
  const root = new Context()
  const agents = [{ id: 'assistant', modelId: 'default', instructions: 'Execute tools with their declared contracts.' }]
  let script = []
  const models = controlledModels({ call(input) {
    const result = (async () => {
      // Later Runs carry earlier tool results in their history; only a tool result at the tail answers the current call.
      if (input.messages.at(-1)?.role === 'tool') return { status: 'completed', text: 'done', toolCalls: [] }
      const next = script.shift()
      return next ? { status: 'completed', text: '', toolCalls: [next] } : { status: 'completed', text: 'nothing', toolCalls: [] }
    })()
    void result.catch(() => {})
    return { result, done: Promise.resolve(), cancel() {} }
  } })
  await root.installComponent(createLocalSqliteComponent(join(directory, 'harness.sqlite')))
  await root.installComponent(createImageAssetsComponent({ directory: join(directory, 'images') }))
  await root.installComponent(models.component())
  await root.installComponent(createHostAccessComponent('remote harness'))
  const localWorkerDirectory = join(directory, 'never-started-local-worker')
  let core = await installHarnessServerCore(root, { agents, localWorkerDirectory })
  const httpFiber = root.installComponent(createFixtureApplicationApiComponent(root, core.api.listAgents(), 0, { authenticated: true })); await httpFiber
  const web = root.get(hostHttpServiceKey)
  const { memory, openEntry } = memoryEntries()
  let worker = await openComputerWorker(join(directory, 'unit-worker'), { openEntry, dialout: { pollWaitMs: 300, getWaitMs: 200 } })
  const local = connectLocalComputerWorker({ directory: join(directory, 'unit-worker') })
  t.after(async () => {
    try { await core.close() } finally {
      await local.closeObserver(); await worker.close().catch(() => {}); await httpFiber.dispose(); await root.fiber.dispose(); await rm(directory, { recursive: true, force: true })
    }
  })
  const { code } = await core.api.createUnitAttachCode({ unitKind: 'computer', scope: fullScope('computer') })
  const attached = await local.control.consumeAttachCode({ harnessUrl: web.url, code, ceiling: fullScope('computer') })
  await until(() => root.get(unitTransportServiceKey).connection(attached.attachmentId)?.connected, 'unit polls the local-form harness server')
  const fixedProject = await core.api.openProject(projectDirectory, { computerAttachmentId: attached.attachmentId })
  // Reassembly preserves saved remote bindings and always retains the local default.
  await core.close()
  assert.equal(existsSync(localWorkerDirectory), false, 'remote project registration never started the local worker')
  core = await installHarnessServerCore(root, { agents, localWorkerDirectory, computerTransport: { claimTimeoutMs: 400 } })
  assert.ok(root.get(localComputerWorkerControlServiceKey), 'the local environment remains installed')
  assert.deepEqual(root.get(computerInstanceProviderServiceKey).providerIds, ['local', 'unit'])
  assert.equal((await root.get(unitAttachmentsServiceKey).local('computer')).attachment.attachmentId, 'local:computer')
  await until(() => root.get(unitTransportServiceKey).connection(attached.attachmentId)?.connected, 'unit reconnects to the reassembled transport')
  const api = core.api
  const selection = await api.getAgentTools('assistant')
  await api.setAgentTools('assistant', { toolIds: ['bash', 'apply_patch'], expectedRevision: selection.revision })
  await grantComputerTools(root, api, [attached.attachmentId], ['bash', 'apply_patch'])
  assert.deepEqual(await root.get(computerWorkerServiceKey).query({ attachmentId: attached.attachmentId, query: { kind: 'stat', path: projectDirectory } }), { kind: 'stat', directory: true, canonical: projectDirectory })
  const localProject = await api.openProject(projectDirectory)
  assert.equal(localProject.computerAttachmentId, 'local:computer', 'new projects default to this harness server environment')
  const project = await api.getProject(fixedProject.id), session = await api.createSession(project.id, 'assistant')
  assert.equal(project.computerAttachmentId, attached.attachmentId, 'existing remote bindings survive reassembly')
  assert.notEqual(project.id, localProject.id)
  assert.equal((await api.listProjects()).find(item => item.id === project.id).available, true, 'availability is answered by the unit')

  script = [{ id: 'call-bash', name: 'bash', arguments: { command: 'printf remote > out.txt; cat out.txt' } }]
  const first = await api.startRun({ sessionId: session.id, parentNodeId: null, input: 'run bash', idempotencyKey: 'bash' })
  assert.equal(first.units.computer.attachmentId, attached.attachmentId)
  const bashRun = await api.waitRun(first.id)
  const diagnostics = async () => JSON.stringify({ error: bashRun.error ?? null, events: await api.getRunEvents(first.id),
    operations: await root.get('local-storage').read(reader => reader.all('SELECT operation_id, state, error_json, binding_json FROM harness_computer_operations')) })
  assert.equal(bashRun.status, 'completed', await diagnostics())
  assert.equal(await readFile(join(projectDirectory, 'out.txt'), 'utf8'), 'remote')
  const bashEvents = await api.getRunEvents(first.id)
  assert.ok(bashEvents.some(event => event.kind === 'tool-observed' && event.name === 'bash' && event.result.stdout === 'remote'))
  // Project files of a remote-bound project are searched, previewed, prepared and browsed through the unit's query surface.
  const joinedCall = async call => { try { return await call.result } finally { await call.done } }
  assert.deepEqual(await joinedCall(api.searchProjectFiles(session.id, 'out')), { paths: ['out.txt'], incomplete: false })
  const preview = await joinedCall(api.previewProjectFile(session.id, { kind: 'project-file', path: 'out.txt' }))
  assert.equal(preview.text, 'remote'); assert.equal(preview.canReference, true)
  const page = Buffer.from('<script src="lib/app.js"></script>' + ' '.repeat(70_000))
  const texture = Buffer.from([0, 255, 248, 136, 24])
  await mkdir(join(projectDirectory, 'example'))
  await writeFile(join(projectDirectory, 'example/index.html'), page)
  await writeFile(join(projectDirectory, 'example/texture.png'), texture)
  const files = root.get('harness.project-files')
  assert.deepEqual(await joinedCall(files.readPreviewAsset(project.id, 'example/index.html', 'index.html')),
    { bytes: page, contentType: 'text/html; charset=utf-8' })
  assert.deepEqual(await joinedCall(files.readPreviewAsset(project.id, 'example/index.html', 'texture.png')),
    { bytes: texture, contentType: 'image/png' })
  assert.deepEqual(await joinedCall(api.readPreviewAsset(session.id, 'example/texture.png', 'texture.png')),
    { bytes: texture, contentType: 'image/png' })
  await assert.rejects(root.get(computerWorkerServiceKey).query({ attachmentId: attached.attachmentId,
    query: { kind: 'preview-asset', root: projectDirectory, entryPath: 'example/texture.png', assetPath: 'index.html' } }), { code: 'file-unsupported' })
  await assert.rejects(root.get(computerWorkerServiceKey).query({ attachmentId: attached.attachmentId,
    query: { kind: 'preview-asset', root: projectDirectory, entryPath: 'example/index.html', assetPath: '.hidden.js' } }), { code: 'file-invalid' })
  const [prepared] = await joinedCall(api.prepareProjectFiles(session.id, 'remote-key', [{ kind: 'project-file', path: 'out.txt' }]))
  assert.equal(prepared.path, 'out.txt'); assert.equal(prepared.byteLength, 6)
  const snapshot = await joinedCall(api.getFileSnapshot(session.id, prepared.snapshotId))
  assert.equal(snapshot.text, 'remote', 'the captured bytes came through the unit and are stored on the harness server')
  const tree = await joinedCall(api.openProjectFileTree(session.id, '', 'owner'))
  assert.ok(tree.entries.some(entry => entry.path === 'out.txt' && entry.kind === 'file'), JSON.stringify(tree))
  await api.closeProjectFileTree(session.id, 'owner', tree.cursorId)
  const computers = await root.get(computerServiceKey).list()
  assert.deepEqual(computers.map(c => [c.computerId, c.spec]), [[unitComputerId(attached.attachmentId), spec]])

  script = [{ id: 'call-patch', name: 'apply_patch', arguments: { patch: '*** Begin Patch\n*** Add File: patched.txt\n+from the remote unit\n*** End Patch\n' } }]
  const second = await api.startRun({ sessionId: session.id, parentNodeId: bashRun.resultNodeId, input: 'patch', idempotencyKey: 'patch' })
  const patchRun = await api.waitRun(second.id)
  assert.equal(patchRun.status, 'completed', JSON.stringify(patchRun.error ?? null))
  const patchEvents = await api.getRunEvents(second.id)
  assert.ok(patchEvents.some(event => event.kind === 'tool-observed' && event.name === 'apply_patch'), JSON.stringify(patchEvents))
  assert.equal(await readFile(join(projectDirectory, 'patched.txt'), 'utf8'), 'from the remote unit\n', JSON.stringify(patchEvents))
  assert.equal(memory.size, 1, 'the credential stays in the unit\'s credential namespace')

  // Unit offline: the project it serves is unavailable, so Run admission is refused at once instead of waiting on the unit.
  await local.closeObserver(); await worker.close()
  await until(() => !root.get(unitTransportServiceKey).connection(attached.attachmentId)?.connected, 'the transport notices the unit is gone', 60_000)
  script = [{ id: 'call-offline', name: 'bash', arguments: { command: 'touch never.txt' } }]
  const refusedAt = Date.now()
  await assert.rejects(api.startRun({ sessionId: session.id, parentNodeId: patchRun.resultNodeId, input: 'offline', idempotencyKey: 'offline' }), { code: 'project-unavailable' })
  assert.ok(Date.now() - refusedAt < 2_000, 'an offline unit is reported without waiting for a claim window')
  assert.equal((await api.listProjects()).find(item => item.id === project.id).available, false)
  assert.equal(existsSync(join(projectDirectory, 'never.txt')), false)
  // The unit returns: a later Run finds it again through the same attachment.
  worker = await openComputerWorker(join(directory, 'unit-worker'), { openEntry, dialout: { pollWaitMs: 300, getWaitMs: 200 } })
  await until(() => { const c = root.get(unitTransportServiceKey).connection(attached.attachmentId); return c?.connected && c.bootId === worker.endpoint.bootId }, 'unit returns')
  script = [{ id: 'call-back', name: 'bash', arguments: { command: 'printf back > back.txt' } }]
  const fourth = await api.startRun({ sessionId: session.id, parentNodeId: patchRun.resultNodeId, input: 'back', idempotencyKey: 'back' })
  const back = await api.waitRun(fourth.id)
  assert.equal(back.status, 'completed', JSON.stringify(back.error ?? null))
  assert.equal(await readFile(join(projectDirectory, 'back.txt'), 'utf8'), 'back')
})

test('the default local environment coexists with multiple remote environments and routes each project to its worker', { timeout: 180_000 }, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'anybox-worker-router-mixed-')))
  const localProject = join(directory, 'local-project'), remoteProject = join(directory, 'remote-project'), remoteProject2 = join(directory, 'remote-project-2'), outside = join(directory, 'outside')
  await mkdir(localProject); await mkdir(remoteProject); await mkdir(remoteProject2); await mkdir(outside)
  const root = new Context()
  const agents = [{ id: 'assistant', modelId: 'default', instructions: 'Execute tools with their declared contracts.' }]
  let script = []
  const models = controlledModels({ call(input) {
    const result = (async () => {
      const step = script.shift()
      const next = typeof step === 'function' ? step(input) : step
      if (typeof next === 'string') return { status: 'completed', text: next, toolCalls: [] }
      return next ? { status: 'completed', text: '', toolCalls: [next] } : { status: 'completed', text: 'nothing', toolCalls: [] }
    })()
    void result.catch(() => {})
    return { result, done: Promise.resolve(), cancel() {} }
  } })
  await root.installComponent(createLocalSqliteComponent(join(directory, 'harness.sqlite')))
  await root.installComponent(createImageAssetsComponent({ directory: join(directory, 'images') }))
  await root.installComponent(models.component())
  await root.installComponent(createHostAccessComponent('mixed harness'))
  const localWorkerDirectory = join(directory, 'local-worker')
  const core = await installHarnessServerCore(root, { agents, localWorkerDirectory, computerTransport: { claimTimeoutMs: 2_000 } })
  const httpFiber = root.installComponent(createFixtureApplicationApiComponent(root, core.api.listAgents(), 0, { authenticated: true })); await httpFiber
  const web = root.get(hostHttpServiceKey)
  const { openEntry } = memoryEntries()
  const unit = await openComputerWorker(join(directory, 'unit-worker'), { openEntry, dialout: { pollWaitMs: 300, getWaitMs: 200 } })
  const unitControl = connectLocalComputerWorker({ directory: join(directory, 'unit-worker') })
  t.after(async () => {
    try { await core.close() } finally {
      await unitControl.closeObserver(); await unit.close().catch(() => {})
      const localWorker = connectLocalComputerWorker({ directory: localWorkerDirectory })
      await localWorker.shutdown().catch(() => {}); await localWorker.closeObserver()
      await httpFiber.dispose(); await root.fiber.dispose(); await rm(directory, { recursive: true, force: true })
    }
  })
  const ceiling = { kind: 'computer', projects: [remoteProject], tools: 'all' }
  const { code } = await core.api.createUnitAttachCode({ unitKind: 'computer', scope: ceiling })
  const attached = await unitControl.control.consumeAttachCode({ harnessUrl: web.url, code, ceiling })
  await until(() => root.get(unitTransportServiceKey).connection(attached.attachmentId)?.connected, 'unit polls')
  const unit2 = await openComputerWorker(join(directory, 'unit-worker-2'), { openEntry, dialout: { pollWaitMs: 300, getWaitMs: 200 } })
  const unitControl2 = connectLocalComputerWorker({ directory: join(directory, 'unit-worker-2') })
  t.after(async () => { await unitControl2.closeObserver(); await unit2.close().catch(() => {}) })
  const ceiling2 = { kind: 'computer', projects: [remoteProject2], tools: 'all' }
  const issued2 = await core.api.createUnitAttachCode({ unitKind: 'computer', scope: ceiling2 })
  const attached2 = await unitControl2.control.consumeAttachCode({ harnessUrl: web.url, code: issued2.code, ceiling: ceiling2 })
  await until(() => root.get(unitTransportServiceKey).connection(attached2.attachmentId)?.connected, 'second unit polls')
  const environments = await core.api.listComputerEnvironments()
  assert.equal(environments.defaultEnvironmentId, 'local:computer')
  assert.deepEqual(environments.environments.map(environment => [environment.environmentId, environment.connectionState]), [
    ['local:computer', 'on-demand'], [attached.attachmentId, 'connected'], [attached2.attachmentId, 'connected'],
  ])
  assert.deepEqual(environments.environments[0].toolSupport, { state: 'unknown' })
  for (const [attachment, expectedWorker] of [[attached, unit], [attached2, unit2]]) {
    const report = environments.environments.find(environment => environment.environmentId === attachment.attachmentId).toolSupport
    assert.equal(report.state, 'reported')
    assert.equal(report.workerId, expectedWorker.endpoint.workerId)
    assert.equal(report.bootId, expectedWorker.endpoint.bootId)
    assert.deepEqual(parseComputerToolManifest(report.manifest), defaultComputerToolManifest())
  }
  assert.equal(existsSync(localWorkerDirectory), false, 'listing all environments does not probe or start the local worker')
  const api = core.api
  const selection = await api.getAgentTools('assistant')
  await api.setAgentTools('assistant', { toolIds: ['bash'], expectedRevision: selection.revision })
  await grantComputerTools(root, api, ['local:computer', attached.attachmentId], ['bash'])
  // Projects bind to a Computer attachment; the same path on different units is two projects, and the unit's ceiling applies to remote ones.
  const local = await api.openProject(localProject)
  assert.equal(local.computerAttachmentId, 'local:computer')
  const remote = await api.openProject(remoteProject, { computerAttachmentId: attached.attachmentId })
  assert.equal(remote.computerAttachmentId, attached.attachmentId); assert.equal(remote.path, remoteProject); assert.equal(remote.available, true)
  await assert.rejects(api.openProject(outside, { computerAttachmentId: attached.attachmentId }), { code: 'project-unavailable' }, 'the unit refuses directories outside its ceiling')
  await assert.rejects(api.openProject(remoteProject, { computerAttachmentId: 'nope' }), { code: 'project-unavailable' })
  const sameLocal = await api.openProject(remoteProject)
  assert.notEqual(sameLocal.id, remote.id); assert.equal(sameLocal.computerAttachmentId, 'local:computer')
  assert.equal(existsSync(localWorkerDirectory), false, 'registering and listing projects never starts the local worker')
  // Runs execute on the worker of their project's binding.
  const localSession = await api.createSession(local.id, 'assistant'), remoteSession = await api.createSession(remote.id, 'assistant')
  script = [{ id: 'call-local', name: 'bash', arguments: { command: 'printf local > where.txt' } }]
  const localRun = await api.waitRun((await api.startRun({ sessionId: localSession.id, parentNodeId: null, input: 'go', idempotencyKey: 'local' })).id)
  assert.equal(localRun.status, 'completed', JSON.stringify(localRun.error ?? null)); assert.equal(localRun.units.computer.attachmentId, 'local:computer')
  assert.equal(await readFile(join(localProject, 'where.txt'), 'utf8'), 'local')
  assert.equal(existsSync(join(localWorkerDirectory, 'worker.sqlite')), true, 'the local Run ran on this harness server\'s own worker')
  const observedLocal = root.get(localComputerWorkerServiceKey).observedInfo()
  const localSupport = (await api.listComputerEnvironments()).environments[0].toolSupport
  assert.equal(localSupport.state, 'reported')
  assert.equal(localSupport.workerId, observedLocal.workerId)
  assert.equal(localSupport.bootId, observedLocal.bootId)
  assert.deepEqual(parseComputerToolManifest(localSupport.manifest), defaultComputerToolManifest())
  script = [{ id: 'call-remote', name: 'bash', arguments: { command: 'printf remote > where.txt' } }]
  const remoteRun = await api.waitRun((await api.startRun({ sessionId: remoteSession.id, parentNodeId: null, input: 'go', idempotencyKey: 'remote' })).id)
  assert.equal(remoteRun.status, 'completed', JSON.stringify(remoteRun.error ?? null)); assert.equal(remoteRun.units.computer.attachmentId, attached.attachmentId)
  assert.equal(await readFile(join(remoteProject, 'where.txt'), 'utf8'), 'remote')
  const remote2 = await api.openProject(remoteProject2, { computerAttachmentId: attached2.attachmentId })
  const ungranted = await api.createSession(remote2.id, 'assistant')
  script = [{ id: 'unauthorized-second', name: 'bash', arguments: { command: 'touch never.txt' } }]
  const denied = await api.waitRun((await api.startRun({ sessionId: ungranted.id, parentNodeId: null, input: 'go', idempotencyKey: 'ungranted-remote-2' })).id)
  assert.equal(denied.status, 'completed', 'the model can finish the text turn after its unselected call was rejected')
  assert.equal((await api.getRunEvents(denied.id)).some(event => event.kind === 'tool-observed'), false)
  assert.deepEqual((await api.getRunEnvironmentAccess(denied.id)).functions, [])
  assert.equal(existsSync(join(remoteProject2, 'never.txt')), false)
  await grantComputerTools(root, api, [attached2.attachmentId], ['bash'])
  const remoteSession2 = await api.createSession(remote2.id, 'assistant')
  script = [{ id: 'call-remote-2', name: 'bash', arguments: { command: 'printf second > where.txt' } }]
  const remoteRun2 = await api.waitRun((await api.startRun({ sessionId: remoteSession2.id, parentNodeId: null, input: 'go', idempotencyKey: 'remote-2' })).id)
  assert.equal(remoteRun2.status, 'completed', JSON.stringify(remoteRun2.error ?? null))
  assert.equal(remoteRun2.units.computer.attachmentId, attached2.attachmentId)
  assert.equal(await readFile(join(remoteProject2, 'where.txt'), 'utf8'), 'second')
  const computers = await root.get(computerServiceKey).list()
  assert.deepEqual(computers.map(c => [c.computerId, c.spec.providerId]).sort(), [['local', 'local'], [unitComputerId(attached.attachmentId), 'unit'], [unitComputerId(attached2.attachmentId), 'unit']].sort())
  // Reads of the remote-bound project go through the unit as well.
  const joinedCall = async call => { try { return await call.result } finally { await call.done } }
  assert.deepEqual(await joinedCall(api.searchProjectFiles(remoteSession.id, 'where')), { paths: ['where.txt'], incomplete: false })
  assert.equal((await joinedCall(api.previewProjectFile(remoteSession.id, { kind: 'project-file', path: 'where.txt' }))).text, 'remote')

  await t.test('one Run edits and tests locally, publishes an immutable artifact and deploys and reads logs on the attached Computer', async t => {
    const initial = await api.listProjectWorkspaces(local.id)
    const configured = await api.addProjectWorkspace(local.id, { name: '预发布', path: remoteProject,
      computerAttachmentId: attached.attachmentId, requestId: 'attach-staging', expectedRevision: initial.revision })
    const staging = configured.workspaces.find(item => !item.primary)
    const selection = { workspaceIds: [staging.id], projectWorkspaceRevision: configured.revision }
    await assert.rejects(api.createSession(local.id, 'assistant', undefined, { ...selection, projectWorkspaceRevision: initial.revision }),
      { code: 'project-workspace-conflict' })
    const beforeRevocation = await api.createSession(local.id, 'assistant', undefined, selection)
    const stagingTarget = beforeRevocation.toolEnvironments.environments.find(item => item.environmentId === 'computer')
      .tools.find(tool => tool.workspaceBindingId === staging.id).targetId
    const authority = root.get('harness.execution-environments'), grants = await authority.get('assistant')
    await authority.set({ agentId: 'assistant', expectedRevision: grants.revision, requestId: 'revoke-before-first-workspace-run',
      tools: grants.grants.map(grant => grant.tool).filter(tool => tool.targetId !== stagingTarget) })
    const opens = models.opens.length
    await assert.rejects(api.startRun({ sessionId: beforeRevocation.id, parentNodeId: null, input: 'check both workspaces',
      idempotencyKey: 'revoked-before-start' }), { code: 'workspace-tools-unavailable' })
    assert.equal(models.opens.length, opens, 'a first Run cannot silently omit a workspace or open the model to send the narrowed declaration')
    await grantComputerTools(root, api, [attached.attachmentId], ['bash'])
    const session = await api.createSession(local.id, 'assistant', undefined, selection)
    assert.deepEqual((await api.getSession(session.id)).workspaceBindings, session.workspaceBindings)
    const tools = session.toolEnvironments.environments.find(env => env.environmentId === 'computer').tools
    const bash = id => tools.find(tool => tool.workspaceBindingId === id && tool.toolId === 'bash').definition.name
    assert.notEqual(bash(local.id), bash(staging.id))
    const routedWorker = root.get(computerWorkerServiceKey), originalInfo = routedWorker.info, originalSubmit = routedWorker.submit
    const viewer = await root.get(hostAccessServiceKey).issue('workspace trace reader')
    const headers = { Authorization: 'Bearer ' + viewer.token, 'X-Anybox-Instance-Id': root.get(hostAccessServiceKey).instance.instanceId }
    const modelService = root.get('models'), originalGet = modelService.get
    modelService.get = id => {
      const model = originalGet(id)
      return model && { ...model, effectiveCapabilities: { ...model.effectiveCapabilities, tools: false } }
    }
    try {
      const response = await fetch(web.url + '/api/v1/apps/agent/sessions/' + session.id + '/runs', {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ parentNodeId: null, input: 'use both workspaces', idempotencyKey: 'text-only' }),
      })
      assert.equal(response.status, 409)
      assert.equal((await response.json()).error.code, 'workspace-model-tools-required')
      assert.equal(models.opens.length, opens)
      assert.equal(await root.get('harness.session-runs').loadNativeInitialization(session.id), undefined)
    } finally { modelService.get = originalGet }
    let submissions = 0
    routedWorker.info = async attachmentId => {
      const info = await originalInfo(attachmentId)
      return attachmentId === attached.attachmentId ? { ...info, workspaceScopeVersion: undefined } : info
    }
    routedWorker.submit = async input => { if (input.kind === 'tool') submissions++; return originalSubmit(input) }
    try {
      script = [{ id: 'old-worker', name: bash(staging.id), arguments: { command: 'printf unexpected > old-worker.txt' } }]
      const rejected = await api.waitRun((await api.startRun({ sessionId: session.id, parentNodeId: null,
        input: 'check staging compatibility', idempotencyKey: 'old-staging-worker' })).id)
      assert.equal(rejected.status, 'failed')
      assert.equal(rejected.errorCategory, 'computer-worker-upgrade-required')
      assert.match(rejected.error, /Upgrade and restart the Computer worker/)
      const response = await fetch(web.url + '/api/v1/apps/agent/runs/' + rejected.id, { headers })
      assert.equal(response.status, 200)
      const publicRun = await response.json()
      assert.equal(publicRun.error, rejected.error)
      assert.equal(publicRun.errorCategory, rejected.errorCategory)
      assert.equal((await api.getRunEvents(rejected.id)).find(event => event.kind === 'tool-failed').category, rejected.errorCategory)
      assert.equal(submissions, 0)
      assert.equal(existsSync(join(remoteProject, 'old-worker.txt')), false)
    } finally { routedWorker.info = originalInfo; routedWorker.submit = originalSubmit }
    const artifact = Buffer.from('export default 42\n'), digest = createHash('sha256').update(artifact).digest('hex')
    const published = new Map(), requests = []
    let corruptDownload = false
    const registry = createServer(async (request, response) => {
      requests.push([request.method, request.url])
      if (request.url === '/health') {
        try {
          const file = join(remoteProject, 'deployed.mjs'), content = await readFile(file)
          const hash = createHash('sha256').update(content).digest('hex')
          const service = await import(pathToFileURL(file).href + '?' + hash)
          response.end(JSON.stringify({ version: hash, answer: service.default }))
        } catch { response.writeHead(503); response.end() }
      } else if (request.method === 'PUT') {
        const chunks = []
        for await (const chunk of request) chunks.push(chunk)
        const bytes = Buffer.concat(chunks), hash = createHash('sha256').update(bytes).digest('hex')
        published.set(hash, bytes); response.end(hash)
      } else {
        const bytes = published.get(request.url.slice(1))
        response.writeHead(bytes ? 200 : 404)
        response.end(corruptDownload && bytes ? Buffer.from('unexpected artifact bytes') : bytes)
      }
    })
    await new Promise(resolve => registry.listen(0, '127.0.0.1', resolve))
    try {
      const registryURL = 'http://127.0.0.1:' + registry.address().port
      await writeFile(join(localProject, 'publish.mjs'), `
        import { readFile } from 'node:fs/promises'
        import assert from 'node:assert/strict'
        assert.equal((await import('./source.mjs')).default, 42, 'local test failed')
        const put = await fetch(${JSON.stringify(registryURL)}, { method: 'PUT', body: await readFile('source.mjs') })
        assert.equal(put.ok, true); console.log(await put.text())
      `)
      await writeFile(join(remoteProject, 'deploy.mjs'), `
        import { writeFile, appendFile } from 'node:fs/promises'
        import { createHash } from 'node:crypto'
        import assert from 'node:assert/strict'
        const [hash, request] = process.argv.slice(2)
        const response = await fetch(${JSON.stringify(registryURL)} + '/' + hash)
        assert.equal(response.ok, true)
        const bytes = Buffer.from(await response.arrayBuffer())
        assert.equal(createHash('sha256').update(bytes).digest('hex'), hash, 'artifact digest mismatch')
        await writeFile('deployed.mjs', bytes)
        assert.equal((await import('./deployed.mjs')).default, 42)
        await appendFile('release.log', request + ' ' + hash + ' healthy\\n')
      `)
      await writeFile(join(remoteProject, 'verify.mjs'), `
        import assert from 'node:assert/strict'
        import { readFile } from 'node:fs/promises'
        const response = await fetch(${JSON.stringify(registryURL + '/health')})
        assert.deepEqual(await response.json(), { version: process.argv[2], answer: 42 })
        console.log(await readFile('release.log', 'utf8'))
      `)
      const testAndDeploy = requestId => [
        { id: 'test-publish', name: bash(local.id), arguments: { command: 'node publish.mjs' } },
        input => {
          const last = input.messages.at(-1)
          assert.equal(last.role, 'tool')
          const result = JSON.parse(last.content)
          if (result.exitCode !== 0) return 'Local tests failed. Deployment stopped.'
          const testedVersion = result.stdout.trim()
          assert.match(testedVersion, /^[a-f0-9]{64}$/)
          return { id: 'deploy', name: bash(staging.id), arguments: { command: `node deploy.mjs ${testedVersion} ${requestId}` } }
        },
      ]
      script = [
        { id: 'edit', name: bash(local.id), arguments: { command: "printf 'export default 42\\n' > source.mjs" } },
        ...testAndDeploy('request-1'),
        { id: 'logs', name: bash(staging.id), arguments: { command: `node verify.mjs ${digest}` } },
      ]
      const run = await api.waitRun((await api.startRun({ sessionId: session.id, parentNodeId: null, input: '修改、测试并发布到预发布，检查日志', idempotencyKey: 'mixed-release' })).id)
      assert.equal(run.status, 'completed', JSON.stringify({ error: run.error, events: await api.getRunEvents(run.id) }))
      const observed = (await api.getRunEvents(run.id)).filter(event => event.kind === 'tool-observed')
      assert.deepEqual(observed.map(event => event.name), [bash(local.id), bash(local.id), bash(staging.id), bash(staging.id)])
      assert.match(JSON.stringify(observed.at(-1).result), new RegExp('request-1 ' + digest + ' healthy'))
      const response = await fetch(web.url + '/api/v1/apps/agent/runs/' + run.id + '/events', { headers })
      assert.equal(response.status, 200)
      const trace = (await response.json()).filter(event => event.kind === 'tool-started')
      assert.deepEqual(trace.map(event => event.workspace.path), [localProject, localProject, remoteProject, remoteProject])
      assert.equal(trace.at(-1).workspace.name, '预发布')
      assert.equal(trace.at(-1).workspace.originalName, 'bash')
      assert.deepEqual(await readFile(join(remoteProject, 'deployed.mjs')), artifact)
      assert.deepEqual(await readFile(join(localProject, 'source.mjs')), artifact)
      assert.equal(existsSync(join(localProject, 'release.log')), false)
      assert.equal(existsSync(join(remoteProject, 'source.mjs')), false)

      const originalLog = await readFile(join(remoteProject, 'release.log'), 'utf8')
      const attemptRelease = async key => api.waitRun((await api.startRun({ sessionId: session.id, parentNodeId: run.resultNodeId,
        input: 'Test and deploy the candidate', idempotencyKey: key })).id)
      await t.test('a failed local test prevents publication and deployment', async () => {
        requests.length = 0
        script = [
          { id: 'edit-broken', name: bash(local.id), arguments: { command: "printf 'export default 41\\n' > source.mjs" } },
          ...testAndDeploy('broken-build'),
        ]
        const attempt = await attemptRelease('failed-local-test')
        assert.equal(attempt.output, 'Local tests failed. Deployment stopped.')
        const calls = (await api.getRunEvents(attempt.id)).filter(event => event.kind === 'tool-observed')
        assert.deepEqual(calls.map(event => event.name), [bash(local.id), bash(local.id)])
        assert.equal(calls[1].result.exitCode, 1)
        assert.match(calls[1].result.stderr, /local test failed/)
        assert.deepEqual(requests, [])
        assert.deepEqual(await readFile(join(remoteProject, 'deployed.mjs')), artifact)
        assert.equal(await readFile(join(remoteProject, 'release.log'), 'utf8'), originalLog)
      })
      await t.test('a mismatched download leaves the deployed version and release log intact', async () => {
        const source = 'export default 42 /* candidate */'
        const candidate = createHash('sha256').update(source + '\n').digest('hex')
        requests.length = 0
        corruptDownload = true
        script = [
          { id: 'edit-candidate', name: bash(local.id), arguments: { command: `printf '%s\\n' '${source}' > source.mjs` } },
          ...testAndDeploy('corrupt-download'),
          input => {
            const result = JSON.parse(input.messages.at(-1).content)
            assert.equal(result.exitCode, 1)
            assert.match(result.stderr, /artifact digest mismatch/)
            return 'Deployment rejected the artifact digest.'
          },
        ]
        try {
          const attempt = await attemptRelease('failed-digest')
          assert.equal(attempt.output, 'Deployment rejected the artifact digest.')
          const calls = (await api.getRunEvents(attempt.id)).filter(event => event.kind === 'tool-observed')
          assert.deepEqual(calls.map(event => [event.name, event.result.exitCode]), [[bash(local.id), 0], [bash(local.id), 0], [bash(staging.id), 1]])
          assert.equal(calls[1].result.stdout.trim(), candidate)
          assert.deepEqual(requests, [['PUT', '/'], ['GET', '/' + candidate]])
          assert.deepEqual(await readFile(join(remoteProject, 'deployed.mjs')), artifact)
          assert.deepEqual(await (await fetch(registryURL + '/health')).json(), { version: digest, answer: 42 })
          assert.equal(await readFile(join(remoteProject, 'release.log'), 'utf8'), originalLog)
        } finally { corruptDownload = false }
      })
      const retired = await api.removeProjectWorkspace(local.id, staging.id, { requestId: 'detach-staging', expectedRevision: configured.revision })
      assert.equal(retired.workspaces.length, 1)
      await assert.rejects(api.startRun({ sessionId: session.id, parentNodeId: run.resultNodeId, input: '再查日志', idempotencyKey: 'retired' }))
    } finally {
      registry.closeAllConnections()
      await new Promise(resolve => registry.close(resolve))
    }
  })

  await t.test('two workspace processes accept stdin through their own model-facing handles when the native handles coincide', async () => {
    const mainDirectory = join(directory, 'stdin-project')
    await mkdir(mainDirectory)
    const main = await api.openProject(mainDirectory)
    const current = await api.listProjectWorkspaces(main.id)
    const configured = await api.addProjectWorkspace(main.id, { name: 'Integration', path: remoteProject2,
      computerAttachmentId: attached2.attachmentId, requestId: 'add-integration', expectedRevision: current.revision })
    const toolIds = ['exec_command', 'write_stdin']
    await api.setAgentTools('assistant', { toolIds, expectedRevision: (await api.getAgentTools('assistant')).revision })
    await grantComputerTools(root, api, ['local:computer', attached2.attachmentId], toolIds)
    const session = await api.createSession(main.id, 'assistant', undefined, {
      workspaceIds: configured.workspaces.map(workspace => workspace.id), projectWorkspaceRevision: configured.revision })
    const handles = {}
    const readLine = (id, workspace) => ({ id, name: workspace + '__exec_command',
      arguments: { cmd: 'IFS= read -r value && printf "%s" "$value" > workspace-stdin.txt', yield_time_ms: 0 } })
    const sendLine = (workspace, value) => ({ id: 'write-' + workspace, name: workspace + '__write_stdin',
      arguments: { session_id: handles[workspace], chars: value + '\n', yield_time_ms: 3_000 } })
    script = [
      readLine('start-main', 'main'),
      input => { handles.main = JSON.parse(input.messages.at(-1).content).session_id; return readLine('start-remote', 'workspace2') },
      input => { handles.workspace2 = JSON.parse(input.messages.at(-1).content).session_id; return sendLine('workspace2', 'remote') },
      () => sendLine('main', 'local'),
    ]
    const run = await api.waitRun((await api.startRun({ sessionId: session.id, parentNodeId: null,
      input: 'Use both process sessions', idempotencyKey: 'workspace-processes' })).id)
    assert.equal(run.status, 'completed', JSON.stringify(run.error))
    assert.equal(await readFile(join(mainDirectory, 'workspace-stdin.txt'), 'utf8'), 'local')
    assert.equal(await readFile(join(remoteProject2, 'workspace-stdin.txt'), 'utf8'), 'remote')
    const rows = await root.get('local-storage').read(reader => reader.all(`SELECT handle, worker_session_id FROM harness_computer_process_handles
      WHERE scope_id IN (SELECT run_id FROM harness_computer_scopes WHERE parent_run_id=?) ORDER BY handle`, [run.id]))
    assert.deepEqual(rows.map(row => row.handle), [handles.main, handles.workspace2])
    assert.notEqual(handles.main, handles.workspace2)
    assert.equal(rows[0].worker_session_id, rows[1].worker_session_id)
  })

  await t.test('three selected workspaces route independently of the requested selection order', async () => {
    const before = await api.listProjectWorkspaces(local.id)
    const first = await api.addProjectWorkspace(local.id, { name: 'blue', path: remoteProject, computerAttachmentId: attached.attachmentId,
      requestId: 'blue-workspace', expectedRevision: before.revision })
    const both = await api.addProjectWorkspace(local.id, { name: 'green', path: remoteProject2, computerAttachmentId: attached2.attachmentId,
      requestId: 'green-workspace', expectedRevision: first.revision })
    await api.setAgentTools('assistant', { expectedRevision: (await api.getAgentTools('assistant')).revision, toolIds: ['bash'] })
    await grantComputerTools(root, api, ['local:computer', attached.attachmentId, attached2.attachmentId], ['bash'])
    const selected = [...both.workspaces].reverse()
    const session = await api.createSession(local.id, 'assistant', undefined, {
      workspaceIds: selected.map(item => item.id), projectWorkspaceRevision: both.revision })
    const tools = session.toolEnvironments.environments.find(env => env.environmentId === 'computer').tools
    script = selected.map((member, index) => ({ id: 'pwd-' + index,
      name: tools.find(tool => tool.workspaceBindingId === member.id && tool.toolId === 'bash').definition.name,
      arguments: { command: 'pwd' } }))
    const run = await api.waitRun((await api.startRun({ sessionId: session.id, parentNodeId: null,
      input: 'Read all three working directories', idempotencyKey: 'three-workspaces' })).id)
    assert.equal(run.status, 'completed', JSON.stringify(run.error))
    const observations = (await api.getRunEvents(run.id)).filter(event => event.kind === 'tool-observed')
    assert.deepEqual(observations.map(event => event.result.stdout.trim()), selected.map(item => item.path))
  })
})
