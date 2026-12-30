import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { createHostAccessComponent, hostAccessServiceKey } from '../packages/host/dist/access.js'
import { createConnectionsComponent, connectionsServiceKey } from '../packages/app-harness/dist/client/connections.js'
import { startClientGateway } from './helpers/client-gateway.mjs'

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
async function fixture(implementation = { createConnectionsComponent, connectionsServiceKey }) {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-desktop-pair-'))
  const roots = [], keys = new Map(), reconciled = []
  let endpoint = 'http://127.0.0.1:12345', vaultFailure = false, issued = 0
  const execution = new Context(); roots.push(execution)
  await execution.installComponent(createLocalSqliteComponent(join(directory, 'harness.sqlite')))
  await execution.installComponent(createHostAccessComponent('Desktop execution'))
  const access = execution.get(hostAccessServiceKey), owner = 'desktop-local'
  const pairing = {
    async getLocal(signal) { signal.throwIfAborted(); return { endpoint, instanceId: access.instance.instanceId } },
    async issue(signal) { signal.throwIfAborted(); issued++; return (await access.issueManaged(owner, 'Desktop')).token },
    async reconcile(token, signal) { signal.throwIfAborted(); reconciled.push(token); await access.reconcileManaged(owner, token) },
  }
  const openEntry = (_namespace, id) => ({
    async getPassword() { if (vaultFailure) throw new Error('locked'); return keys.get(id) },
    async setPassword(value) { if (vaultFailure) throw new Error('locked'); keys.set(id, value) },
    async deleteCredential() { keys.delete(id) },
  })
  const fetcher = async (_url, options) => {
    options.signal.throwIfAborted()
    try { access.authenticate(options.headers.Authorization) } catch { return new Response('', { status: 401 }) }
    return Response.json(access.instance)
  }
  return {
    directory, keys, access, pairing, reconciled, fetch: fetcher, get issued() { return issued },
    active: async () => (await access.list()).filter(token => !token.revokedAt),
    setEndpoint(value) { endpoint = value }, failVault(value) { vaultFailure = value },
    async client(overrides = {}) {
      const root = new Context(); roots.push(root)
      await root.installComponent(createLocalSqliteComponent(join(directory, 'client.sqlite')))
      await root.installComponent(implementation.createConnectionsComponent({ openEntry, fetch: fetcher, localPairing: pairing, ...overrides }))
      return { root, connections: root.get(implementation.connectionsServiceKey) }
    },
    async close() { for (const root of roots.reverse()) await root.fiber.dispose(); await rm(directory, { recursive: true, force: true }) },
  }
}

test('local bootstrap keeps identity and name, issues its token per generation in memory, and changes revision only with the local port', async () => {
  const f = await fixture()
  try {
    let client = await f.client()
    assert.equal((await client.connections.retryLocal()).state, 'ready')
    const initial = (await client.connections.list())[0], token = (await client.connections.acquire(initial.id)).token
    const renamed = await client.connections.save({ ...initial, name: 'My Mac', expectedRevision: initial.revision })
    assert.equal(client.connections.localStatus().connectionRevision, renamed.revision)
    assert.equal((await client.connections.acquire(initial.id)).token, token, 'renaming keeps the token held by this generation')
    assert.equal((await client.connections.retryLocal()).state, 'ready')
    assert.equal(f.issued, 1, 'a held valid token is retained within one generation')
    await client.root.fiber.dispose()
    f.setEndpoint('http://127.0.0.1:54321')
    client = await f.client(); assert.equal((await client.connections.retryLocal()).state, 'ready')
    const updated = (await client.connections.list())[0]
    assert.equal(updated.id, initial.id); assert.equal(updated.instanceId, initial.instanceId)
    assert.equal(updated.name, 'My Mac'); assert.equal(updated.revision, renamed.revision + 1)
    const next = (await client.connections.acquire(updated.id)).token
    assert.notEqual(next, token); assert.equal(f.issued, 2)
    assert.throws(() => f.access.authenticate(`Bearer ${token}`), { code: 'authentication-failed' }, 'the earlier generation token is revoked')
    await client.root.fiber.dispose()
    client = await f.client(); assert.equal((await client.connections.retryLocal()).state, 'ready')
    assert.equal((await client.connections.list())[0].revision, updated.revision, 'a new token alone does not change the record')
    assert.equal(f.issued, 3)
    assert.equal((await f.access.list()).length, 1, 'tokens of earlier generations do not accumulate in the host ledger')
    const current = (await client.connections.acquire(updated.id)).token
    assert.equal(JSON.stringify(client.connections.localStatus()).includes(current), false)
    await client.root.fiber.dispose()
    assert.equal(f.keys.size, 0, 'the local token never reaches the system Vault')
    for (const value of [token, next, current]) assert.equal((await readFile(join(f.directory, 'client.sqlite'))).includes(Buffer.from(value)), false)
  } finally { await f.close() }
})

test('an unavailable Vault does not affect the local connection; a connection left by another launch is unavailable until paired', async () => {
  const f = await fixture()
  try {
    f.failVault(true)
    let client = await f.client()
    assert.equal((await client.connections.retryLocal()).state, 'ready')
    const saved = (await client.connections.list())[0], token = (await client.connections.acquire(saved.id)).token
    assert.equal(f.access.authenticate(`Bearer ${token}`), token.split('.')[0])
    assert.equal((await client.connections.check(saved.id)).instanceId, saved.instanceId)
    await client.root.fiber.dispose()
    client = await f.client(); assert.equal((await client.connections.retryLocal()).state, 'ready')
    assert.equal((await client.connections.list())[0].id, saved.id); assert.equal(f.issued, 2)
    await client.root.fiber.dispose()
    // Without the launcher's pairing the record remains listed but holds no credential of its own.
    client = await f.client({ localPairing: undefined })
    assert.equal((await client.connections.list())[0].id, saved.id)
    await assert.rejects(client.connections.acquire(saved.id), { code: 'connection-unavailable' })
    await assert.rejects(client.connections.check(saved.id), { code: 'connection-unavailable' })
    assert.equal(f.keys.size, 0)
  } finally { await f.close() }
})

test('a failed first local save revokes its managed orphan and keeps no token', async () => {
  const f = await fixture()
  let offline = true
  try {
    const client = await f.client({ fetch: (url, options) => offline ? Promise.reject(new Error('offline')) : f.fetch(url, options) })
    const failed = await client.connections.retryLocal()
    assert.equal(failed.state, 'failed'); assert.equal(failed.error.code, 'connection-unavailable')
    assert.deepEqual(await client.connections.list(), [])
    assert.equal((await f.active()).length, 0)
    offline = false; assert.equal((await client.connections.retryLocal()).state, 'ready')
    assert.equal((await f.active()).length, 1)
    assert.equal(f.keys.size, 0)
  } finally { await f.close() }
})

test('a failed managed reconciliation after commit preserves the held token and retry does not issue another token', async () => {
  const f = await fixture()
  let failRetain = true
  try {
    const client = await f.client({ localPairing: { ...f.pairing, async reconcile(token, signal) {
      if (token && failRetain) throw Object.assign(new Error('private host unavailable'), { code: 'local-unavailable' })
      return f.pairing.reconcile(token, signal)
    } } })
    const failed = await client.connections.retryLocal()
    assert.equal(failed.state, 'failed'); assert.equal(failed.error.code, 'local-unavailable')
    const saved = (await client.connections.list())[0], token = (await client.connections.acquire(saved.id)).token
    assert.equal(f.access.authenticate(`Bearer ${token}`), token.split('.')[0])
    assert.equal(f.issued, 1)
    failRetain = false
    const ready = await client.connections.retryLocal()
    assert.equal(ready.state, 'ready'); assert.equal(ready.connectionId, saved.id)
    assert.equal(ready.connectionRevision, saved.revision); assert.equal(f.issued, 1)
    assert.equal((await client.connections.acquire(saved.id)).token, token)
  } finally { await f.close() }
})

test('a failed orphan cleanup is retried durably before issuing the next local token', async () => {
  const f = await fixture()
  let offline = true, failOrphanCleanup = true
  try {
    let client = await f.client({ fetch: (url, options) => offline ? Promise.reject(new Error('offline')) : f.fetch(url, options),
      localPairing: { ...f.pairing, async reconcile(token, signal) {
        if (!token && f.issued > 0 && failOrphanCleanup) throw Object.assign(new Error('private host unavailable'), { code: 'local-unavailable' })
        return f.pairing.reconcile(token, signal)
      } } })
    assert.equal((await client.connections.retryLocal()).state, 'failed')
    assert.deepEqual(await client.connections.list(), [])
    const orphan = (await f.active())[0]
    assert.ok(orphan)
    await client.root.fiber.dispose()
    offline = false; failOrphanCleanup = false
    client = await f.client()
    assert.equal((await client.connections.retryLocal()).state, 'ready')
    const active = await f.active()
    assert.equal(active.length, 1); assert.notEqual(active[0].id, orphan.id)
  } finally { await f.close() }
})

test('revoked credentials recover with the same connection; changed local identity requires explicit separate connection', async () => {
  const f = await fixture()
  try {
    const client = await f.client(); await client.connections.retryLocal()
    const saved = (await client.connections.list())[0], old = (await client.connections.acquire(saved.id)).token
    await f.access.revoke(old.split('.')[0])
    assert.equal((await client.connections.retryLocal()).state, 'ready')
    const current = (await client.connections.list())[0]
    assert.equal(current.id, saved.id); assert.equal(current.revision, saved.revision, 'replacing the token does not change the record')
    assert.notEqual((await client.connections.acquire(saved.id)).token, old)
    const issued = f.issued, reconciliations = f.reconciled.length
    await f.access.resetIdentity()
    const failed = await client.connections.retryLocal()
    assert.equal(failed.state, 'failed'); assert.equal(failed.error.code, 'instance-mismatch')
    assert.equal(f.issued, issued); assert.equal(f.reconciled.length, reconciliations)
    assert.equal((await client.connections.list())[0].instanceId, saved.instanceId)
  } finally { await f.close() }
})

test('unmanaged valid local credentials are replaced by an owned token without revoking unrelated access', async () => {
  const f = await fixture()
  try {
    let client = await f.client({ localPairing: undefined })
    const manual = await f.access.issue('Manual')
    const saved = await client.connections.save({ name: 'Existing', endpoint: 'http://127.0.0.1:12345', token: manual.token })
    await client.root.fiber.dispose(); client = await f.client()
    assert.equal((await client.connections.retryLocal()).state, 'ready')
    assert.equal((await client.connections.list())[0].id, saved.id)
    assert.equal(f.access.authenticate(`Bearer ${manual.token}`), manual.record.id)
    assert.notEqual((await client.connections.acquire(saved.id)).token, manual.token)
    assert.equal(f.keys.size, 0, 'the adopted connection retires its stored credential')
    const entered = await client.connections.save({ ...(await client.connections.list())[0], token: manual.token, expectedRevision: (await client.connections.list())[0].revision })
    assert.equal((await client.connections.acquire(entered.id)).token, manual.token, 'an explicitly entered token is honoured and stored')
    assert.equal(f.keys.size, 1)
    assert.equal((await client.connections.retryLocal()).state, 'ready')
    assert.notEqual((await client.connections.acquire(entered.id)).token, manual.token); assert.equal(f.keys.size, 0)
  } finally { await f.close() }
})

test('a local connection stored by an earlier version is adopted without reading its Vault credential, which is then retired', async () => {
  const f = await fixture()
  try {
    // Earlier versions kept the managed token in the Vault and recorded the connection as the local owner.
    let client = await f.client({ localPairing: undefined })
    const old = (await f.access.issueManaged('desktop-local', 'Desktop')).token
    const stored = await client.connections.save({ name: 'My Mac', endpoint: 'http://127.0.0.1:12345', token: old })
    await client.root.get('local-storage').transaction(tx => { tx.execute('INSERT INTO harness_client_local_connection VALUES(1,?,?)', [stored.id, stored.instanceId]) })
    assert.equal(f.keys.size, 1)
    await client.root.fiber.dispose()
    f.failVault(true)
    client = await f.client(); assert.equal((await client.connections.retryLocal()).state, 'ready')
    const adopted = (await client.connections.list())[0]
    assert.equal(adopted.id, stored.id); assert.equal(adopted.name, 'My Mac'); assert.equal(adopted.revision, stored.revision, 'retiring the stored credential does not change the public record')
    assert.throws(() => f.access.authenticate(`Bearer ${old}`), { code: 'authentication-failed' })
    assert.equal((await f.active()).length, 1); assert.equal(f.keys.size, 0)
    await client.root.fiber.dispose()
    client = await f.client(); assert.equal((await client.connections.retryLocal()).state, 'ready')
    assert.equal((await client.connections.list())[0].revision, adopted.revision)
  } finally { await f.close() }
})

test('bootstrap is deduplicated, does not block readiness and shutdown waits for cancelled private work to exit', async () => {
  const f = await fixture(), entered = deferred(), exited = deferred(), release = deferred()
  let attempts = 0, signal
  try {
    const client = await f.client({ localPairing: { ...f.pairing, async getLocal(value) {
      signal = value; attempts++; entered.resolve()
      await release.promise; exited.resolve(); value.throwIfAborted()
      return f.pairing.getLocal(value)
    } } })
    await entered.promise
    const a = client.connections.retryLocal(), b = client.connections.retryLocal()
    assert.equal(a, b); assert.equal(attempts, 1)
    assert.deepEqual(await client.connections.list(), [])
    const remote = await f.access.issue('Remote')
    const saved = await client.connections.save({ name: 'Remote remains usable', endpoint: 'https://remote.test', token: remote.token })
    assert.equal((await client.connections.acquire(saved.id)).token, remote.token)
    let closed = false
    const closing = client.root.fiber.dispose().then(() => { closed = true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(signal.aborted, true); assert.equal(closed, false)
    release.resolve(); await exited.promise; await closing
    assert.equal((await a).error.code, 'cancelled')
    await assert.rejects(client.connections.retryLocal(), { code: 'service-unavailable' })
  } finally { release.resolve(); await f.close() }
})

test('shutdown after the local token is accepted joins reconciliation without revoking it; the next generation replaces it', async () => {
  const f = await fixture(), entered = deferred(), release = deferred()
  let signal
  try {
    let client = await f.client({ localPairing: { ...f.pairing, async reconcile(token, value) {
      if (!token) return f.pairing.reconcile(token, value)
      signal = value; entered.resolve(); await release.promise; value.throwIfAborted()
      return f.pairing.reconcile(token, value)
    } } })
    await entered.promise
    const operation = client.connections.retryLocal()
    let closed = false
    const closing = client.root.fiber.dispose().then(() => { closed = true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(signal.aborted, true); assert.equal(closed, false)
    release.resolve(); await closing
    assert.equal((await operation).error.code, 'cancelled')
    assert.equal((await f.active()).length, 1)
    assert.equal(f.issued, 1)
    client = await f.client(); assert.equal((await client.connections.retryLocal()).state, 'ready')
    assert.equal(f.issued, 2); assert.equal((await client.connections.list())[0].revision, 1)
    assert.equal((await f.active()).length, 1)
  } finally { release.resolve(); await f.close() }
})

test('local gateway exposes only status and accepts empty retries; ordinary Web clients cannot invoke pairing', async () => {
  const f = await fixture(); let gateway
  try {
    const client = await f.client(); await client.connections.retryLocal()
    gateway = await startClientGateway(client.connections, { picker: { supported: true } })
    const local = await (await fetch(gateway.url + '/api/client/v1/local')).json()
    assert.equal(local.instanceId, f.access.instance.instanceId); assert.equal(local.picker, true); assert.equal(local.status.state, 'ready')
    const post = body => fetch(gateway.url + '/api/client/v1/local/retry', { method: 'POST', headers: { Origin: gateway.url, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    assert.equal((await post({ endpoint: 'https://other.test', token: 'secret' })).status, 400)
    assert.equal((await (await post({})).json()).state, 'ready')
    await gateway.close(); await client.root.fiber.dispose()
    const web = await f.client({ localPairing: undefined }); gateway = await startClientGateway(web.connections)
    assert.deepEqual(await (await fetch(gateway.url + '/api/client/v1/local')).json(), { instanceId: null, picker: false })
    assert.equal((await post({})).status, 403)
  } finally { await gateway?.close(); await f.close() }
})

test('a stopped launcher exposes the previous connection for grouping only, never as a live local instance', async () => {
  const f = await fixture(), entered = deferred(), release = deferred()
  let gateway
  try {
    let client = await f.client()
    const ready = await client.connections.retryLocal()
    await client.root.fiber.dispose()
    client = await f.client({ localPairing: { ...f.pairing, async getLocal() { entered.resolve(); await release.promise; return undefined } } })
    await entered.promise
    gateway = await startClientGateway(client.connections, { picker: { supported: true } })
    const read = async () => (await fetch(gateway.url + '/api/client/v1/local')).json()
    const pending = { enabled: true, canStart: false, state: 'pending', instanceId: null, connectionId: null, ownedConnectionId: ready.connectionId }
    assert.deepEqual(await read(), { instanceId: null, picker: false, status: pending })
    const attempt = client.connections.retryLocal()
    release.resolve()
    const disabled = { ...pending, state: 'disabled' }
    assert.deepEqual(await attempt, disabled)
    assert.deepEqual(await read(), { instanceId: null, picker: false, status: disabled })
    await assert.rejects(client.connections.acquire(ready.connectionId), { code: 'connection-unavailable' })
    assert.equal(f.issued, 1)
    await client.connections.remove(ready.connectionId, ready.connectionRevision)
    assert.equal((await read()).status.ownedConnectionId, undefined)
    await gateway.close(); gateway = undefined
    await client.root.fiber.dispose()
    client = await f.client({ localPairing: { ...f.pairing, async getLocal() { return undefined } } })
    assert.equal((await client.connections.retryLocal()).ownedConnectionId, undefined)
  } finally { release.resolve(); await gateway?.close(); await f.close() }
})

test('a saved connection with a different pinned instance cannot become the local entry while the launcher is offline', async () => {
  const f = await fixture()
  try {
    let client = await f.client({ localPairing: undefined })
    const manual = await f.access.issue('Manual')
    const saved = await client.connections.save({ name: '本机', endpoint: 'http://127.0.0.1:12345', token: manual.token })
    await client.root.get('local-storage').transaction(tx => {
      tx.execute('INSERT INTO harness_client_local_connection VALUES(1,?,?)', [saved.id, '00000000-0000-0000-0000-000000000000'])
    })
    await client.root.fiber.dispose()
    client = await f.client({ localPairing: { ...f.pairing, async getLocal() { return undefined } } })
    assert.equal((await client.connections.retryLocal()).ownedConnectionId, undefined)
    assert.equal((await client.connections.acquire(saved.id)).token, manual.token)
  } finally { await f.close() }
})

test('desktop bootstrap and status remain client-only; explicit concurrent starts launch once and preserve pairing', async () => {
  const f = await fixture(), entered = deferred(), release = deferred()
  let running = false, starts = 0, reads = 0
  try {
    const client = await f.client({ localPairing: { ...f.pairing,
      async getLocal(signal) { reads++; return running ? f.pairing.getLocal(signal) : undefined },
      async start(signal) { starts++; entered.resolve(); await release.promise; signal.throwIfAborted(); running = true },
    } })
    await new Promise(resolve => setImmediate(resolve))
    for (let i = 0; i < 3; i++) assert.deepEqual(client.connections.localStatus(), { enabled: true, canStart: true, state: 'disabled', instanceId: null, connectionId: null })
    assert.equal(starts, 0); assert.equal(reads, 1); assert.equal(f.issued, 0); assert.equal(f.keys.size, 0)
    const a = client.connections.retryLocal(), b = client.connections.retryLocal()
    assert.equal(a, b); await entered.promise; assert.equal(starts, 1)
    release.resolve(); assert.equal((await a).state, 'ready'); assert.equal((await b).state, 'ready')
    assert.equal(f.issued, 1)
  } finally { release.resolve(); await f.close() }
})

test('an explicit start during read-only bootstrap is not lost or duplicated', async () => {
  const f = await fixture(), entered = deferred(), release = deferred()
  let starts = 0
  try {
    const client = await f.client({ localPairing: { ...f.pairing,
      async getLocal(signal) { if (!starts) { entered.resolve(); await release.promise; return undefined } return f.pairing.getLocal(signal) },
      async start() { starts++ },
    } })
    await entered.promise
    const a = client.connections.retryLocal(), b = client.connections.retryLocal()
    assert.equal(a, b); assert.equal(starts, 0)
    release.resolve()
    assert.equal((await a).state, 'ready'); assert.equal((await b).state, 'ready'); assert.equal(starts, 1)
  } finally { release.resolve(); await f.close() }
})

test('closing the client cancels and joins an explicit start; an already cancelled request cannot start a service', async () => {
  const f = await fixture(), entered = deferred(), release = deferred()
  let starts = 0, signal
  try {
    const client = await f.client({ localPairing: { ...f.pairing, async getLocal() { return undefined },
      async start(value) { starts++; signal = value; entered.resolve(); await release.promise; value.throwIfAborted() },
    } })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await client.connections.retryLocal(AbortSignal.abort())).error.code, 'cancelled')
    assert.equal(starts, 0)
    const starting = client.connections.retryLocal(); await entered.promise
    let closed = false
    const closing = client.root.fiber.dispose().then(() => { closed = true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(signal.aborted, true); assert.equal(closed, false)
    release.resolve(); await closing
    assert.equal((await starting).error.code, 'cancelled'); assert.equal(f.issued, 0)
  } finally { release.resolve(); await f.close() }
})

for (const name of ['app-harness', 'app-personal-agent']) {
  test(name + ' never sends a launcher token after same-port reuse or a user endpoint change', async () => {
    const f = await fixture(await import('../packages/' + name + '/dist/client/connections.js'))
    let generation = 'first', requests = 0
    try {
      const { connections } = await f.client({
        localPairing: { ...f.pairing, async getLocal(signal) { return { ...await f.pairing.getLocal(signal), generation } } },
        async fetch(...args) {
          requests++
          const response = await f.fetch(...args)
          return name === 'app-personal-agent' && response.ok
            ? Response.json({ ...await response.json(), capabilities: ['personal-agent.v1', 'products.v2'] })
            : response
        },
      })
      const initial = await connections.retryLocal()
      assert.equal(initial.state, 'ready', initial.error?.code)
      const connection = (await connections.list())[0]
      const { token } = await connections.acquire(connection.id)
      const sent = requests
      await assert.rejects(connections.save({ ...connection, endpoint: 'http://127.0.0.1:54321', expectedRevision: connection.revision }), { code: 'invalid-token' })
      generation = 'second'
      await assert.rejects(connections.check(connection.id), { code: 'connection-unavailable' })
      await assert.rejects(connections.acquire(connection.id), { code: 'connection-unavailable' })
      assert.equal(connections.localStatus().state, 'disabled')
      assert.equal(requests, sent)
      const restored = await connections.retryLocal()
      assert.equal(restored.connectionId, initial.connectionId)
      assert.equal(restored.state, 'ready')
      assert.notEqual((await connections.acquire(connection.id)).token, token)
      generation = 'third'
      assert.equal((await connections.inspectLocal(new AbortController().signal)).state, 'disabled')
      assert.equal(f.issued, 2)
    } finally { await f.close() }
  })
}
