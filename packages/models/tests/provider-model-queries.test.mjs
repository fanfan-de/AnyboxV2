import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@nya/core'
import { normalizeModelsDevCatalog } from '../dist/catalog-domain.js'
import { createModelsComponent } from '../dist/component.js'
import { modelsError } from '../dist/errors.js'
import { createModelsConfigStoreComponent } from '../dist/json-store.js'
import { createModelsStoreComponent } from '../dist/store.js'
import { capabilities, fakeProtocol, fixture, memoryStore, memoryVault } from './helpers.mjs'

const protocolId = 'chat-completions'
const provider = (id, models) => ({ id, name: id, npm: '@ai-sdk/openai-compatible', models })
const model = (id, context = 1000) => ({ id, name: id, limit: { context }, modalities: { input: ['text'], output: ['text'] } })
const catalog = (at = 1, models = { m: model('m') }) => normalizeModelsDevCatalog({
  a: provider('a', models), b: provider('b', { other: model('other') }),
}, 'test', at)
const account = providerId => ({ providerId, protocolId, enabled: true, name: 'Account', auth: 'none',
  baseUrl: 'https://example.invalid/v1', timeoutMs: 1000 })
const custom = providerId => ({ providerId, remoteModelId: 'custom', name: 'Custom', capabilities: capabilities(),
  controls: { temperature: 'unknown' }, modalities: { input: ['text'], output: ['text'] }, limits: {}, connectionHints: { protocolIds: [] } })

async function database(t, createStore) {
  const directory = await mkdtemp(join(tmpdir(), 'models-provider-query-')), root = new Context()
  const path = join(directory, createStore === createModelsConfigStoreComponent ? 'models.json' : 'models.sqlite')
  t.after(async () => { await root.fiber.dispose(); await rm(directory, { recursive: true, force: true }) })
  await root.installComponent(createStore({ path }))
  root.provide('models.vault', memoryVault())
  await root.installComponent(createModelsComponent())
  const registration = root.get('models.protocols').register(fakeProtocol(protocolId))
  return { path, registration, store: root.get('models.store'), sourceData: root.get('models.source-data'),
    settings: root.get('models.settings'), models: root.get('models') }
}

test('SQLite provider queries, retries and pinned limits avoid loading unrelated definitions and whole histories', async t => {
  const f = await database(t, createModelsStoreComponent)
  const { store } = f
  const initial = catalog(1, { m: model('m'), gone: model('gone'), old: { ...model('old'), status: 'deprecated' } })
  await f.sourceData.accept(initial)
  const providerId = initial.providers[0].id
  const fullReads = t.mock.method(store, 'models').mock, historyReads = t.mock.method(store, 'modelHistory').mock
  const versions = t.mock.method(store, 'modelVersion').mock
  await f.settings.createProviderSettings(account(providerId))
  assert.equal(f.settings.modelSettings().length, 2)
  await assert.rejects(f.settings.createModel({ ...custom(providerId), remoteModelId: 'm' }), { code: 'conflict' })
  assert.equal(fullReads.callCount(), 0)

  const next = catalog(2, { m: model('m', 9000), old: { ...model('old'), status: 'deprecated' } })
  await f.sourceData.accept(next)
  const expected = store.models().filter(m => m.providerId === providerId)
  fullReads.resetCalls()
  const commits = t.mock.method(store, 'commit').mock
  await f.sourceData.accept(next)
  await f.settings.retryProviderSettings(providerId)
  assert.equal(commits.callCount(), 0)
  assert.deepEqual(f.settings.models({ providerId, textOnly: true }).map(m => m.remoteModelId), ['m'])
  assert.deepEqual(f.settings.models({ providerId, includeMissing: true, includeDeprecated: true }), expected)
  const inventory = f.settings.providerModels(providerId)
  assert.equal(inventory.find(m => m.remoteModelId === 'gone').available, true)
  assert.equal(inventory.find(m => m.remoteModelId === 'old').unavailableReason, 'deprecated')
  assert.equal(versions.callCount(), 0)
  const saved = f.settings.modelSettings(providerId).find(m => m.remoteModelId === 'm')
  assert.equal(f.models.get(saved.runtimeModelId).limits.context, 1000)
  const execution = await f.models.openNative({ modelId: saved.runtimeModelId, lease: f.registration.acquire() })
  try { assert.equal(execution.snapshot.limits.context, 1000) } finally { await execution.close() }
  assert.deepEqual(versions.calls.map(call => call.arguments[0]), [saved.modelDefinitionVersionId, saved.modelDefinitionVersionId])
  versions.mockImplementation(() => undefined)
  assert.equal(f.models.get(saved.runtimeModelId).limits, undefined)
  assert.equal(fullReads.callCount(), 0)
  assert.equal(historyReads.callCount(), 0)
})

test('a live settings file edit stops automatic synchronization without retrying the same conflict', async t => {
  const { path, store, settings, sourceData } = await database(t, createModelsConfigStoreComponent)
  const initial = catalog(), providerId = initial.providers[0].id
  await sourceData.accept(initial)
  await settings.createProviderSettings(account(providerId))
  const original = await readFile(path, 'utf8'), edited = original + ' '
  await writeFile(path, edited)
  const commit = store.commit.bind(store)
  let attempts = 0
  t.mock.method(store, 'commit', async change => {
    // Keep this regression bounded even if the caller retries indefinitely.
    if (change.modelSettings?.length && ++attempts > 1) throw modelsError('storage-unavailable')
    return commit(change)
  })
  const next = catalog(2, { m: model('m'), extra: model('extra') })
  const result = await sourceData.accept(next)
  assert.equal(result.accepted, true)
  assert.equal(attempts, 1)
  assert.deepEqual(result.providers, [{ providerId, state: 'failed', error: 'conflict',
    targetSourceVersion: next.snapshotVersion, syncedSourceVersion: initial.snapshotVersion }])
  assert.deepEqual(store.syncState(providerId), result.providers[0])
  assert.equal(settings.modelSettings().length, 1)
  assert.equal(await readFile(path, 'utf8'), edited)

  attempts = 0
  await writeFile(path, original)
  assert.equal((await settings.retryProviderSettings(providerId)).sync.state, 'ready')
  assert.equal(settings.modelSettings().length, 2)
})

test('a competing settings creation retries only the remaining models even when the source target is unchanged', async t => {
  const f = await fixture({ protocols: [fakeProtocol(protocolId)] })
  t.after(() => f.close())
  const initial = catalog(1, { m: model('m'), extra: model('extra') }), providerId = initial.providers[0].id
  await f.sourceData.accept(initial)
  const commit = f.store.commit.bind(f.store)
  let competing
  f.store.commit = async change => {
    if (!competing && change.modelSettings?.length) {
      competing = change.modelSettings[0]
      await commit({ modelSettings: [competing] })
    }
    return commit(change)
  }
  const saved = await f.settings.createProviderSettings(account(providerId))
  assert.equal(saved.sync.state, 'ready')
  assert.equal(f.settings.modelSettings().length, 2)
  assert.deepEqual(f.settings.modelSettingsHistory(competing.record.id), [competing.record])
})

test('already pending recovery and repeated refreshes skip identical writes, while a new protocol still fills defaults under CAS', async t => {
  const store = memoryStore(), initial = catalog(), providerId = initial.providers[0].id
  const first = await fixture({ store, protocols: [] })
  try {
    await first.sourceData.accept(initial)
    assert.equal((await first.settings.createProviderSettings(account(providerId))).sync.state, 'pending')
  } finally { await first.close() }

  const commits = [], commit = store.commit.bind(store)
  store.commit = change => { commits.push(change); return commit(change) }
  const f = await fixture({ store, protocols: [] })
  t.after(() => f.close())
  await f.sourceData.accept(initial)
  assert.deepEqual(commits, [])
  const original = f.registry.register(fakeProtocol(protocolId))
  assert.equal((await f.settings.retryProviderSettings(providerId)).sync.state, 'ready')
  assert.equal(commits.length, 1)
  assert.equal(commits[0].syncStates[0].state, 'ready')
  await f.sourceData.accept(catalog(2))
  assert.equal(commits.length, 2)
  assert.deepEqual(Object.keys(commits[1]), ['sources'])
  assert.equal(store.sources()[0].fetchedAt, 2)

  await original.unregister()
  const extra = await f.settings.createModel(custom(providerId))
  commits.length = 0
  f.registry.register(fakeProtocol(protocolId, '2'))
  await f.settings.retryProviderSettings(providerId)
  assert.equal(commits.length, 1)
  assert.equal(commits[0].modelSettings[0].record.id, extra.id)
  assert.equal(commits[0].syncStates?.length ?? 0, 0)
  assert.deepEqual(commits[0].syncGuards, [{ providerId, targetSourceVersion: initial.snapshotVersion }])
})

test('failed synchronization compares against storage, retries an unpersisted failure and clears it on recovery', async t => {
  const protocol = fakeProtocol(protocolId), initial = catalog(), providerId = initial.providers[0].id
  let invalid = false
  protocol.validateProvider = () => { if (invalid) throw modelsError('invalid-config') }
  const f = await fixture({ protocols: [protocol] })
  t.after(() => f.close())
  await f.sourceData.accept(initial)
  await f.settings.createProviderSettings(account(providerId))
  const commit = f.store.commit.bind(f.store)
  let writes = 0
  f.store.commit = async change => {
    if (++writes === 1) throw modelsError('storage-unavailable')
    await commit(change)
  }
  invalid = true
  const retry = () => f.settings.retryProviderSettings(providerId)
  assert.equal((await retry()).sync.state, 'failed')
  assert.equal(f.store.syncState(providerId).state, 'ready')
  assert.equal((await retry()).sync.state, 'failed')
  assert.equal(f.store.syncState(providerId).state, 'failed')
  await retry()
  assert.equal(writes, 2)
  invalid = false
  assert.equal((await retry()).sync.state, 'ready')
  assert.equal(f.store.syncState(providerId).state, 'ready')
  assert.equal(writes, 3)
})
