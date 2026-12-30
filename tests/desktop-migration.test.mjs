import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '@anybox/storage-sqlite/sqlite'
import { createHostAccessComponent, hostAccessServiceKey } from '@anybox/host/access'
import { createApplicationArchive } from '@anybox/host/package-management/archive'
import { createPackageRegistryComponent } from '@anybox/host/package-management/component'
import { packageRegistryServiceKey, packageRegistryStorageServiceKey } from '@anybox/host/package-management/port'
import { managedApplicationConfigPath } from '@anybox/host/package-management/paths'
import { serviceStorage } from '@anybox/host/package-management/service'
import { migrateDesktopApplications } from '../packages/distribution/dist/desktop/migration.js'
import { desktopPaths } from '../packages/distribution/dist/desktop/paths.js'

const execute = promisify(execFile)
const entry = fileURLToPath(new URL('../packages/distribution/dist/entrypoints/anybox-main.js', import.meta.url))
const supported = process.platform !== 'win32' && (Number(process.versions.node.split('.')[0]) > 22 || Number(process.versions.node.split('.')[1]) >= 15)
const ids = ['agent', 'personal-agent']
async function withDatabase(path, work) {
  const root = new Context()
  try {
    await root.installComponent(createLocalSqliteComponent(path))
    return await work(root, root.get('local-storage'))
  } finally { await root.fiber.dispose() }
}
const withAccess = (path, work) => withDatabase(path, async root => {
  await root.installComponent(createHostAccessComponent())
  return work(root.get(hostAccessServiceKey))
})
async function migrationFixture(t) {
  const userData = await mkdtemp(join(tmpdir(), 'anybox-migration-'))
  t.after(() => rm(userData, { recursive: true, force: true }))
  const paths = desktopPaths(userData), trustPolicyPath = join(userData, 'policy.json')
  const archives = {}, keys = generateKeyPairSync('ed25519')
  await writeFile(trustPolicyPath, JSON.stringify({ schemaVersion: 1, publishers: [{ publisher: 'anybox', keyId: 'fixture',
    publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), appIds: ids }] }))
  for (const appId of ids) {
    const entries = { client: 'payload/main.js', execution: 'payload/main.js', computerWorker: 'payload/worker.js' }
    const runtime = { profile: 'anybox-node-runtime-1', sharedRuntime: 'nya-runtime-1', node: '>=22.15.0' }
    const manifest = { schemaVersion: 1, lifecycleVersion: 1, appId, displayName: appId, version: '1.0.0', publisher: 'anybox',
      applicationApi: '^0.1.0', target: { os: process.platform, arch: process.arch }, entries, services: ['agent'],
      runtimeRequirements: Object.fromEntries(Object.keys(entries).map(role => [role, runtime])) }
    const code = `export function createRegistration({appId}) {
      return { definition: {id:appId, name:appId, icon:appId}, createRuntime() { throw Error('must not open') } }
    }`
    const files = { 'licenses/LICENSE': 'MIT fixture', 'payload/package.json': '{"type":"module"}',
      'payload/main.js': code, 'payload/worker.js': 'throw Error("must not run")' }
    archives[appId] = join(userData, appId + '.anybox-app')
    await writeFile(archives[appId], createApplicationArchive({ keyId: 'fixture', privateKey: keys.privateKey, manifest,
      files: Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) })) }))
  }
  const configPath = managedApplicationConfigPath(paths.applications)
  const migrate = overrides => migrateDesktopApplications({ profile: 'development', userData, trustPolicyPath, archives, signal: new AbortController().signal, ...overrides })
  return { migrate, archives, paths, configPath }
}

test('distribution exposes the unified host and explicit offline desktop migration commands', async () => {
  assert.match((await execute(process.execPath, [entry, 'host', '--help'])).stdout, /anybox-host/)
  assert.match((await execute(process.execPath, [entry, 'migrate-desktop', '--help'])).stdout, /--user-data/)
  await assert.rejects(execute(process.execPath, [entry, 'migrate-desktop', '--profile', 'invalid']), /--profile/)
})

test('migration rejects the wrong package and missing or mismatched profiles without publishing any configuration', { skip: !supported }, async t => {
  const { paths, migrate, archives, configPath } = await migrationFixture(t)
  await assert.rejects(migrate(), { code: 'migration-client-missing' })
  await withDatabase(paths.client, async (_, db) => db.transaction(tx => {
    tx.execute('CREATE TABLE client_local_connection (slot INTEGER PRIMARY KEY, connection_id TEXT, instance_id TEXT)')
    tx.execute('INSERT INTO client_local_connection VALUES (1,?,?)', [randomUUID(), randomUUID()])
  }))
  await assert.rejects(migrate({ signal: AbortSignal.abort() }), { name: 'AbortError' })
  await assert.rejects(migrate({ archives: { ...archives, 'personal-agent': archives.agent } }), { code: 'migration-package-mismatch' })
  await assert.rejects(access(paths.applications), { code: 'ENOENT' })
  await assert.rejects(migrate(), { code: 'migration-instance-mismatch' })
  await withAccess(paths.harness, () => {})
  await assert.rejects(migrate(), { code: 'migration-instance-mismatch' })
  await assert.rejects(access(configPath), { code: 'ENOENT' })
})

test('interrupted migration returns the original job until explicit recovery and retries a settled discard exactly once', { skip: !supported }, async t => {
  const { paths, migrate, archives } = await migrationFixture(t)
  await withDatabase(paths.client, () => {})
  const bytes = await readFile(archives.agent)
  const digest = createHash('sha256').update(bytes).digest('hex')
  const root = new Context()
  let original
  try {
    await root.installComponent(createLocalSqliteComponent(join(paths.applications, 'registry.sqlite'), { serviceKey: packageRegistryStorageServiceKey }))
    await root.installComponent(createPackageRegistryComponent({ directory: paths.applications }))
    original = await root.get(packageRegistryServiceKey).acceptFileInstall({ requestId: 'desktop-agent-' + digest, filename: 'agent.anybox-app', archiveDigest: digest, archiveSize: bytes.length })
  } finally { await root.fiber.dispose() }
  for (let i = 0; i < 2; i++) await assert.rejects(migrate(), { code: 'migration-install-unconfirmed', installId: original.id, phase: 'recovery-required' })
  await execute(process.execPath, [entry, 'host', 'recover', original.id, '--directory', paths.applications, '--action', 'discard'])
  const receipt = await migrate()
  assert.deepEqual(receipt.applications.map(item => item.state), ['pending', 'pending'])
  assert.deepEqual(await migrate(), receipt)
})

test('offline split reuses only the original identity, preserves manual grants and refuses unrelated operator edits', { skip: !supported }, async t => {
  const { paths, migrate, configPath } = await migrationFixture(t)
  await withDatabase(paths.client, () => {})
  const previous = await withAccess(paths.harness, async access => ({
    id: access.instance.instanceId, manual: await access.issue('Phone'), launcher: await access.issueManaged('anybox.desktop.local', 'Old desktop'),
  }))
  const first = await migrate()
  assert.deepEqual(first.applications.map(item => item.state), ['pending', 'pending'])
  assert.deepEqual(await migrate(), first)
  const config = JSON.parse(await readFile(configPath, 'utf8'))
  const storage = serviceStorage(paths.client, 'personal-agent', 'agent', config.applications)
  assert.equal(storage.expectedInstanceId, previous.id)
  assert.equal(config.applications.agent.services.agent.databasePath, paths.harness)
  assert.equal(config.applications.agent.client.namespace, 'anybox.desktop.dev.client')
  assert.equal(config.applications['personal-agent'].execution.harnessDatabasePath, paths.personalAgentExecution)
  assert.ok(!JSON.stringify(config).includes(previous.manual.token))
  await withAccess(paths.harness, access => {
    assert.equal(access.authenticate('Bearer ' + previous.manual.token), previous.manual.record.id)
    assert.throws(() => access.authenticate('Bearer ' + previous.launcher.token), { code: 'authentication-failed' })
  })
  await withAccess(storage.databasePath, async access => {
    assert.equal(access.instance.instanceId, previous.id)
    assert.deepEqual(await access.list(), [])
    assert.throws(() => access.authenticate('Bearer ' + previous.manual.token), { code: 'authentication-failed' })
  })
  await assert.rejects(migrate({ profile: 'packaged' }), { code: 'migration-config-conflict' })
  await writeFile(configPath, 'operator data')
  await assert.rejects(migrate(), { code: 'migration-config-conflict' })
  assert.equal(await readFile(configPath, 'utf8'), 'operator data')
})
