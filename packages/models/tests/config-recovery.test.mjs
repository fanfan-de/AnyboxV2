import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, link, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { Context } from '@nya/core'
import { createModelsConfigStoreComponent, createModelsStoreComponent, modelsConfigStoragePaths } from '../dist/index.js'

const version = { id: 'p', revision: 1, versionId: 'p-1', createdAt: '2026-01-01', updatedAt: '2026-01-02' }
const definition = { ...version, name: 'Provider', source: { kind: 'user' }, state: 'present', connectionHints: { protocolIds: [] } }
const settings = { ...version, versionId: 'ps-1', restoreScopeId: 'legacy', name: 'Account', enabled: true, protocolId: 'responses',
  baseUrl: 'https://example.invalid', auth: 'api-key', timeoutMs: 1000, credentialRef: 'vault-slot', historyScopeEpoch: 'original' }
const snapshot = () => ({
  schemaVersion: 3, providers: [definition], models: [], providerSettings: [settings], modelSettings: [],
  history: { providers: [definition], models: [], providerSettings: [settings], modelSettings: [], retiredConnections: [] },
  sources: [], syncStates: [], credentialIntents: [], tombstones: { providerSettings: [], modelSettings: [] },
})

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'models-recovery-')), path = join(dir, 'models.json')
  t.after(() => rm(dir, { recursive: true, force: true }))
  async function use(read = () => {}, options = {}) {
    const root = new Context()
    try {
      await root.installComponent(createModelsConfigStoreComponent({ path, ...options }))
      return await read(root.get('models.store'))
    } finally { await root.fiber.dispose() }
  }
  return { dir, path, use, database: path + '.sqlite', backup: path + '.v3.bak' }
}

// Exit at actual filesystem publication boundaries, without running any Nya
// cleanup. The next process must recover solely from durable state.
async function interrupt(path, target, operation = 'start') {
  const url = new URL('../dist/index.js', import.meta.url).href
  const script = `
    import fs from 'node:fs/promises'
    import { syncBuiltinESMExports } from 'node:module'
    import { Context } from '@nya/core'
    import { createModelsConfigStoreComponent } from ${JSON.stringify(url)}
    const [path, target, operation] = process.argv.slice(1)
    const rename = fs.rename
    fs.rename = async (from, to) => {
      if (to === target && operation === 'before') process.exit(72)
      if (to === target && operation === 'commit') throw new Error('simulated export failure')
      await rename(from, to)
      if (to === target) process.exit(72)
    }
    syncBuiltinESMExports()
    const root = new Context()
    await root.installComponent(createModelsConfigStoreComponent({ path }))
    if (operation === 'commit') {
      const store = root.get('models.store')
      const record = { ...store.providerSettings('p'), revision: 2, versionId: 'ps-2', credentialRef: 'new-slot', historyScopeEpoch: 'new' }
      await store.commit({ providerSettings: { record, expectedRevision: 1 } })
      if (store.providerSettings('p').credentialRef === 'new-slot') process.exit(72)
    }
    process.exit(73)`
  await assert.rejects(promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, path, target, operation]), { code: 72 })
}

for (const suffix of ['.sqlite', '.v3.bak']) {
  test(`only the exited owner's unfinished ${suffix} temporary file is reclaimed`, async t => {
    const { dir, path, use, backup } = await fixture(t)
    const bytes = JSON.stringify(snapshot())
    const unrelated = path + suffix + '.config-00000000-0000-0000-0000-000000000000.tmp'
    await writeFile(path, bytes)
    await writeFile(unrelated, 'not owned')
    await interrupt(path, path + suffix, 'before')
    const { token } = JSON.parse(await readFile(path + '.lock', 'utf8'))
    const temporary = path + suffix + '.' + token + '.tmp'
    await access(temporary)
    await use()
    await assert.rejects(access(temporary), { code: 'ENOENT' })
    assert.equal(await readFile(unrelated, 'utf8'), 'not owned')
    assert.equal(await readFile(backup, 'utf8'), bytes)
    assert.equal((await readdir(dir)).filter(name => name.endsWith('.tmp')).length, 1)
  })
}

for (const suffix of ['.sqlite', '.v3.bak', '']) {
  test(`restart completes migration exactly once after publishing ${suffix || 'the edit file'}`, async t => {
    const { path, use, backup } = await fixture(t)
    const old = snapshot()
    old.providerSettings = [{ ...settings, name: 'Edited before migration' }]
    const bytes = JSON.stringify(old, null, 2)
    await writeFile(path, bytes)
    await interrupt(path, path + suffix)
    const verify = store => {
      assert.equal(store.providerSettings('p').name, 'Edited before migration')
      assert.deepEqual(store.providerSettingsHistory('p').map(item => item.revision), [1, 2])
      return store.providerSettings('p').versionId
    }
    const id = await use(verify)
    assert.equal(await use(verify), id)
    assert.equal(await readFile(backup, 'utf8'), bytes)
    assert.equal(JSON.parse(await readFile(path, 'utf8')).schemaVersion, 4)
  })
}

test('a failed export cannot reject a committed Vault reference or consume a conflicting external edit', async t => {
  const { path, use } = await fixture(t)
  await writeFile(path, JSON.stringify(snapshot()))
  await use()
  const old = await readFile(path, 'utf8')
  await interrupt(path, path, 'commit')
  assert.equal(await readFile(path, 'utf8'), old)
  const external = old.replace('Account', 'External edit')
  await writeFile(path, external)
  await assert.rejects(use())
  assert.equal(await readFile(path, 'utf8'), external)
  await writeFile(path, old)
  await use(store => {
    assert.equal(store.providerSettings('p').credentialRef, 'new-slot')
    assert.equal(store.providerSettings('p').historyScopeEpoch, 'new')
    assert.equal(store.providerSettingsHistory('p').length, 2)
  })
  const saved = await readFile(path, 'utf8')
  assert.equal(JSON.parse(saved).providerSettings[0].revision, 2)
  assert.ok(!saved.includes('new-slot'))
  await writeFile(path, old)
  await assert.rejects(use())
  await rm(path)
  await use(store => assert.equal(store.providerSettings('p').revision, 2))
  assert.equal(await readFile(path, 'utf8'), saved)
})

test('reopening after publishing a stopped-process change never applies the same edit twice', async t => {
  const { path, use } = await fixture(t)
  await writeFile(path, JSON.stringify(snapshot()))
  await use()
  await writeFile(path, (await readFile(path, 'utf8')).replace('Account', 'Edited'))
  await interrupt(path, path)
  await use(store => {
    assert.equal(store.providerSettings('p').name, 'Edited')
    assert.equal(store.providerSettingsHistory('p').length, 2)
  })
})

test('unrelated targets, missing databases and damaged backups during import never trigger fallback', async t => {
  const { path, use, database, backup } = await fixture(t)
  const data = JSON.stringify(snapshot())
  await writeFile(path, data)
  for (const existing of [database, backup, database + '-journal']) {
    await writeFile(existing, 'unrelated')
    await assert.rejects(use())
    assert.equal(await readFile(existing, 'utf8'), 'unrelated')
    assert.equal(await readFile(path, 'utf8'), data)
    await rm(existing)
  }
  await interrupt(path, backup)
  await writeFile(backup, 'damaged')
  await assert.rejects(use())
  assert.equal(await readFile(path, 'utf8'), data)
  await writeFile(backup, data)
  await use()
  const edit = await readFile(path, 'utf8')
  await rm(database)
  await assert.rejects(use())
  await rm(backup)
  await assert.rejects(use())
  assert.equal(await readFile(path, 'utf8'), edit)
  await assert.rejects(access(database), { code: 'ENOENT' })
})

test('invalid nonlatest and duplicate streamed revisions roll back the private database before publication', async t => {
  const { path, use, dir } = await fixture(t)
  const latest = { ...definition, revision: 2, versionId: 'p-2' }
  for (const bad of [{ createdAt: 'other' }, { revision: 2 }, { versionId: 'p-2' }, { extra: true },
    { source: { kind: 'external', sourceId: 's', providerId: 'p', sourceVersion: null } }]) {
    const old = snapshot()
    old.providers = [latest]
    old.history.providers = [latest, { ...definition, ...bad }]
    const bytes = JSON.stringify(old)
    await writeFile(path, bytes)
    await assert.rejects(use())
    assert.equal(await readFile(path, 'utf8'), bytes)
    assert.deepEqual(await readdir(dir), ['models.json'])
  }
})

test('all derived paths are reserved and the standalone provider cannot write the managed database', async t => {
  const { dir, path, use, database } = await fixture(t)
  for (const reserved of modelsConfigStoragePaths(path)) await assert.rejects(use(undefined, { reservedPaths: [reserved] }))
  await use()
  const alias = join(dir, 'alias')
  await link(database, alias)
  await assert.rejects(use())
  await rm(alias)
  const root = new Context()
  try { await assert.rejects(async () => await root.installComponent(createModelsStoreComponent({ path: database }))) }
  finally { await root.fiber.dispose() }
  await use()
})
