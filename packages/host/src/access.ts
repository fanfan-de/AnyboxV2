import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Component } from '@nya/core'
import { localStorageServiceKey } from '@anybox/storage-sqlite/port'
import type { LocalStoragePort, StorageMigration } from '@anybox/storage-sqlite/port'

import { hostAccessServiceKey } from '@anybox/application-api/node'
import type { AccessToken, HostAccessPort, InstanceInfo } from '@anybox/application-api/node'
export { hostAccessServiceKey } from '@anybox/application-api/node'
export type { AccessToken, HostAccessPort, InstanceInfo } from '@anybox/application-api/node'

export function hostFailure(code: string, status = 400): Error & { code: string; status: number } {
  return Object.assign(new Error(code), { code, status })
}
const migrations: readonly StorageMigration[] = [{ version: 1, up(tx) {
  tx.execute('CREATE TABLE host_identity (id INTEGER PRIMARY KEY CHECK(id=1), instance_id TEXT NOT NULL)')
  tx.execute('CREATE TABLE host_access_tokens (id TEXT PRIMARY KEY, name TEXT NOT NULL, digest TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT)')
} }, { version: 2, up(tx) {
  tx.execute('ALTER TABLE host_access_tokens ADD COLUMN managed_owner TEXT')
  tx.execute('CREATE INDEX host_access_tokens_managed_owner ON host_access_tokens(managed_owner)')
} }]
const hash = (value: string) => createHash('sha256').update(value).digest()
const tokenParts = (value: string) => /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(value)
function managedOwner(value: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200 || value.includes('\0')) throw hostFailure('invalid-input')
  return value.trim()
}
export async function existingHostInstanceId(storage: LocalStoragePort): Promise<string> {
  const id = await storage.read(reader => reader.get('SELECT instance_id FROM host_identity WHERE id=1')?.instance_id)
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) throw hostFailure('invalid-instance')
  return id
}

export function createHostAccessComponent(name = 'Anybox', options: { readonly inheritIdentity?: string } = {}): Component.Object<void, { [localStorageServiceKey]: LocalStoragePort }> {
  // Offline migration may split one trusted local instance into separately
  // authenticated services. No token or token digest is copied across stores.
  const inherited = options.inheritIdentity
  if (inherited !== undefined && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(inherited)) throw hostFailure('invalid-instance')
  return { name: 'host-access', inject: [localStorageServiceKey], async apply(ctx, _config, deps) {
    const db = deps[localStorageServiceKey]
    await db.migrate('host-access', migrations)
    let instanceId = await db.transaction(tx => {
      const existing = tx.get('SELECT instance_id FROM host_identity WHERE id=1')
      if (existing) {
        if (inherited !== undefined && existing.instance_id !== inherited) throw hostFailure('instance-mismatch', 409)
        return String(existing.instance_id)
      }
      const id = inherited ?? randomUUID(); tx.execute('INSERT INTO host_identity VALUES(1,?)', [id]); return id
    })
    const tokens = new Map((await db.read(r => r.all('SELECT id,digest FROM host_access_tokens WHERE revoked_at IS NULL'))).map(row => [String(row.id), String(row.digest)]))
    const listeners = new Set<(id: string) => void | Promise<void>>()
    const pending = new Set<Promise<unknown>>()
    let accepting = true
    const track = <T>(work: () => Promise<T>): Promise<T> => {
      if (!accepting) return Promise.reject(hostFailure('service-unavailable', 503))
      const result = work(); pending.add(result)
      void result.finally(() => pending.delete(result)).catch(() => {})
      return result
    }
    const revoked = async (id: string) => {
      // Invoke all observers synchronously before joining, including cancellation-only observers.
      const observers = [...listeners].map(listener => {
        try { return Promise.resolve(listener(id)) } catch (error) { return Promise.reject(error) }
      })
      const exits = await Promise.allSettled(observers)
      if (exits.some(exit => exit.status === 'rejected')) ctx.logger.warn('Host revocation observer cleanup failed')
      // An observer cannot roll back a committed revocation or revive its authentication index.
    }
    const info = (): InstanceInfo => Object.freeze({ instanceId, name, apiVersion: 1, capabilities: Object.freeze(['tokens']) })
    const issue = (name: string, owner: string | null = null) => track(async () => {
      if (typeof name !== 'string' || !name.trim() || name.length > 200) throw hostFailure('invalid-input')
      const secret = randomBytes(32).toString('base64url'), id = randomUUID(), digest = hash(secret).toString('hex')
      const record: AccessToken = { id, name: name.trim(), createdAt: new Date().toISOString(), revokedAt: null }
      await db.transaction(tx => { tx.execute('INSERT INTO host_access_tokens VALUES(?,?,?,?,NULL,?)', [id, record.name, digest, record.createdAt, owner]) })
      tokens.set(id, digest)
      return { token: `${id}.${secret}`, record }
    })
    const service: HostAccessPort = {
      get instance() { return info() },
      authenticate(authorization) {
        if (!accepting) throw hostFailure('service-unavailable', 503)
        const match = /^Bearer ([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(authorization ?? '')
        const digest = match && tokens.get(match[1])
        if (!match || !digest || !timingSafeEqual(hash(match[2]), Buffer.from(digest, 'hex'))) throw hostFailure('authentication-failed', 401)
        return match[1]
      },
      list: () => track(async () => (await db.read(r => r.all('SELECT id,name,created_at,revoked_at FROM host_access_tokens ORDER BY created_at,id'))).map(row => ({ id: String(row.id), name: String(row.name), createdAt: String(row.created_at), revokedAt: row.revoked_at === null ? null : String(row.revoked_at) }))),
      issue: name => issue(name),
      issueManaged(owner, name) {
        try { return issue(name, managedOwner(owner)) } catch (error) { return Promise.reject(error) }
      },
      reconcileManaged(owner, retainedToken) { return track(async () => {
        const managed = managedOwner(owner)
        const retained = retainedToken === undefined ? undefined : tokenParts(retainedToken)
        if (retainedToken !== undefined && !retained) throw hostFailure('invalid-managed-token', 409)
        const revokedIds = await db.transaction(tx => {
          if (retained) {
            const row = tx.get('SELECT digest,revoked_at,managed_owner FROM host_access_tokens WHERE id=?', [retained[1]])
            if (!row || row.revoked_at !== null || row.managed_owner !== managed ||
              !timingSafeEqual(hash(retained[2]!), Buffer.from(String(row.digest), 'hex'))) throw hostFailure('invalid-managed-token', 409)
          }
          // Managed tokens are launcher-internal and may be issued once per launch: rows revoked by an
          // earlier reconciliation carry no user-facing history and are pruned so the ledger stays bounded.
          tx.execute('DELETE FROM host_access_tokens WHERE managed_owner=? AND revoked_at IS NOT NULL', [managed])
          const rows = tx.all('SELECT id FROM host_access_tokens WHERE managed_owner=? AND revoked_at IS NULL', [managed])
          const ids = rows.map(row => String(row.id)).filter(id => id !== retained?.[1])
          const now = new Date().toISOString()
          for (const id of ids) tx.execute('UPDATE host_access_tokens SET revoked_at=? WHERE id=?', [now, id])
          return ids
        })
        for (const id of revokedIds) tokens.delete(id)
        await Promise.all(revokedIds.map(revoked))
      }) },
      revoke(id) { return track(async () => {
        await db.transaction(tx => { tx.execute('UPDATE host_access_tokens SET revoked_at=? WHERE id=? AND revoked_at IS NULL', [new Date().toISOString(), id]) })
        tokens.delete(id); await revoked(id)
      }) },
      resetIdentity() { return track(async () => {
        const next = randomUUID()
        await db.transaction(tx => { tx.execute('UPDATE host_identity SET instance_id=? WHERE id=1', [next]); tx.execute('UPDATE host_access_tokens SET revoked_at=? WHERE revoked_at IS NULL', [new Date().toISOString()]) })
        instanceId = next; const old = [...tokens.keys()]; tokens.clear()
        await Promise.all(old.map(revoked)); return info()
      }) },
      onRevoked(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    }
    ctx.effect(() => async () => { accepting = false; await Promise.allSettled([...pending]); tokens.clear(); listeners.clear() }, 'join host access changes')
    ctx.provide(hostAccessServiceKey, service)
  } }
}
