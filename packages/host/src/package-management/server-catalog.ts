import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@nya/core'
import { createLocalSqliteComponent } from '@anybox/storage-sqlite/sqlite'
import { planInstalledRoles } from './catalog-plan.js'
import { createPackageRegistryComponent } from './component.js'
import { identityKey } from './domain.js'
import { tryAcquirePackageUsageExitLock } from './usage-locks.js'
import { launchIndependentInstalledRole } from './independent-role.js'
import { loadInstalledApplicationCatalog, type InstalledApplicationLoaderOptions } from './loader.js'
import { currentApplicationRuntimeProfile, readApplicationTrustPolicy } from './policy.js'
import { packageRegistryServiceKey, packageRegistryStorageServiceKey } from './port.js'
import type { PackageIdentity, PackageOperation, PackageRegistryPort } from './port.js'

export function serverFailure(code: string): never {
  throw Object.assign(new Error(code), { code })
}

/** The execution process owns the same registry as the offline installer. No client, RPC or second Context. */
export async function openServerRegistry(root: Context, directory: string) {
  await root.installComponent(createLocalSqliteComponent(join(directory, 'registry.sqlite'), { serviceKey: packageRegistryStorageServiceKey }))
  await root.installComponent(createPackageRegistryComponent({ directory }))
  const registry = root.get<PackageRegistryPort>(packageRegistryServiceKey)!
  for (const use of await registry.listUsages()) {
    if (use.state === 'exited') continue
    const proof = tryAcquirePackageUsageExitLock(directory, use.id)
    if (!proof) continue
    await proof.release()
    await registry.confirmExit({ usageId: use.id })
  }
  return registry
}

interface ServerCatalogOptions {
  readonly registry: PackageRegistryPort
  readonly directory: string
  readonly appId: string
  readonly trustPolicyPath?: string
  readonly signal: AbortSignal
}
type Mode = { configure: NonNullable<InstalledApplicationLoaderOptions['configureServer']> } |
  { selected: PackageIdentity; execution: unknown }

/** One offline root per service. Initial selection is explicit. Never promote a pending update on restart. */
export async function loadServerCatalog(options: ServerCatalogOptions, mode: Mode) {
  const { registry, directory, appId, trustPolicyPath, signal } = options
  const policy = trustPolicyPath ? await readApplicationTrustPolicy(trustPolicyPath, signal) : undefined
  const profile = currentApplicationRuntimeProfile()
  const verification = { trustedPublishers: policy?.trustedPublishers ?? [], target: { os: process.platform, arch: process.arch },
    applicationApiVersion: '0.1.0', runtimeProfiles: { execution: profile, computerWorker: profile } }
  const view = await registry.inspect()
  const facts = view.applications.find(item => item.appId === appId)
  if (!facts) serverFailure('server-app-not-installed')
  if ((await registry.listActivations()).some(item => !['cancelled', 'completed'].includes(item.phase))) serverFailure('server-activation-in-progress')
  const fresh = !facts.selected && 'configure' in mode
  const selected = fresh ? facts.pending : facts.selected
  if (!selected || ('selected' in mode && identityKey(selected) !== identityKey(mode.selected))) serverFailure('server-version-mismatch')
  const installed = facts.installed.find(item => item.state === 'installed' && identityKey(item.identity) === identityKey(selected))
  if (!installed) serverFailure('server-app-not-installed')
  const [plan] = await planInstalledRoles({ ...view, applications: [facts] }, { directory, verification, roles: ['execution'] },
    fresh ? { requestId: randomUUID(), expectedRegistryRevision: view.revision, appIds: [appId] } : undefined)
  if (!plan || plan.entries.length !== 1) serverFailure('server-execution-entry-missing')
  signal.throwIfAborted()
  let operation = await registry.getOperation(installed.operationId)
  if (!operation || operation.kind !== 'install') serverFailure('server-operation-missing')
  if (fresh) {
    if ((await registry.listUsages()).some(use => use.state !== 'exited')) serverFailure('version-in-use')
    operation = await resumeOperation(registry, operation, 'awaiting-activation')
    operation = await registry.select({ operationId: operation.id, expectedRevision: operation.revision, expectedAppRevision: facts.revision })
  }
  if (operation.phase === 'recovery-required' && operation.recovery?.reason !== 'owner-restarted') serverFailure('server-recovery-required')
  if (operation.phase !== 'completed' && (operation.recovery?.from ?? operation.phase) !== 'activating') serverFailure('server-version-not-ready')
  signal.throwIfAborted()
  const credential = await registry.prepareUse({ ...plan, expectedRegistryRevision: (await registry.inspect()).revision,
    holderId: 'configure' in mode ? 'server-setup' : 'server-execution', generation: randomUUID() })
  const launches = new Set<Promise<void>>()
  const launch: NonNullable<InstalledApplicationLoaderOptions['startRole']> = async (pkg, request, requestSignal) => {
    const launching = AbortSignal.any([signal, requestSignal])
    if (launching.aborted || identityKey(pkg) !== identityKey(selected)) serverFailure('role-launch-unavailable')
    const source = await registry.validateUse(credential)
    if (source.role !== 'execution' || !source.entries.some(entry => identityKey(entry.package) === identityKey(pkg))) serverFailure('role-launch-unavailable')
    const current = await registry.inspect()
    const [worker] = await planInstalledRoles({ ...current, applications: current.applications.filter(app => app.appId === appId) },
      { directory, verification, roles: ['computer-worker'] })
    if (!worker || worker.entries.length !== 1 || identityKey(worker.entries[0].package) !== identityKey(pkg)) serverFailure('role-entry-missing')
    launching.throwIfAborted()
    const reservation = await registry.prepareUse({ ...worker, expectedRegistryRevision: current.revision, holderId: 'independent-role', generation: randomUUID() })
    const confirm = () => registry.confirmExit({ usageId: reservation.usageId })
    if (launching.aborted) { await confirm(); launching.throwIfAborted() }
    try {
      const child = await launchIndependentInstalledRole({ directory, credential: reservation, trustPolicyPath, args: request.args, verification, registry, signal: launching })
      // A detached worker may outlive us. The next owner also reconciles its physical lock.
      void child.exited.then(confirm).catch(() => {})
    } catch (error) {
      if (error && typeof error === 'object' && 'exitConfirmed' in error && error.exitConfirmed === true) await confirm()
      throw error
    }
  }
  const loaded = await loadInstalledApplicationCatalog({ directory, registry, credential, verification, trustedAliases: policy?.trustedAliases,
    ...('configure' in mode ? { configureServer: mode.configure } : { roleConfig: { [appId]: mode.execution },
      startRole: async (pkg: PackageIdentity, request: Parameters<typeof launch>[1], requestSignal: AbortSignal) => {
        const task = launch(pkg, request, requestSignal)
        launches.add(task)
        try { await task } finally { launches.delete(task) }
      } }) })
  return {
    selected, applications: loaded.applications,
    async ready() {
      await loaded.ready()
      if (operation.phase === 'completed') return
      // The prior offline setup selected this exact identity but never claimed the service was ready.
      const active = await resumeOperation(registry, operation, 'activating')
      await registry.advance({ operationId: active.id, expectedRevision: active.revision, phase: 'completed', receipt: { role: 'execution', ready: true } })
    },
    async close() { await loaded.close(); await Promise.allSettled([...launches]) },
  }
}

async function resumeOperation(registry: PackageRegistryPort, operation: PackageOperation, phase: 'awaiting-activation' | 'activating') {
  if (operation.phase === phase) return operation
  if (operation.phase !== 'recovery-required' || operation.recovery?.reason !== 'owner-restarted' || operation.recovery.from !== phase) serverFailure('server-recovery-required')
  return registry.reconcile({ operationId: operation.id, expectedRevision: operation.revision, phase, receipt: operation.receipt })
}
