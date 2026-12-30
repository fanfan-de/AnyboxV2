import { isAbsolute, resolve } from 'node:path'
import type { ApplicationPackageService } from '@anybox/application-api/node'
import { digest } from './domain.js'
import type { PackageIdentity } from './port.js'
import { captureApplicationChannelPayload } from './channel-payload.js'

export function isServiceId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z][a-z0-9-]{0,62}$/.test(id) && id !== 'constructor'
}

/** Keep paths stable across package versions, without treating package names as filesystem paths. */
export function serviceDirectory(clientPath: string, appId: string, serviceId: string): string {
  return resolve(clientPath + '.services', digest(JSON.stringify([appId, serviceId])))
}

export interface ServiceStorage {
  readonly databasePath: string
  readonly expectedInstanceId?: string
}

/** Only the administrator's role configuration may select an existing store. */
export function serviceStorage(clientPath: string, appId: string, serviceId: string, config?: unknown): ServiceStorage {
  const invalid = (): never => { throw Object.assign(new Error('Invalid service storage'), { code: 'invalid-role-config' }) }
  const applications = config as Record<string, { services?: Record<string, unknown> }> | undefined
  const value = applications?.[appId]?.services?.[serviceId]
  const fallback = resolve(serviceDirectory(clientPath, appId, serviceId), 'service.sqlite')
  if (value === undefined) return { databasePath: fallback }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'databasePath' && key !== 'expectedInstanceId')) return invalid()
  const { databasePath = fallback, expectedInstanceId } = value as { databasePath?: unknown; expectedInstanceId?: unknown }
  if (typeof databasePath !== 'string' || !isAbsolute(databasePath) || databasePath.includes('\0') || resolve(databasePath) === resolve(clientPath) ||
      expectedInstanceId !== undefined && (typeof expectedInstanceId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(expectedInstanceId))) return invalid()
  return { databasePath: resolve(databasePath), ...(expectedInstanceId === undefined ? {} : { expectedInstanceId }) }
}

export type ServiceOperation =
  | { readonly type: 'inspect' | 'start' | 'stop' | 'issue' }
  | { readonly type: 'reconcile'; readonly retained?: string }
  | { readonly type: 'request'; readonly payload: unknown }

export type ServiceTransport = (identity: PackageIdentity, serviceId: string, operation: ServiceOperation, signal: AbortSignal) => Promise<unknown>

export function createServiceHandle(dataDirectory: string, call: <T>(operation: ServiceOperation, signal: AbortSignal) => Promise<T>): ApplicationPackageService {
  const service: ApplicationPackageService = {
    dataDirectory,
    getLocal: signal => call({ type: 'inspect' }, signal),
    start: signal => call({ type: 'start' }, signal),
    stop: signal => call({ type: 'stop' }, signal),
    issue: signal => call({ type: 'issue' }, signal),
    reconcile: (retained, signal) => call({ type: 'reconcile', retained }, signal),
    request: (payload, signal) => call({ type: 'request', payload: captureApplicationChannelPayload(payload) }, signal).then(captureApplicationChannelPayload),
  }
  return Object.freeze(service)
}
