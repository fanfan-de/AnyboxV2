import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { createMinimumHost } from '../dist/main.js'
import { createApplicationArchive } from '../dist/package-management/archive.js'
import { signDistributionCatalog } from '../dist/package-management/distribution-catalog.js'
import { parseApplicationTrustPolicy } from '../dist/package-management/policy.js'

const target = { os: process.platform, arch: process.arch }
const publisher = { ...generateKeyPairSync('ed25519'), keyId: 'publisher-key' }
const signer = { ...generateKeyPairSync('ed25519'), keyId: 'catalog-key' }
const pem = key => key.export({ type: 'spki', format: 'pem' }).toString()
const trust = { schemaVersion: 1, publishers: [{ publisher: 'example', keyId: publisher.keyId, publicKey: pem(publisher.publicKey), appIds: ['calculator'] }],
  catalog: { url: 'https://official.test/apps/index.json', keyId: signer.keyId, publicKey: pem(signer.publicKey) } }
function release(version = '1.0.0', changes = {}, key = publisher) {
  const appId = 'calculator', displayName = 'Calculator', applicationApi = '^0.1.0'
  const bytes = Buffer.from(createApplicationArchive({ ...key, manifest: { schemaVersion: 1, appId, version, displayName, applicationApi, target,
    publisher: 'example', web: { entry: 'payload/app.js', assets: 'payload/assets.json' } },
    files: [{ path: 'licenses/LICENSE', bytes: Buffer.from('MIT') }, { path: 'payload/app.js', bytes: Buffer.from('export const value=1') },
      { path: 'payload/assets.json', bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, assets: [{ path: '/apps/calculator/' + version + '/app.js', file: 'payload/app.js', type: 'text/javascript' }] })) }] }))
  const archiveDigest = createHash('sha256').update(bytes).digest('hex')
  return { bytes, entry: { appId, version, displayName, applicationApi, target, archiveDigest, archiveSize: bytes.length, url: archiveDigest + '.anybox-app', ...changes } }
}
const selection = ({ entry }, requestId = 'first') => ({ appId: entry.appId, version: entry.version, archiveDigest: entry.archiveDigest, requestId })
const index = (revision, ...items) => signDistributionCatalog({ schemaVersion: 1, revision, entries: items.map(item => item.entry) }, signer)

// Use real streaming sockets and local-only test responses. The separate portable smoke also exercises TLS.
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'catalog-test-')), root = join(directory, 'packages')
  let host
  const item = release(), state = { item, root, requests: [], index: index(3, item), download: res => res.end(item.bytes) }
  const server = createServer((req, res) => {
    state.requests.push(req.url)
    if (req.url === '/apps/index.json' && state.refresh) return state.refresh(res)
    if (req.url === '/apps/index.json') return state.index ? res.end(state.index) : res.writeHead(404).end()
    state.download(res, req.url)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const transport = t.mock.method(https, 'request', (url, options) => {
    assert.equal(new URL(url).origin, 'https://official.test')
    assert.equal(options.rejectUnauthorized, true)
    assert.equal(options.method, 'GET')
    assert.deepEqual(options.headers, { 'Accept-Encoding': 'identity' })
    return request('http://127.0.0.1:' + server.address().port + new URL(url).pathname, options)
  })
  t.after(async () => {
    transport.mock.restore()
    await host?.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  state.start = async () => {
    await host?.close()
    host = await createMinimumHost({ path: join(directory, 'client.sqlite'), packageDirectory: root, port: 0, packageTrustPolicy: parseApplicationTrustPolicy(trust) })
    state.host = host
  }
  await state.start()
  state.call = async (path, body) => {
    const response = await fetch(host.url + '/api/client/v1/app-packages' + path, body === undefined ? {} :
      { method: 'POST', headers: { Origin: host.url, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  return state
}

test('desktop discovery is lazy, platform-filtered and pinned; duplicate requests share one writer and never repeat a download', async t => {
  const f = await fixture(t)
  const incompatible = release('2.0.0', { applicationApi: '^2.0.0' }), other = release('4.0.0', { target: { ...target, arch: 'other' } })
  f.index = index(3, f.item, other, incompatible)
  assert.equal((await f.call('')).body.catalogAvailable, true)
  assert.deepEqual(f.requests, [])
  const { body: view } = await f.call('/catalog')
  assert.deepEqual(view.entries.map(e => [e.version, e.compatible]), [['2.0.0', false], ['1.0.0', true]])
  assert.doesNotMatch(JSON.stringify(view), /https:|publicKey|\.anybox-app/)
  for (const extra of [{ url: 'https://other.test/evil' }, { localTrust: true }, { filename: 'x' }, { archiveDigest: '' }])
    assert.equal((await f.call('/catalog/install', { ...selection(f.item), ...extra })).status, 400)
  assert.equal((await f.call('/catalog/install', selection(incompatible))).body.error.code, 'catalog-incompatible')
  assert.equal((await f.call('/catalog/install', selection(other))).body.error.code, 'catalog-stale')
  assert.equal((await f.call('/catalog?url=https://other.test')).status, 400)
  assert.equal(f.requests.length, 1)
  const [a, b] = await Promise.all([f.call('/catalog/install', selection(f.item)), f.call('/catalog/install', selection(f.item))])
  assert.equal(a.status, 202); assert.equal(a.body.fromCatalog, true); assert.equal(a.body.id, b.body.id)
  assert.equal(a.body.catalog.displayName, 'Calculator')
  await f.host.installer.awaitIdle()
  const installed = await f.host.installer.get(a.body.id)
  assert.equal(installed.phase, 'installed')
  assert.equal((await f.host.packages.inspect()).applications[0].installed[0].source.kind, 'catalog')
  assert.equal((await f.call('/catalog/install', selection(other))).body.error.code, 'request-conflict')
  const local = { requestId: installed.requestId, filename: installed.filename, archiveDigest: installed.archiveDigest, archiveSize: installed.archiveSize }
  await assert.rejects(f.host.installer.accept(local), { code: 'request-conflict' })
  const localJob = await f.host.installer.accept({ ...local, requestId: 'local' })
  const reused = await f.host.installer.receive(localJob.id, Readable.from([f.item.bytes]))
  assert.deepEqual(reused.identity, installed.identity)
  assert.equal(reused.existingInstallation, true)
  await f.start()
  assert.equal((await f.call('/catalog/install', selection(f.item))).body.id, a.body.id)
  assert.deepEqual(f.requests, ['/apps/index.json', '/apps/' + f.item.entry.url])
})

test('cache rejects rollback, a rewritten revision, invalid signatures and offline installs; the disk cache is verified again', async t => {
  const f = await fixture(t), installer = f.host.installer
  assert.equal((await installer.refreshCatalog()).revision, 3)
  const invalid = signDistributionCatalog({ schemaVersion: 1, revision: 4, entries: [] }, { ...signer, privateKey: publisher.privateKey })
  for (const [value, code] of [[index(2, f.item), 'catalog-stale'], [index(3), 'catalog-stale'], [invalid, 'catalog-signature-invalid'], [null, 'catalog-unavailable']]) {
    f.index = value
    const view = await installer.refreshCatalog()
    assert.equal(view.stale, true); assert.equal(view.revision, 3); assert.equal(view.error.code, code)
    await assert.rejects(installer.installFromCatalog(selection(f.item)), { code: 'catalog-stale' })
  }
  const cache = (await readdir(f.root)).find(name => name.startsWith('catalog-'))
  await writeFile(join(f.root, cache), invalid)
  await f.start()
  await assert.rejects(f.host.installer.refreshCatalog(), { code: 'catalog-unavailable' })
  assert.deepEqual(await f.host.installer.list(), [])
})

test('a partial body, redirect, wrong length/digest, unauthorized publisher and mislabeled archive preserve previous installation facts', async t => {
  const f = await fixture(t), installer = f.host.installer
  await installer.refreshCatalog()
  const old = await (await installer.installFromCatalog(selection(f.item))).done
  assert.equal(old.phase, 'installed')
  const prior = (await f.host.packages.inspect()).applications
  const update = release('1.1.0'), wrong = release('1.2.0', { displayName: 'Wrong' })
  const badKey = release('1.3.0', {}, { ...publisher, privateKey: signer.privateKey })
  f.index = index(4, update, wrong, badKey)
  await installer.refreshCatalog()
  const attempts = [
    [update, res => { res.writeHead(200, { 'Content-Length': update.bytes.length }); res.end(update.bytes.subarray(0, 100)) }, 'catalog-download-failed'],
    [update, res => res.writeHead(302, { Location: '/unexpected' }).end(), 'catalog-download-failed'],
    [update, res => res.writeHead(200, { 'Content-Length': update.bytes.length + 1 }).end(), 'catalog-archive-mismatch'],
    [update, res => res.end(Buffer.alloc(update.bytes.length)), 'catalog-archive-mismatch'],
    [wrong, res => res.end(wrong.bytes), 'catalog-archive-mismatch'],
    [badKey, res => res.end(badKey.bytes), 'invalid-signature'],
  ]
  for (const [i, [item, send, reason]] of attempts.entries()) {
    f.download = send
    const result = await (await installer.installFromCatalog(selection(item, 'failed-' + i))).done
    assert.equal(result.phase, 'failed'); assert.equal(result.errorCode, reason)
    assert.deepEqual((await f.host.packages.inspect()).applications, prior)
    assert.deepEqual(await readdir(join(f.root, 'staging')), [])
  }
  assert.equal(f.requests.length, 3 + attempts.length)
  assert.deepEqual(await readFile(join(f.root, 'packages', 'calculator', old.identity.version, old.identity.digest, 'archive.anybox-app')), f.item.bytes)
})

test('only a transient GET before the first byte gets one retry; a settled failed request needs a distinct explicit retry', async t => {
  const f = await fixture(t), installer = f.host.installer
  await installer.refreshCatalog()
  let count = 0
  f.download = res => { count++; if (count <= 3) res.writeHead(503).end(); else res.end(f.item.bytes) }
  const failed = await (await installer.installFromCatalog(selection(f.item))).done
  assert.equal(failed.phase, 'failed'); assert.equal(count, 2)
  assert.equal((await installer.installFromCatalog(selection(f.item))).job.id, failed.id)
  assert.equal(count, 2)
  assert.equal((await (await installer.installFromCatalog(selection(f.item, 'retry'))).done).phase, 'installed')
  assert.equal(count, 4)
})

for (const action of ['cancel', 'shutdown']) test(action + ' stops a stalled download and joins network and staging cleanup', { timeout: 10000 }, async t => {
  const f = await fixture(t), installer = f.host.installer
  await installer.refreshCatalog()
  const ready = Promise.withResolvers(), closed = Promise.withResolvers()
  f.download = res => { res.once('close', closed.resolve); res.write(f.item.bytes.subarray(0, 10)); ready.resolve() }
  const { job, done } = await installer.installFromCatalog(selection(f.item))
  await ready.promise
  if (action === 'cancel') assert.equal((await installer.cancel(job.id)).phase, 'cancelled')
  else { installer.closeAdmission(); await installer.awaitIdle() }
  assert.equal((await done).phase, 'cancelled')
  await closed.promise
  assert.deepEqual(await readdir(join(f.root, 'staging')), [])
  assert.deepEqual((await f.host.packages.inspect()).applications, [])
})

test('shutdown during durable admission settles the accepted intent without starting a download', async t => {
  const f = await fixture(t), installer = f.host.installer
  await installer.refreshCatalog()
  const registry = f.host.packages, accept = registry.acceptFileInstall
  t.mock.method(registry, 'acceptFileInstall', async input => {
    const job = await accept(input); installer.closeAdmission(); return job
  })
  const result = await installer.installFromCatalog(selection(f.item))
  assert.equal((await result.done).phase, 'cancelled')
  assert.equal((await registry.getFileInstall(result.job.id)).phase, 'cancelled')
  assert.equal(f.requests.length, 1)
})

test('leaving a catalog GET joins its stalled transport without cancelling or creating an installation', { timeout: 10000 }, async t => {
  const f = await fixture(t), ready = Promise.withResolvers(), closed = Promise.withResolvers()
  f.refresh = res => { res.once('close', closed.resolve); res.write('{'); ready.resolve() }
  const observer = new AbortController()
  const loading = fetch(f.host.url + '/api/client/v1/app-packages/catalog', { signal: observer.signal })
  await ready.promise
  observer.abort()
  await assert.rejects(loading, { name: 'AbortError' })
  await closed.promise
  await f.host.installer.awaitIdle()
  assert.deepEqual(await f.host.installer.list(), [])
  assert.equal(f.requests.length, 1)
})
