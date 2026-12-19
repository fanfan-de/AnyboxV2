import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { SystemKeyringStore } from '@anybox/api-key-manager'
import { cliExit, cliFailure, isCliFailure } from '@anybox/application-api/cli'
import type { TargetMetadata } from './config.js'

/** Lazy so help, completion and offline metadata reads need no native dependencies. */
export const cliCredentials = {
  async open(): Promise<SystemKeyringStore> {
    const { createSystemKeyringStore } = await import('@anybox/api-key-manager')
    return createSystemKeyringStore({ namespace: 'anybox.harness.cli' })
  },
}

// Bind a credential to its original destination before any HTTP authentication.
// A deterministic slot also lets an interrupted v1 migration check the original write.
export function credentialId(path: string, target: TargetMetadata): string {
  return createHash('sha256').update(JSON.stringify([resolve(path), target.name, target.endpoint, target.instanceId])).digest('hex')
}

export const unavailable = () => cliFailure('credential-unavailable', 'CLI credential unavailable. Check the system Vault and selected target.', cliExit.unavailable)

export async function withVault<T>(signal: AbortSignal | undefined, work: (vault: SystemKeyringStore) => Promise<T>): Promise<T> {
  try {
    signal?.throwIfAborted()
    const vault = await cliCredentials.open()
    try { return await work(vault) } finally { await vault.close() }
  } catch (error) {
    if (isCliFailure(error)) throw error
    throw unavailable()
  }
}
