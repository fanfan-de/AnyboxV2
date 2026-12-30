import { randomUUID } from 'node:crypto'
import { link, lstat, open, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '@anybox/storage-sqlite/sqlite'
import { localStorageServiceKey, type LocalStoragePort } from '@anybox/storage-sqlite/port'
import { createHostAccessComponent, existingHostInstanceId, hostAccessServiceKey, type HostAccessPort } from '@anybox/host/access'
import { defaultApplicationArchiveLimits, verifyApplicationPackage } from '@anybox/host/package-management/archive'
import { readApplicationPackageFile } from '@anybox/host/package-management/archive-file'
import { createPackageRegistryComponent } from '@anybox/host/package-management/component'
import { identityKey } from '@anybox/host/package-management/domain'
import { syncPackageDirectory } from '@anybox/host/package-management/filesystem-platform'
import { createPackageInstallerComponent, packageInstallerServiceKey, type PackageInstallerPort } from '@anybox/host/package-management/installer'
import { managedApplicationConfigPath, packageRegistryDatabasePath } from '@anybox/host/package-management/paths'
import { currentApplicationRuntimeProfile, readApplicationTrustPolicy } from '@anybox/host/package-management/policy'
import { packageRegistryServiceKey, packageRegistryStorageServiceKey, type PackageFileInstall, type PackageRegistryPort } from '@anybox/host/package-management/port'
import { prepareApplicationArchive } from '@anybox/host/package-management/preparation'
import { serviceStorage } from '@anybox/host/package-management/service'
import { readLocalInstanceBinding as readHarnessBinding } from '@anybox/app-harness/client/connections'
import { readLocalInstanceBinding as readPersonalAgentBinding } from '@anybox/app-personal-agent/client/connections'
import { parseHarnessServerConfig } from '@anybox/app-harness/server-config'
import { parsePersonalAgentServerConfig } from '@anybox/app-personal-agent/server-config'
import { assertSeparateStoragePaths } from '../composition/storage-paths.js'
import { desktopPaths } from './paths.js'

export interface DesktopMigrationOptions {
  readonly userData: string
  readonly profile: 'development' | 'packaged'
  readonly trustPolicyPath: string
  readonly archives: Readonly<Record<'agent' | 'personal-agent', string>>
  readonly signal: AbortSignal
}

function fail(code: string): never { throw Object.assign(new Error(code), { code }) }
function migrationRequestId(appId: string, digest: string, jobs: readonly PackageFileInstall[]) {
  const prefix = 'desktop-' + appId + '-' + digest
  const prior = new Map(jobs.map(job => [job.requestId, job.phase]))
  // Only a new, explicit invocation may retry a *settled* cancellation/failure.
  // An interrupted transfer must first be resolved by its exact installation ID.
  let id = prefix
  for (let n = 1; prior.get(id) === 'failed' || prior.get(id) === 'cancelled'; n++) id = prefix + '-' + n
  return id
}
function unconfirmed(job: PackageFileInstall): never {
  const code = 'migration-install-unconfirmed'
  throw Object.assign(new Error(`${code} (${job.id}, ${job.phase})`), { code, installId: job.id, phase: job.phase })
}
const present = (path: string) => lstat(path).then(info => {
  if (!info.isFile() || info.nlink !== 1) fail('migration-invalid-file')
  return true
}, error => { if (error?.code === 'ENOENT') return false; throw error })

/** Reuse the original files, Vault namespaces and worker directories without copying application data. */
export function desktopMigrationConfig(paths: ReturnType<typeof desktopPaths>, profile: DesktopMigrationOptions['profile'], previous?: string) {
  if (profile !== 'development' && profile !== 'packaged') fail('migration-invalid-profile')
  const namespace = profile === 'development' ? 'anybox.desktop.dev' : 'anybox.desktop'
  const harness = parseHarnessServerConfig({ ANYBOX_HARNESS_PORT: '0', ANYBOX_HARNESS_DATABASE: paths.harness, ANYBOX_MODELS_DATABASE: paths.legacyModels,
    ANYBOX_MODELS_CONFIG: paths.models, ANYBOX_MODELS_CATALOG_DATABASE: paths.catalog, ANYBOX_IMAGE_ASSETS_DIRECTORY: paths.images, ANYBOX_MODELS_NAMESPACE: namespace + '.models' })
  const personal = parsePersonalAgentServerConfig({ ANYBOX_PERSONAL_AGENT_EXECUTION_DATABASE: paths.personalAgentExecution,
    ANYBOX_PERSONAL_AGENT_MODELS_CONFIG: paths.personalAgentModels, ANYBOX_PERSONAL_AGENT_MODELS_NAMESPACE: namespace + '.personal-agent.models' }, paths.client)
  assertSeparateStoragePaths(harness, personal, paths.client)
  const client = (database: string) => ({ namespace: namespace + '.client', computer: { directory: database + '.computer-worker' } })
  const inherited = previous ? { expectedInstanceId: previous } : {}
  return { schemaVersion: 1, applications: {
    agent: { client: client(paths.harness), execution: harness, services: { agent: { databasePath: paths.harness, ...inherited } } },
    'personal-agent': { client: client(paths.personalAgentExecution), execution: personal, services: { agent: inherited } },
  } }
}

async function publish(path: string, contents: string) {
  const temporary = path + '.' + randomUUID()
  const handle = await open(temporary, 'wx', 0o600)
  try {
    try { await handle.writeFile(contents); await handle.sync() } finally { await handle.close() }
    // Never replace an existing operator configuration, even in a concurrent edit.
    await link(temporary, path)
  } finally { await unlink(temporary) }
  const parent = await open(dirname(path), 'r')
  try { await syncPackageDirectory(parent) } finally { await parent.close() }
}

/** Offline, explicit migration of the original desktop distribution. The normal
 * activation protocol still owns the switch, its guards, and the actual restart. */
export async function migrateDesktopApplications(options: DesktopMigrationOptions) {
  const { signal, profile } = options
  signal.throwIfAborted()
  if (!options.userData?.trim() || !['development', 'packaged'].includes(profile)) fail('migration-invalid-profile')
  const paths = desktopPaths(resolve(options.userData))
  const configPath = managedApplicationConfigPath(paths.applications)
  if (!await present(paths.client)) fail('migration-client-missing')
  const policy = await readApplicationTrustPolicy(options.trustPolicyPath, signal)
  const runtime = currentApplicationRuntimeProfile()
  const verification = { target: { os: process.platform, arch: process.arch }, applicationApiVersion: '0.1.0',
    trustedPublishers: policy.trustedPublishers, runtimeProfiles: { client: runtime, execution: runtime, computerWorker: runtime } }
  const packages = []
  // Check both complete signed archives before opening any existing database.
  for (const appId of ['agent', 'personal-agent'] as const) {
    const bytes = await readApplicationPackageFile(options.archives[appId], defaultApplicationArchiveLimits.archiveBytes, signal)
    const archive = verifyApplicationPackage(bytes, { ...verification, signal })
    if (!archive.signature || archive.manifest.publisher !== 'anybox' || archive.identity.appId !== appId ||
        !archive.manifest.services?.includes('agent')) fail('migration-package-mismatch')
    const { roles } = await prepareApplicationArchive(archive, { signal, trustedAliases: policy.trustedAliases })
    if (!roles.client?.registration?.hasRuntime || !roles.execution?.registration?.hasRuntime ||
        (roles.worker ?? roles.computerWorker)?.status !== 'compatible') fail('migration-runtime-incompatible')
    packages.push({ identity: archive.identity, digest: archive.archiveDigest, bytes })
  }
  signal.throwIfAborted()
  const root = new Context()
  try {
    // The original desktop must have really released its profile. Hold the
    // storage owners until both installation receipts have been checked.
    await root.installComponent(createLocalSqliteComponent(paths.client, { serviceKey: 'migration.client' }))
    const registryPath = packageRegistryDatabasePath(paths.applications, paths.client)
    await root.installComponent(createLocalSqliteComponent(registryPath, { serviceKey: packageRegistryStorageServiceKey }))
    await root.installComponent(createPackageRegistryComponent({ directory: paths.applications }))
    const registry = root.get<PackageRegistryPort>(packageRegistryServiceKey)!
    if ((await registry.listActivations()).some(item => !['cancelled', 'completed'].includes(item.phase))) fail('migration-activation-unresolved')
    const view = await registry.inspect()
    for (const item of packages) {
      const facts = view.applications.find(app => app.appId === item.identity.appId)
      if ([facts?.selected, facts?.pending].some(other => other && identityKey(other) !== identityKey(item.identity))) fail('migration-selection-conflict')
    }
    let previous: string | undefined
    if (await present(paths.harness)) {
      await root.installComponent(createLocalSqliteComponent(paths.harness))
      previous = await existingHostInstanceId(root.get<LocalStoragePort>(localStorageServiceKey)!)
    }
    if (await present(paths.personalAgentExecution)) await root.installComponent(createLocalSqliteComponent(paths.personalAgentExecution, { serviceKey: 'migration.personal' }))
    const configured = await present(configPath)
    const original = configured ? Buffer.from(await readApplicationPackageFile(configPath, 1024 * 1024, signal)).toString('utf8') : undefined
    const serialize = (config: ReturnType<typeof desktopMigrationConfig>) => JSON.stringify(config, null, 2) + '\n'
    // A profile without a local server when first migrated subsequently gets two
    // independent identities. A repeated command must not combine them.
    const separate = original === serialize(desktopMigrationConfig(paths, profile))
    const config = desktopMigrationConfig(paths, profile, separate ? undefined : previous)
    const contents = serialize(config)
    if (configured && original !== contents) fail('migration-config-conflict')
    const client = root.get<LocalStoragePort>('migration.client')!
    const harnessBinding = await readHarnessBinding(client, signal)
    const personalBinding = await readPersonalAgentBinding(client, signal)
    if (harnessBinding && harnessBinding !== previous || !separate && personalBinding && personalBinding !== previous) fail('migration-instance-mismatch')
    if (previous && !separate) {
      const storage = serviceStorage(paths.client, 'personal-agent', 'agent', config.applications)
      await root.installComponent(createLocalSqliteComponent(storage.databasePath, { serviceKey: 'migration.identity' }))
      await root.installComponent(createHostAccessComponent('Personal Agent', { inheritIdentity: previous }), undefined, {
        bindings: { [localStorageServiceKey]: 'migration.identity', [hostAccessServiceKey]: 'migration.access' },
      })
    }
    if (separate && personalBinding) {
      const storage = serviceStorage(paths.client, 'personal-agent', 'agent', config.applications)
      if (!await present(storage.databasePath)) fail('migration-instance-mismatch')
      await root.installComponent(createLocalSqliteComponent(storage.databasePath, { serviceKey: 'migration.identity' }))
      if (await existingHostInstanceId(root.get<LocalStoragePort>('migration.identity')!) !== personalBinding) fail('migration-instance-mismatch')
    }
    signal.throwIfAborted()
    if (!configured) await publish(configPath, contents)
    await root.installComponent(createPackageInstallerComponent({ directory: paths.applications, verification, preparation: { trustedAliases: policy.trustedAliases } }))
    const installer = root.get<PackageInstallerPort>(packageInstallerServiceKey)!
    const installed = []
    for (const item of packages) {
      signal.throwIfAborted()
      const requestId = migrationRequestId(item.identity.appId, item.digest, await installer.list())
      const accepted = await installer.accept({ requestId,
        filename: item.identity.appId + '.anybox-app', archiveSize: item.bytes.byteLength, archiveDigest: item.digest })
      const job = accepted.phase === 'accepted' ? await installer.receive(accepted.id, Readable.from([item.bytes]), { signal }) : accepted
      if (job.phase !== 'installed' || !job.identity || identityKey(job.identity) !== identityKey(item.identity)) unconfirmed(job)
      const facts = (await registry.inspect()).applications.find(app => app.appId === item.identity.appId)
      const selected = facts?.selected && identityKey(facts.selected) === identityKey(item.identity)
      if (!selected && (!facts?.pending || identityKey(facts.pending) !== identityKey(item.identity))) unconfirmed(job)
      installed.push({ appId: item.identity.appId, version: item.identity.version, state: selected ? 'selected' : 'pending' })
    }
    if (previous && !separate) {
      // Only the retired launcher's ephemeral grants become invalid. Never copy
      // credentials between services or revoke a manually authorized device.
      await root.installComponent(createHostAccessComponent())
      const access = root.get<HostAccessPort>(hostAccessServiceKey)!
      for (const owner of ['anybox.desktop.local', 'anybox.desktop.local.personal-agent']) await access.reconcileManaged(owner, undefined)
    }
    return { configPath, applications: installed }
  } finally { await root.fiber.dispose() }
}
