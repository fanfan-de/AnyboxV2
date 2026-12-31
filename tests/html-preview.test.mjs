import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { startHarnessServerHttp } from './helpers/harness-server-http.mjs'
import { startApplicationHttpServer } from '../packages/host/dist/http-server.js'
import { startManagedRoleProxy } from '../packages/host/dist/package-management/role-proxy.js'
import { createApplicationCatalog } from '../packages/host/dist/applications/registration.js'
import { createHarnessGateway } from '../packages/app-harness/dist/client/gateway.js'
import { harnessClientApplication } from '../packages/app-harness/dist/client/registration.js'
import { openHtmlPreview } from '../packages/app-harness/dist/web/html-preview.js'
import { previewAssetType } from '../packages/app-harness/dist/core/project-files/preview-asset.js'
import { deferred } from './helpers/controlled-models.mjs'

const entry = 'demo/场景.html'
const source = '\ufeff<!--' + 'a'.repeat(80_000) + '--><script src="./lib/main.js"></script>'
const payloads = new Map([['场景.html', Buffer.from(source)], ['lib/main.js', Buffer.from('window.loaded=true')], ['图.png', Buffer.from([0, 3, 128, 255])]])
async function setup(t, read) {
  const instanceId = randomUUID(), token = randomUUID(), calls = []
  const execution = await startHarnessServerHttp({
    readPreviewAsset(session, entry, path, signal) {
      calls.push({ session, entry, path })
      if (read) return read(signal, entry, path)
      const bytes = payloads.get(path)
      if (!bytes) throw Object.assign(new Error('missing'), { code: 'file-missing', name: 'ProjectFileError' })
      return { result: Promise.resolve({ contentType: previewAssetType(entry, path), bytes }), cancel() {}, done: Promise.resolve() }
    },
  }, 0, { access: {
    instance: { instanceId }, onRevoked: () => () => {},
    authenticate(header) { assert.equal(header, 'Bearer ' + token); return 'user' },
  } })
  const connection = { instanceId, id: 'device', endpoint: execution.url, revision: 1 }
  const gateway = createHarnessGateway({ async acquire(id) { assert.equal(id, connection.id); return { connection, token } } })
  const catalog = createApplicationCatalog([harnessClientApplication()])
  const client = await startApplicationHttpServer({ base: '/api/client/v1', catalog, service: () => gateway, transportSecret: 'role' })
  const proxy = await startManagedRoleProxy({ target: () => client.url, transportSecret: 'role' })
  t.after(async () => { await proxy.close(); await gateway.close(); await client.close(); await execution.close() })
  const headers = { Origin: proxy.url, 'X-Anybox-Expected-Instance-Id': instanceId, 'X-Anybox-Product-Id': 'agent', 'X-Anybox-Connection-Revision': '1' }
  const api = async (path, data, signal) => {
    const result = await fetch(proxy.url + '/api/connections/device/v1' + path, { method: data === undefined ? 'GET' : 'POST', signal,
      headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
    const body = await result.json()
    if (!result.ok) throw new Error(body.error.code)
    return body
  }
  const open = (path = entry, query = '?psy=1#start') => openHtmlPreview(api, { projectId: 'project', sessionId: 'session' }, path, query, new AbortController().signal)
  return { open, api, headers, connection, gateway, calls, origin: proxy.url }
}

const documentPath = path => '/sessions/session/project-files/document?path=' + encodeURIComponent(path)

test('document preview reads exactly the bound file as non-navigable JSON, without issuing a sandbox grant', async t => {
  const { open, api, headers, origin, connection, calls } = await setup(t)
  const path = 'demo/图.png', bytes = payloads.get('图.png')
  const url = origin + '/api/connections/device/v1' + documentPath(path)
  const response = await fetch(url, { headers })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /^application\/json/)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('access-control-allow-origin'), null)
  assert.deepEqual(await response.json(), { contentType: 'image/png', byteLength: bytes.length, base64: bytes.toString('base64') })
  assert.deepEqual(calls, [{ session: 'session', entry: path, path: '图.png' }])
  for (const invalid of [entry, 'lib/main.js', 'demo/.env.json', 'demo/secret.json', '../file.pdf', 'a/b.svg#x', '']) {
    await assert.rejects(api(documentPath(invalid)), /file-invalid/)
  }
  await assert.rejects(api(documentPath(path) + '&path=extra.pdf'), /file-invalid/)
  await assert.rejects(api(documentPath(path) + '&__anyboxProductId=agent'), /file-invalid/)
  await assert.rejects(api(documentPath(path).replace('/session/', '/a%2Fb/')), /invalid-input/)
  await assert.rejects(api('/sessions/session/project-files/asset?entry=foo.json&path=foo.json'), /not-found/)
  for (const file of [path, 'a.json', 'a.svg', 'a.md', 'a.pdf']) {
    await assert.rejects(api('/sessions/session/project-files/html', { path: file }), /file-invalid/)
  }
  assert.equal((await fetch(url, { headers: { ...headers, Origin: 'null' } })).status, 403)
  assert.equal((await fetch(url)).status, 400, 'a connection binding is mandatory')
  assert.equal(calls.length, 1, 'invalid requests do not read project files')
  const page = await open()
  for (const file of ['a.json', 'a.md', 'a.pdf']) {
    assert.equal((await fetch(new URL(file, origin + page.url), { headers: { Origin: 'null' } })).status, 400)
  }
  await page.close()
  await assert.rejects(api(documentPath('missing.pdf')), /file-missing/)
  connection.revision++
  await assert.rejects(api(documentPath(path)), /connection-changed/)
  assert.equal(calls.length, 3)
})

test('document preview preserves source bytes and refuses unexpected MIME or oversized content', async t => {
  const bytes = Buffer.from('\ufeff# 标题\r\n' + 'x'.repeat(100_000))
  const { api } = await setup(t, (_, entry, path) => {
    const result = { bytes: path === 'big.pdf' ? Buffer.alloc(10 * 1024 * 1024 + 1) : bytes,
      contentType: path === 'bad.svg' ? 'text/html' : previewAssetType(entry, path) }
    return { result: Promise.resolve(result), cancel() {}, done: Promise.resolve() }
  })
  assert.deepEqual(await api(documentPath('doc/说明.md')), { contentType: 'text/markdown', byteLength: bytes.length, base64: bytes.toString('base64') })
  await assert.rejects(api(documentPath('doc/bad.svg')), /file-unavailable/)
  await assert.rejects(api(documentPath('doc/big.pdf')), /file-too-large/)
})

test('abandoning a document GET cancels the read through the managed role proxy', { timeout: 5000 }, async t => {
  const started = deferred(), cancelled = deferred(), exit = deferred()
  const { api } = await setup(t, () => {
    started.resolve()
    return { result: exit.promise, done: exit.promise.then(() => {}), cancel: () => cancelled.resolve() }
  })
  const abort = new AbortController()
  const reading = api(documentPath('book.pdf'), undefined, abort.signal).catch(error => error)
  await started.promise
  abort.abort()
  try { await cancelled.promise } finally { exit.resolve({ bytes: new Uint8Array(), contentType: 'application/pdf' }) }
  assert.equal((await reading).name, 'AbortError')
})

test('project HTML opens as a scoped document with full source, a real query and relative resources', async t => {
  const { open, origin, calls, connection } = await setup(t)
  const page = await open()
  assert.equal(page.source, source)
  assert.match(page.url, /^\/api\/client\/v1\/apps\/agent\/sandbox-assets\/[a-f0-9-]{36}\/%E5%9C%BA%E6%99%AF\.html\?psy=1#start$/)
  const url = new URL(page.url, origin)
  const render = await fetch(url)
  assert.equal(render.status, 200)
  assert.deepEqual(Buffer.from(await render.arrayBuffer()), Buffer.from(source))
  assert.equal(calls.length, 1, 'source and first navigation use the same bytes')
  assert.equal(render.headers.get('referrer-policy'), 'no-referrer')
  assert.match(render.headers.get('content-security-policy'), /sandbox allow-scripts;/)
  assert.doesNotMatch(render.headers.get('content-security-policy'), /allow-same-origin/)
  const headers = { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' }
  const js = await fetch(new URL('./lib/main.js?v=2', url), { headers })
  assert.equal(js.status, 200)
  assert.equal(js.headers.get('access-control-allow-origin'), 'null')
  assert.match(js.headers.get('content-type'), /^text\/javascript/)
  assert.equal(await js.text(), 'window.loaded=true')
  const image = await fetch(new URL('图.png', url), { headers })
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), payloads.get('图.png'))
  assert.deepEqual(calls, ['场景.html', 'lib/main.js', '图.png'].map(path => ({ entry, path, session: 'session' })))
  for (const path of ['.env', 'other.html', 'lib/secret.js', 'lib%2fmain.js', 'lib%5cmain.js', '..%2Fmain.js', '/api/client/v1/connections', '/api/connections/device/v1/projects']) {
    const result = await fetch(new URL(path, url), { headers })
    assert.ok([400, 403, 404].includes(result.status), path)
    assert.equal(result.headers.get('access-control-allow-origin'), null)
  }
  assert.equal((await fetch(url, { headers: { Origin: 'https://foreign.invalid' } })).status, 403)
  assert.equal((await fetch(url, { method: 'POST', headers })).status, 403)
  assert.equal((await fetch(new URL('../' + randomUUID() + '/lib/main.js', url), { headers })).status, 404)
  assert.equal(calls.length, 3)
  await assert.rejects(open('demo/missing.html'), /file-missing/)
  await assert.rejects(open('../invalid.html'), /file-invalid/)
  connection.revision++
  assert.equal((await fetch(new URL('./lib/main.js', url), { headers })).status, 409)
})

test('gateway shutdown cancels the outstanding server file read', { timeout: 5000 }, async t => {
  const started = deferred(), cancelled = deferred(), exit = deferred()
  const { open, gateway } = await setup(t, () => {
    started.resolve()
    return { result: exit.promise, done: exit.promise.then(() => {}), cancel: () => cancelled.resolve() }
  })
  const opening = open().catch(error => error)
  await started.promise
  const stopped = gateway.close()
  try { await cancelled.promise } finally { exit.resolve({ bytes: new Uint8Array(), contentType: 'text/html' }) }
  await stopped
  assert.ok(await opening instanceof Error)
})

test('closing a preview revokes all relative resources without retiring an independent preview', async t => {
  const { open, origin } = await setup(t)
  const one = await open(), two = await open()
  await one.close()
  await one.close()
  for (const path of [one.url, 'lib/main.js']) {
    const response = await fetch(new URL(path, origin + one.url), { headers: { Origin: 'null' } })
    assert.equal(response.status, 404)
    assert.equal((await response.json()).error.code, 'file-expired')
  }
  const sibling = await fetch(new URL('lib/main.js', origin + two.url), { headers: { Origin: 'null' } })
  assert.equal(await sibling.text(), 'window.loaded=true')
  await two.close()
})

test('sandbox requests cannot reach a client application that does not opt in', async t => {
  const app = harnessClientApplication()
  const catalog = createApplicationCatalog([{ ...app, http: { ...app.http, sandboxAssets: undefined } }])
  const client = await startApplicationHttpServer({ base: '/api/client/v1', catalog, service: () => assert.fail('unexpected dispatch') })
  t.after(() => client.close())
  const response = await fetch(client.url + '/api/client/v1/apps/agent/sandbox-assets/' + randomUUID() + '/page.html', { headers: { Origin: 'null' } })
  assert.equal(response.status, 403)
})

test('a lost preview expires without a client close and cannot initiate more resource reads', async t => {
  let time = Date.now()
  const clock = t.mock.method(Date, 'now', () => time)
  const { open, calls, origin } = await setup(t)
  // The preview owner captured this clock. Restore ordinary time for the HTTP stack.
  clock.mock.restore()
  const page = await open()
  time += 10 * 60_000
  const response = await fetch(new URL('lib/main.js', origin + page.url), { headers: { Origin: 'null' } })
  assert.equal(response.status, 404)
  assert.equal((await response.json()).error.code, 'file-expired')
  assert.equal(calls.length, 1)
})
