import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { setupServer } from '../dist/package/execution.js'
import { checkLinuxVault, setupOrigin } from '../dist/package/server-setup.js'

test('Harness server setup accepts one TLS origin or explicit loopback without credentials', () => {
  for (const value of ['https://example.org', 'http://127.0.0.1:3001', 'http://[::1]:4567/']) {
    assert.equal(setupOrigin(value).origin, new URL(value).origin)
  }
  for (const value of ['wrong', 'http://example.org', 'http://localhost', 'http://127.1', 'http://0x7f000001', 'http://[::1]:0',
    'https://user:secret@example.org', 'https://example.org?secret', 'https://example.org/#secret', 'https://example.org/x/..', 'https://example.org\\@other']) {
    assert.throws(() => setupOrigin(value), { code: 'invalid-public-url', message: 'invalid-public-url' })
  }
})

test('Linux diagnostic only checks the default collection and lock metadata; errors are redacted', async () => {
  const signal = new AbortController().signal
  for (const [locked, expected] of [['v b false', 'ok'], ['v b true', 'blocked'], ['unknown-secret', 'blocked']]) {
    const calls = []
    const result = await checkLinuxVault(signal, async args => {
      calls.push(args)
      return calls.length === 1 ? 'o "/org/freedesktop/secrets/collection/test"' : locked
    })
    assert.deepEqual(calls, [
      ['/org/freedesktop/secrets', 'org.freedesktop.Secret.Service', 'ReadAlias', 's', 'default'],
      ['/org/freedesktop/secrets/collection/test', 'org.freedesktop.DBus.Properties', 'Get', 'ss', 'org.freedesktop.Secret.Collection', 'Locked'],
    ])
    assert.equal(result.status, expected)
    assert.doesNotMatch(result.detail, /unknown-secret/)
  }
  const missing = await checkLinuxVault(signal, async () => 'o "/"')
  assert.equal(missing.status, 'blocked')
  const unavailable = await checkLinuxVault(signal, async () => { throw new Error('private-error') })
  assert.equal(unavailable.status, 'blocked')
  assert.doesNotMatch(unavailable.detail, /private-error/)
  const noHelper = await checkLinuxVault(signal, async () => { throw Object.assign(new Error(), { code: 'ENOENT' }) })
  assert.equal(noHelper.status, 'unknown')
  const controller = new AbortController()
  await assert.rejects(checkLinuxVault(controller.signal, async () => {
    controller.abort()
    throw new Error('cancelled')
  }), { name: 'AbortError' })
})

async function localEndpoint(t, handler) {
  // Keep the real login session completely out of the probe.
  const previous = process.env.DBUS_SESSION_BUS_ADDRESS
  process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/dev/null/no-bus'
  const server = createServer(handler)
  t.after(async () => {
    if (previous === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS
    else process.env.DBUS_SESSION_BUS_ADDRESS = previous
    server.closeAllConnections()
    if (server.listening) await new Promise(resolve => server.close(resolve))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { directory: resolve('data/server/agent'), databasePath: resolve('data/server/execution.sqlite'),
    publicUrl: `http://127.0.0.1:${server.address().port}`, signal: new AbortController().signal }
}

test('installed Harness setup scopes model storage, omits credentials and never follows a redirect', async t => {
  const requests = []
  const input = await localEndpoint(t, (request, response) => {
    requests.push([request.method, request.url, request.headers.authorization, request.headers.cookie])
    if (requests.length === 1) response.writeHead(302, { location: '/redirect-secret' })
    else response.writeHead(401)
    response.end()
  })
  const first = await setupServer(input)
  assert.equal(first.checks[0].status, 'blocked')
  assert.doesNotMatch(JSON.stringify(first), /redirect-secret/)
  assert.equal(requests.length, 1)
  const second = await setupServer(input)
  assert.equal(second.checks[0].status, 'ok')
  assert.deepEqual(first.execution, second.execution)
  assert.equal(first.execution.harnessDatabasePath, input.databasePath)
  assert.equal(first.execution.modelsConfigPath, join(input.directory, 'models.json'))
  if (process.platform === 'linux') assert.notEqual(first.checks[1].status, 'ok')
  const other = await setupServer({ ...input, directory: resolve('data/other/agent') })
  assert.notEqual(other.execution.credentialNamespace, first.execution.credentialNamespace)
  assert.notEqual(other.execution.modelsCatalogDatabasePath, first.execution.modelsCatalogDatabasePath)
  assert.deepEqual(requests, Array(3).fill(['HEAD', '/api/v1/instance', undefined, undefined]))
})

test('setup cancellation closes the pending probe before returning', async t => {
  const controller = new AbortController()
  let closed
  const input = await localEndpoint(t, request => {
    closed = once(request.socket, 'close')
    controller.abort()
  })
  await assert.rejects(setupServer({ ...input, signal: controller.signal }), { name: 'AbortError' })
  await closed
  await assert.rejects(setupServer({ ...input, signal: controller.signal }), { name: 'AbortError' })
})

test('an unavailable endpoint does not look deployed and a relative data path is refused', async t => {
  const input = await localEndpoint(t, request => request.socket.destroy())
  await assert.rejects(setupServer({ ...input, databasePath: 'relative.sqlite' }), /invalid-server-path/)
  const result = await setupServer(input)
  assert.equal(result.checks[0].status, 'unknown')
})
