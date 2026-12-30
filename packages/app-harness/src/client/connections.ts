import { randomUUID } from 'node:crypto'
import { AsyncEntry } from '@napi-rs/keyring'
import type { Component } from '@nya/core'
import { createSystemKeyringStore } from '@anybox/api-key-manager'
import type { SystemKeyringStore, SystemKeyringOptions } from '@anybox/api-key-manager'
import { localStorageServiceKey } from '@anybox/storage-sqlite/port'
import type { LocalStoragePort, StorageMigration } from '@anybox/storage-sqlite/port'
import { hostFailure } from './connection-failure.js'
import type { InstanceInfo } from './connection-failure.js'

export const connectionsServiceKey = 'client.connections'
export interface Connection { readonly id: string; readonly name: string; readonly endpoint: string; readonly instanceId: string; readonly revision: number; readonly credentialConfigured: boolean }
/** A record without credentialRef is the launcher-owned local connection; its token is never persisted. */
interface Stored extends Omit<Connection, 'credentialConfigured'> { readonly credentialRef?: string; readonly legacyCredentialRef?: string }
export interface ConnectionInput { readonly id?: string; readonly name: string; readonly endpoint: string; readonly token?: string; readonly expectedRevision?: number }
export interface ConnectionLease { readonly connection: Connection; readonly token: string }
/** Trusted desktop callbacks. Tokens never appear in the public pairing projection. */
export interface DesktopLocalPairingOptions {
  /** Read-only: undefined means the desktop has not started a local server. */
  getLocal(signal: AbortSignal): Promise<{ readonly endpoint: string; readonly instanceId: string; readonly generation?: string } | undefined>
  /** Called only by an explicit retry/start action, never by bootstrap or status reads. */
  start?(signal: AbortSignal): Promise<void>
  issue(signal: AbortSignal): Promise<string>
  reconcile(retainedToken: string | undefined, signal: AbortSignal): Promise<void>
}
export interface LocalPairingStatus {
  readonly enabled: boolean
  readonly canStart?: boolean
  /** Navigation hint only. A previous generation cannot establish current local trust or reachability. */
  readonly ownedConnectionId?: string
  readonly state: 'disabled' | 'pending' | 'ready' | 'failed'
  readonly instanceId: string | null
  readonly connectionId: string | null
  readonly connectionRevision?: number
  readonly error?: { readonly code: string }
}
export interface ConnectionsPort {
  list(): Promise<readonly Connection[]>
  save(input: ConnectionInput, signal?: AbortSignal): Promise<Connection>
  remove(id: string, revision: number): Promise<void>
  acquire(id: string, signal?: AbortSignal): Promise<ConnectionLease>
  check(id: string, signal?: AbortSignal): Promise<InstanceInfo>
  localStatus(): LocalPairingStatus
  inspectLocal(signal: AbortSignal): Promise<LocalPairingStatus>
  retryLocal(signal?: AbortSignal): Promise<LocalPairingStatus>
}
// The former shared tables are a read-only import source. Each application keeps its own copy.
const migrations: readonly StorageMigration[] = [{ version: 1, up(tx) {
  tx.execute('CREATE TABLE harness_client_connections (id TEXT PRIMARY KEY, record TEXT NOT NULL)')
  tx.execute('CREATE TABLE harness_client_credential_intents (id TEXT PRIMARY KEY)')
  if (tx.get("SELECT name FROM sqlite_master WHERE type='table' AND name='client_connections'")) {
    for (const row of tx.all('SELECT record FROM client_connections')) {
      const previous = JSON.parse(String(row.record)) as Stored
      const record: Stored = { ...previous, credentialRef: randomUUID(), legacyCredentialRef: previous.credentialRef }
      tx.execute('INSERT INTO harness_client_connections VALUES(?,?)', [record.id, JSON.stringify(record)])
    }
  }
} }, { version: 2, up(tx) {
  tx.execute('CREATE TABLE harness_client_local_connection (slot INTEGER PRIMARY KEY CHECK(slot=1), connection_id TEXT NOT NULL, instance_id TEXT NOT NULL)')
  if (tx.get("SELECT name FROM sqlite_master WHERE type='table' AND name='client_local_connection'")) {
    tx.execute('INSERT INTO harness_client_local_connection SELECT * FROM client_local_connection')
  }
} }]
// The offline distribution migration may check the prior local binding. Only
// this application interprets its current and historical connection tables.
export function readLocalInstanceBinding(storage: LocalStoragePort, signal: AbortSignal) {
  return storage.read(reader => {
    for (const table of ['harness_client_local_connection', 'client_local_connection']) {
      if (!reader.get("SELECT name FROM sqlite_master WHERE type='table' AND name=?", [table])) continue
      const row = reader.get(`SELECT instance_id FROM ${table} WHERE slot=1`)
      if (!row) return undefined
      if (typeof row.instance_id !== 'string' || !row.instance_id) throw hostFailure('invalid-instance', 409)
      return row.instance_id
    }
    return undefined
  }, signal)
}
export function connectionEndpoint(value: string): string {
  try {
    const url = new URL(value)
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) || url.username || url.password || url.search || url.hash) throw new Error()
    return url.href.replace(/\/$/, '')
  } catch { throw hostFailure('invalid-endpoint') }
}
const view = ({ credentialRef: _, legacyCredentialRef: _legacy, ...record }: Stored): Connection => Object.freeze({ ...record, credentialConfigured: true })
export async function inspectInstance(endpoint: string, token: string, signal: AbortSignal, fetcher = globalThis.fetch): Promise<InstanceInfo> {
  let response: Response
  try { response = await fetcher(`${endpoint}/api/v1/instance`, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal }) }
  catch { throw hostFailure(signal.aborted ? 'cancelled' : 'connection-unavailable', 503) }
  try {
    if (!response.ok) throw hostFailure(response.status === 401 ? 'authentication-failed' : 'connection-unavailable', response.status === 401 ? 401 : 503)
    const reader = response.body?.getReader(); const chunks: Uint8Array[] = []; let size = 0
    if (reader) try { while (true) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > 65536) throw hostFailure('invalid-instance', 502); chunks.push(part.value) } } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as InstanceInfo
    if (value.apiVersion !== 1) throw hostFailure('version-incompatible', 409)
    if (typeof value.instanceId !== 'string' || !/^[0-9a-f-]{36}$/.test(value.instanceId) || typeof value.name !== 'string' || !Array.isArray(value.capabilities) || value.capabilities.some(x => typeof x !== 'string')) throw hostFailure('invalid-instance', 502)
    return value
  } finally { if (!response.bodyUsed) await response.body?.cancel().catch(() => {}) }
}
/** Private agent connection configuration; its runtime owns storage, credentials and network operations. */
export interface ClientConnectionsOptions {
  readonly namespace?: string
  readonly openEntry?: SystemKeyringOptions['openEntry']
  readonly fetch?: typeof fetch
  readonly localPairing?: DesktopLocalPairingOptions
}
export function createConnectionsComponent(options: ClientConnectionsOptions = {}): Component.Object<void, { [localStorageServiceKey]: LocalStoragePort }> {
  return { name: 'client-connections', inject: [localStorageServiceKey], async apply(ctx, _config, deps) {
    const db = deps[localStorageServiceKey]; await db.migrate('agent-client-connections', migrations)
    let vault: SystemKeyringStore | undefined, legacyVault: SystemKeyringStore | undefined, accepting = true, tail: Promise<unknown> = Promise.resolve()
    let local: LocalPairingStatus = Object.freeze({ enabled: !!options.localPairing, state: options.localPairing ? 'pending' : 'disabled', instanceId: null, connectionId: null })
    // Only a launcher-enabled client may group a saved connection with the fixed local entry.
    // The owner row survives removal, so require a matching connection and pinned instance.
    let ownedConnectionId = options.localPairing ? await db.read(reader => reader.get<{ id: string }>(`
      SELECT c.id FROM harness_client_local_connection o JOIN harness_client_connections c ON c.id=o.connection_id
      WHERE o.slot=1 AND json_extract(c.record,'$.id')=c.id AND json_extract(c.record,'$.instanceId')=o.instance_id
    `)?.id) : undefined
    const localStatus = (): LocalPairingStatus => options.localPairing ? Object.freeze({
      ...local, canStart: !!options.localPairing.start,
      ...(!local.instanceId && ownedConnectionId ? { ownedConnectionId } : {}),
    }) : local
    let pairing: Promise<LocalPairingStatus> | undefined
    let pairingStartsService = false
    let requestedStart: Promise<LocalPairingStatus> | undefined
    const controllers = new Set<AbortController>(), pending = new Set<Promise<unknown>>()
    // Launcher-issued tokens of the local connection, by connection id. They belong to this component
    // generation only: never written to the system Vault or SQLite, and issued again after a restart.
    const localTokens = new Map<string, string>()
    const lifetime = new AbortController()
    let generation: string | undefined
    // A loopback port can be reused. A saved instance and endpoint alone cannot
    // authorize forwarding a memory-only token to a later service generation.
    const currentLocal = async (record: Stored, signal?: AbortSignal) => {
      if (!generation || !localTokens.has(record.id)) return true
      const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
      const target = await options.localPairing!.getLocal(active)
      active.throwIfAborted()
      if (target?.generation === generation && target.instanceId === record.instanceId && connectionEndpoint(target.endpoint) === record.endpoint) return true
      localTokens.delete(record.id)
      local = Object.freeze({ enabled: true, state: 'disabled', instanceId: null, connectionId: null })
      return false
    }
    const track = <T>(work: () => Promise<T>): Promise<T> => {
      if (!accepting) return Promise.reject(hostFailure('service-unavailable', 503))
      const result = work(); pending.add(result)
      void result.finally(() => pending.delete(result)).catch(() => {})
      return result
    }
    const openVault = (namespace: string) => createSystemKeyringStore({ namespace, openEntry: options.openEntry ?? ((service, id) => {
      const entry = new AsyncEntry(service, id, { linux: { store: 'secret-service' } })
      return { getPassword: () => entry.getPassword(), setPassword: value => entry.setPassword(value), deleteCredential: () => entry.deleteCredential() }
    }) })
    const secrets = () => vault ??= openVault(`${options.namespace ?? 'anybox.client'}.agent`)
    const legacySecrets = () => legacyVault ??= openVault(options.namespace ?? 'anybox.client')
    const credential = async <T>(work: (store: SystemKeyringStore) => Promise<T>): Promise<T> => {
      try { return await work(secrets()) } catch { throw hostFailure('credential-unavailable', 503) }
    }
    const queue = <T>(work: () => Promise<T>): Promise<T> => {
      if (!accepting) return Promise.reject(hostFailure('service-unavailable', 503))
      const result = tail.then(() => { if (!accepting) throw hostFailure('service-unavailable', 503); return work() })
      tail = result.catch(() => {}); return result
    }
    const get = async (id: string): Promise<Stored> => {
      const row = await db.read(r => r.get('SELECT record FROM harness_client_connections WHERE id=?', [id]))
      if (!row) throw hostFailure('not-found', 404)
      return JSON.parse(String(row.record)) as Stored
    }
    // Import only this application's credential on first use. Never edit or delete a legacy shared entry.
    const tokenFor = async (record: Stored, signal?: AbortSignal) => {
      const held = localTokens.get(record.id)
      if (held && await currentLocal(record, signal)) return held
      // The local connection has no stored credential; without this generation's pairing it is unavailable.
      const ref = record.credentialRef
      if (!ref) throw hostFailure('connection-unavailable', 503)
      if (record.legacyCredentialRef) {
        let token: string | undefined
        try { token = await legacySecrets().read(record.legacyCredentialRef) } catch { throw hostFailure('credential-unavailable', 503) }
        if (!token) throw hostFailure('credential-unavailable', 503)
        await db.transaction(tx => { tx.execute('INSERT OR IGNORE INTO harness_client_credential_intents VALUES(?)', [ref]) })
        try {
          await credential(store => store.write(ref, token!))
          const { legacyCredentialRef: _, ...owned } = record
          await db.transaction(tx => {
            tx.execute('UPDATE harness_client_connections SET record=? WHERE id=?', [JSON.stringify(owned), record.id])
            tx.execute('DELETE FROM harness_client_credential_intents WHERE id=?', [ref])
          })
        } catch (error) { await cleanup(); throw error }
        return token
      }
      const token = await credential(store => store.read(ref))
      if (!token) throw hostFailure('credential-unavailable', 503)
      return token
    }
    const cleanup = async () => {
      const rows = await db.read(r => r.all('SELECT id FROM harness_client_credential_intents'))
      for (const row of rows) try {
        await credential(store => store.delete(String(row.id)))
        await db.transaction(tx => { tx.execute('DELETE FROM harness_client_credential_intents WHERE id=?', [row.id]) })
      } catch { /* Durable intent is retried on the next edit/start. */ }
    }
    const inspect = async (endpoint: string, token: string, signal?: AbortSignal) => {
      const controller = new AbortController(); controllers.add(controller)
      const abort = () => controller.abort(); signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort()
      const timer = setTimeout(() => controller.abort(), 15000)
      try { return await inspectInstance(endpoint, token, controller.signal, options.fetch) }
      finally { clearTimeout(timer); controllers.delete(controller); signal?.removeEventListener('abort', abort) }
    }
    const save = (input: ConnectionInput, signal?: AbortSignal, ownedInstanceId?: string): Promise<Connection> => track(async () => {
        if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 200 || typeof input.endpoint !== 'string') throw hostFailure('invalid-input')
        const endpoint = connectionEndpoint(input.endpoint)
        const { previous, token } = await queue(async () => {
          const previous = input.id ? await get(input.id) : undefined
          // Only trusted pairing may move a launcher credential to a new loopback port.
          if (previous && previous.endpoint !== endpoint && ownedInstanceId === undefined && !input.token) throw hostFailure('invalid-token')
          return { previous, token: input.token ?? (previous ? await tokenFor(previous, signal) : '') }
        })
        if (previous && previous.revision !== input.expectedRevision) throw hostFailure('conflict', 409)
        if (!/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/.test(token)) throw hostFailure('invalid-token')
        const info = await inspect(endpoint, token, signal)
        if (ownedInstanceId !== undefined && info.instanceId !== ownedInstanceId) throw hostFailure('instance-mismatch', 409)
        if (previous && previous.instanceId !== info.instanceId) throw hostFailure('instance-mismatch', 409)
        return queue(async () => {
        signal?.throwIfAborted()
        if (previous && (await get(previous.id)).revision !== previous.revision) throw hostFailure('conflict', 409)
        const duplicates = await db.read(r => r.all('SELECT record FROM harness_client_connections'))
        if (duplicates.some(row => { const other = JSON.parse(String(row.record)); return other.id !== previous?.id && other.instanceId === info.instanceId })) throw hostFailure('instance-already-connected', 409)
        // The launcher-owned local connection keeps its token in memory: nothing reaches the system Vault.
        // Its revision follows the public record only, so a new token or a retired stored credential keeps it.
        const owned = ownedInstanceId !== undefined, name = input.name.trim()
        const ref = owned ? undefined : input.token !== undefined || !previous ? randomUUID() : previous.credentialRef
        const revision = owned && previous && previous.name === name && previous.endpoint === endpoint ? previous.revision : (previous?.revision ?? 0) + 1
        const record: Stored = { id: previous?.id ?? randomUUID(), name, endpoint, instanceId: info.instanceId, revision, ...(ref ? { credentialRef: ref } : {}) }
        if (ref && ref !== previous?.credentialRef) {
          await db.transaction(tx => { tx.execute('INSERT INTO harness_client_credential_intents VALUES(?)', [ref]) })
          try { await credential(store => store.write(ref, token)) } catch (error) { await cleanup(); throw error }
        }
        try {
          await db.transaction(tx => {
            tx.execute('INSERT INTO harness_client_connections VALUES(?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record', [record.id, JSON.stringify(record)])
            if (owned) tx.execute('INSERT INTO harness_client_local_connection VALUES(1,?,?) ON CONFLICT(slot) DO UPDATE SET connection_id=excluded.connection_id, instance_id=excluded.instance_id', [record.id, record.instanceId])
            if (ref) tx.execute('DELETE FROM harness_client_credential_intents WHERE id=?', [ref])
            // A previously stored credential, including one adopted from an earlier version, is retired.
            if (previous?.credentialRef && previous.credentialRef !== ref) tx.execute('INSERT OR IGNORE INTO harness_client_credential_intents VALUES(?)', [previous.credentialRef])
          })
        } catch (error) { await cleanup(); throw error }
        // An explicitly entered token replaces the launcher's until the next pairing adopts the connection again.
        if (owned) { localTokens.set(record.id, token); ownedConnectionId = record.id }
        else if (input.token !== undefined) localTokens.delete(record.id)
        await cleanup()
        if (local.state === 'ready' && local.connectionId === record.id) local = Object.freeze({ ...local, connectionRevision: record.revision })
        return view(record)
        })
      })
    const retainLocal = (connection: Connection, signal: AbortSignal) => queue(async () => {
      if ((await get(connection.id)).revision !== connection.revision) throw hostFailure('conflict', 409)
      const token = await tokenFor(await get(connection.id), signal)
      signal.throwIfAborted()
      await db.transaction(tx => {
        tx.execute('INSERT INTO harness_client_local_connection VALUES(1,?,?) ON CONFLICT(slot) DO UPDATE SET connection_id=excluded.connection_id, instance_id=excluded.instance_id', [connection.id, connection.instanceId])
      })
      await options.localPairing!.reconcile(token, signal)
    })
    const ensureLocal = async (signal: AbortSignal, start: boolean): Promise<LocalPairingStatus> => {
      const pair = options.localPairing!
      let issued: string | undefined, committed = false, held: string | undefined
      try {
        signal.throwIfAborted()
        if (start) { await pair.start?.(signal); signal.throwIfAborted() }
        const target = await pair.getLocal(signal); signal.throwIfAborted()
        if (!target) {
          local = Object.freeze({ enabled: true, state: 'disabled', instanceId: null, connectionId: null })
          return localStatus()
        }
        const endpoint = connectionEndpoint(target.endpoint)
        if (!/^[0-9a-f-]{36}$/.test(target.instanceId)) throw hostFailure('invalid-instance', 502)
        const owner = await queue(() => db.read(r => r.get('SELECT connection_id,instance_id FROM harness_client_local_connection WHERE slot=1')))
        if (owner && owner.instance_id !== target.instanceId) throw hostFailure('instance-mismatch', 409)
        const records = await service.list()
        const previous = (owner ? records.find(item => item.id === owner.connection_id) : undefined) ?? records.find(item => item.instanceId === target.instanceId)
        if (previous && previous.instanceId !== target.instanceId) throw hostFailure('instance-mismatch', 409)
        local = Object.freeze({ enabled: true, state: 'pending', instanceId: target.instanceId, connectionId: previous?.id ?? null })
        // The launcher that composed this client with its execution host is the trust source. Its managed
        // token is issued per component generation and held in memory; the system Vault is never read or
        // written, so a locked or missing credential store cannot block the local connection.
        let current = previous, saved: Connection | undefined
        if (previous && generation !== target.generation) localTokens.delete(previous.id)
        held = previous && localTokens.get(previous.id)
        if (current && held) {
          try {
            const info = await inspect(endpoint, held, signal)
            if (info.instanceId !== target.instanceId) throw hostFailure('instance-mismatch', 409)
            if (current.endpoint !== endpoint) current = await save({ ...current, endpoint, expectedRevision: current.revision }, signal, target.instanceId)
            await retainLocal(current, signal)
            saved = current
          } catch (error) {
            if (!error || typeof error !== 'object' || !('code' in error) || !['authentication-failed', 'invalid-managed-token'].includes(String(error.code))) throw error
            // A revoked token cannot be retained by the host's managed ledger; its replacement is issued below.
            held = undefined
          }
        }
        if (!saved) {
          // Tokens of earlier generations are unrecoverable by design. Reconciliation only revokes this
          // launcher's own managed tokens, leaving unrelated credentials alone.
          await pair.reconcile(undefined, signal); signal.throwIfAborted()
          issued = await pair.issue(signal); signal.throwIfAborted()
          saved = await save(current ? { ...current, endpoint, token: issued, expectedRevision: current.revision } : { name: '本机', endpoint, token: issued }, signal, target.instanceId)
          committed = true
          generation = target.generation
          await retainLocal(saved, signal)
        }
        local = Object.freeze({ enabled: true, state: 'ready', instanceId: target.instanceId, connectionId: saved.id, connectionRevision: saved.revision })
      } catch (error) {
        // A failed save holds no token. If cancellation interrupts this cleanup,
        // the host's durable managed ownership is reconciled on the next attempt.
        if (issued && !committed) await pair.reconcile(held, signal).catch(() => {})
        const code = signal.aborted ? 'cancelled' : error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && /^[a-z0-9-]{1,64}$/.test(error.code) ? error.code : 'connection-unavailable'
        local = Object.freeze({ ...local, state: 'failed', error: Object.freeze({ code }) })
      }
      return localStatus()
    }
    const pairLocal = (signal: AbortSignal | undefined, start: boolean): Promise<LocalPairingStatus> => {
      if (!options.localPairing) return Promise.reject(hostFailure('local-pairing-unavailable', 403))
      if (!accepting) return Promise.reject(hostFailure('service-unavailable', 503))
      if (pairing) {
        if (start && !pairingStartsService && options.localPairing.start) {
          return requestedStart ??= pairing.then(() => pairLocal(signal, true)).finally(() => { requestedStart = undefined })
        }
        return pairing
      }
      const controller = new AbortController(); controllers.add(controller)
      const abort = () => controller.abort(); signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort()
      local = Object.freeze({ enabled: true, state: 'pending', instanceId: local.instanceId, connectionId: local.connectionId })
      pairingStartsService = start
      const result = track(() => ensureLocal(controller.signal, start)).finally(() => {
        controllers.delete(controller); signal?.removeEventListener('abort', abort); pairing = undefined
      })
      pairing = result
      return result
    }
    const service: ConnectionsPort = {
      list: () => queue(async () => (await db.read(r => r.all('SELECT record FROM harness_client_connections ORDER BY id'))).map(row => view(JSON.parse(String(row.record))))),
      acquire: (id, signal) => queue(async () => { const record = await get(id); return { connection: view(record), token: await tokenFor(record, signal) } }),
      inspectLocal: signal => queue(async () => {
        if (local.state === 'ready' && local.connectionId && generation) await currentLocal(await get(local.connectionId), signal)
        return localStatus()
      }),
      check: (id, signal) => track(async () => {
        const lease = await service.acquire(id, signal)
        if (!accepting) throw hostFailure('service-unavailable', 503)
        const info = await inspect(lease.connection.endpoint, lease.token, signal)
        if (info.instanceId !== lease.connection.instanceId) throw hostFailure('instance-mismatch', 409)
        return info
      }),
      save,
      localStatus,
      retryLocal: signal => pairLocal(signal, true),
      remove: (id, revision) => queue(async () => {
        const record = await get(id); if (record.revision !== revision) throw hostFailure('conflict', 409)
        await db.transaction(tx => { tx.execute('DELETE FROM harness_client_connections WHERE id=?', [id]); if (record.credentialRef) tx.execute('INSERT OR IGNORE INTO harness_client_credential_intents VALUES(?)', [record.credentialRef]) })
        localTokens.delete(id)
        if (ownedConnectionId === id) ownedConnectionId = undefined
        if (local.enabled && local.connectionId === id) local = Object.freeze({ ...local, state: 'failed', error: Object.freeze({ code: 'local-connection-removed' }) })
        await cleanup()
      }),
    }
    await cleanup()
    ctx.effect(() => async () => { accepting = false; lifetime.abort(); for (const controller of controllers) controller.abort(); await Promise.allSettled([...pending]); await tail; localTokens.clear(); await Promise.all([vault?.close(), legacyVault?.close()]) }, 'cancel and join client connection operations')
    ctx.provide(connectionsServiceKey, service)
    // Bootstrap is owned by this component generation and never holds up application readiness.
    if (options.localPairing) void Promise.resolve().then(() => pairLocal(undefined, false)).catch(() => {})
  } }
}
