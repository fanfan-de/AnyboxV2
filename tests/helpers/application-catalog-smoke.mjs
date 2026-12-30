// Opt in after npm run build: node tests/helpers/application-catalog-smoke.mjs [--electron]
// --electron uses a hidden sandboxed window and requires an available graphical session.
// Needs OpenSSL and built production dependencies. All hosts and TLS traffic stay on loopback.
import assert from 'node:assert/strict'
import { execFile, fork } from 'node:child_process'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { signDistributionCatalog } from '@anybox/host/package-management/distribution-catalog'
import { buildApplicationArchive, stageMinimalHost } from '../../scripts/application-artifacts.mjs'

const electron = process.argv[2] === '--electron'
assert.equal(process.argv.length, electron ? 3 : 2, 'Expected no arguments or --electron')
const exec = promisify(execFile)
const root = fileURLToPath(new URL('../../', import.meta.url))
const directory = await mkdtemp(join(tmpdir(), 'anybox-catalog-smoke-'))
const cli = join(directory, 'host', 'anybox.mjs')
const policy = join(directory, 'policy.json')
const ca = join(directory, 'loopback.pem')
const env = { PATH: process.env.PATH, HOME: directory, NODE_EXTRA_CA_CERTS: ca }
const run = async (...args) => JSON.parse((await exec(process.execPath, [cli, ...args], { cwd: directory, env })).stdout)

async function fixture() {
  const signer = { keyId: 'test-publisher', ...generateKeyPairSync('ed25519') }
  const indexSigner = { keyId: 'test-catalog', ...generateKeyPairSync('ed25519') }
  const { bytes, sha256, manifest, publicKey } = await buildApplicationArchive(root, join(directory, 'app'), 'app-personal-agent', signer)
  const { appId, displayName, publisher, version, target, applicationApi } = manifest
  const entry = { appId, displayName, version, target, applicationApi, archiveDigest: sha256, archiveSize: bytes.length, url: sha256 + '.anybox-app' }
  let index = signDistributionCatalog({ schemaVersion: 1, revision: 1, entries: [entry] }, indexSigner)
  // Only the ephemeral public certificate reaches disk. Keep all private keys in memory.
  const { stdout } = await exec('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1', '-keyout', '-', '-out', '-'])
  const cert = stdout.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/)[0]
  await writeFile(ca, cert + '\n')
  let downloads = 0
  const server = createServer({ key: stdout, cert }, (request, response) => {
    if (request.method === 'GET' && request.url === '/catalog.json') response.writeHead(200, { 'Content-Type': 'application/json' }).end(index)
    else if (request.method === 'GET' && request.url === '/' + entry.url) {
      downloads++
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length }).end(bytes)
    } else response.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'https://127.0.0.1:' + server.address().port + '/catalog.json'
  const trust = { schemaVersion: 1, publishers: [{ publisher, keyId: signer.keyId, publicKey, appIds: [appId] }],
    catalog: { url, keyId: indexSigner.keyId, publicKey: indexSigner.publicKey.export({ type: 'spki', format: 'pem' }) } }
  return { server, entry, trust, downloads: () => downloads, offerInvalidIndex() {
    // A valid application publisher key does not authorize replacing the official catalog.
    index = signDistributionCatalog({ schemaVersion: 1, revision: 2, entries: [] }, { keyId: indexSigner.keyId, privateKey: signer.privateKey })
  } }
}

async function installWithElectron() {
  const { default: executable } = await import('electron')
  const profile = join(directory, 'electron')
  await mkdir(profile)
  const script = join(directory, 'desktop-test.mjs')
  const driver = new URL('./application-catalog-electron.mjs', import.meta.url)
  await writeFile(script, "import " + JSON.stringify(driver.href) + "\nimport './host/desktop.mjs'\n")
  const { DISPLAY, WAYLAND_DISPLAY, XDG_RUNTIME_DIR, XAUTHORITY } = process.env
  const { stdout } = await exec(executable, [script], {
    cwd: directory, env: { ...env, DISPLAY, WAYLAND_DISPLAY, XDG_RUNTIME_DIR, XAUTHORITY, ANYBOX_DESKTOP_USER_DATA: profile,
      ANYBOX_APPLICATION_TRUST: policy, ANYBOX_DEVELOPMENT_NODE_EXECUTABLE: process.execPath },
  })
  assert.match(stdout, /catalog-ui-completed/)
}

async function installWithApi(call, origin, { appId, version, archiveDigest }) {
  const catalog = await call('/app-packages/catalog')
  assert.equal(catalog.stale, false)
  assert.deepEqual(catalog.entries.map(item => item.archiveDigest), [archiveDigest])
  const request = { appId, version, archiveDigest, requestId: randomUUID() }
  let job = await call('/app-packages/catalog/install', request)
  const deadline = AbortSignal.timeout(120_000)
  while (!['installed', 'cancelled', 'failed', 'recovery-required'].includes(job.phase)) {
    await delay(100, undefined, { signal: deadline })
    job = await call('/app-packages/operations/' + job.id)
  }
  assert.equal(job.phase, 'installed', job.error?.code)
  assert.deepEqual(await call('/products'), [])
  const batch = await run('apply', '--endpoint', origin, '--app', appId, '--request-id', randomUUID())
  assert.equal(batch.phase, 'completed')
}

async function managed(source, identity) {
  const { appId, archiveDigest } = source.entry
  const child = fork(cli, ['serve'], { cwd: directory, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: { ...env, ANYBOX_WEB_PORT: '0', ANYBOX_CLIENT_DATABASE: join(directory, 'client.sqlite'),
      ANYBOX_APPLICATION_DIRECTORY: join(directory, 'desktop-apps'), ANYBOX_APPLICATION_TRUST: policy } })
  const exited = once(child, 'exit')
  try {
    const [ready] = await Promise.race([once(child, 'message', { signal: AbortSignal.timeout(30_000) }),
      exited.then(() => { throw new Error('Managed host exited before readiness') })])
    assert.equal(ready.type, 'ready')
    const call = async (path, body) => {
      const response = await fetch(ready.url + '/api/client/v1' + path, { signal: AbortSignal.timeout(120_000), redirect: 'error',
        ...(body ? { method: 'POST', headers: { Origin: ready.url, 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) })
      const result = await response.json()
      assert.ok(response.ok, path + ' ' + response.status + ' ' + result.error?.code)
      return result
    }
    assert.deepEqual(await call('/products'), [])
    await installWithApi(call, ready.url, source.entry)
    const status = await call('/app-packages')
    assert.deepEqual(status.operations.map(job => [job.fromCatalog, job.phase, job.identity]), [[true, 'installed', identity]])
    assert.deepEqual(status.activations.map(batch => batch.phase), ['completed'])
    assert.equal(source.downloads(), electron ? 3 : 2)
    const products = await call('/products')
    assert.deepEqual(products.map(item => [item.definition.id, item.state, item.desiredEnabled]), [[appId, 'disabled', false]])

    // The previous verified directory survives both a rejected refresh and a network outage.
    source.offerInvalidIndex()
    const rejected = await call('/app-packages/catalog')
    assert.equal(rejected.stale, true)
    assert.equal(rejected.error.code, 'catalog-signature-invalid')
    assert.equal(rejected.revision, 1)
    assert.deepEqual((await call('/app-packages')).installations[0].selected, identity)
    await new Promise(resolve => source.server.close(resolve))
    const cached = await call('/app-packages/catalog')
    assert.equal(cached.stale, true)
    assert.deepEqual(cached.entries.map(item => item.archiveDigest), [archiveDigest])
    assert.equal((await call('/products/' + appId + '/open', {})).state, 'running')
    assert.deepEqual(await call('/apps/' + appId + '/connections'), [])
    const web = await fetch(ready.url + products[0].definition.web.entry, { signal: AbortSignal.timeout(10_000) })
    assert.equal(web.status, 200)
    assert.match(web.headers.get('content-type'), /javascript/)
    assert.ok((await web.text()).length > 0)
    assert.equal((await call('/products/' + appId + '/stop', {})).state, 'disabled')
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    assert.deepEqual(await exited, [0, null])
  }
}

try {
  await stageMinimalHost(root, join(directory, 'host'))
  const source = await fixture()
  try {
    await writeFile(policy, JSON.stringify(source.trust))
    const options = ['--trust', policy, '--directory', join(directory, 'server-apps')]
    const listing = await run('catalog', ...options)
    assert.deepEqual(listing.entries.map(item => item.appId), ['personal-agent'])
    const requestId = randomUUID()
    const job = await run('install', '--from-catalog', 'personal-agent', '--request-id', requestId, ...options)
    assert.equal(job.phase, 'installed')
    assert.equal(source.downloads(), 1)
    const status = await run('installations', '--directory', join(directory, 'server-apps'))
    assert.equal(status.applications.length, 1)
    assert.equal(status.applications[0].selected, null)
    assert.deepEqual(status.applications[0].pending, job.identity)
    if (electron) {
      await installWithElectron()
      assert.equal(source.downloads(), 2)
    }
    await managed(source, job.identity)
    // After the catalog has gone offline, a repeated request must return its original outcome.
    const replay = await run('install', '--from-catalog', 'personal-agent', '--version', job.identity.version, '--request-id', requestId, ...options)
    assert.equal(replay.id, job.id)
    assert.equal(replay.phase, 'installed')
    console.log(JSON.stringify({ appId: job.identity.appId, version: job.identity.version, target: job.identity.target,
      archiveBytes: source.entry.archiveSize, cli: true, managed: true, electron, initiallyDisabled: true, rejectedCatalog: true, offlineOpen: true }))
  } finally { if (source.server.listening) await new Promise(resolve => source.server.close(resolve)) }
} finally { await rm(directory, { recursive: true, force: true }) }
