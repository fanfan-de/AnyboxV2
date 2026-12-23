import { params, exchange } from './helpers.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@nya/core';
import { normalizeModelsDevCatalog, validateCatalogSnapshot } from '../dist/catalog-domain.js';
import { createModelsStoreComponent } from '../dist/store.js';
import { createModelsJsonStoreComponent } from '../dist/json-store.js';
import { createModelsComponent } from '../dist/component.js';
import { createModelsCatalogComponent } from '../dist/catalog.js';
import { createMemoryModelsCatalogCache } from '../dist/catalog-cache.js';
import { modelsError } from '../dist/errors.js';
import { capabilities, deferred, fakeProtocol, fixture, memoryStore, memoryVault, tick } from './helpers.mjs';

const sourceInput = (models = { first: { id: 'first', name: 'First' } }) => ({ upstream: {
  id: 'upstream', name: 'Shared provider name', npm: '@ai-sdk/openai-compatible', api: 'https://provider.invalid/v1',
  models: Object.fromEntries(Object.entries(models).map(([id, model]) => [id, { tool_call: true, streaming: true, temperature: true, modalities: { input: ['text'], output: ['text'] }, ...model }])),
} });
const imported = (models, fetchedAt = 1) => normalizeModelsDevCatalog(sourceInput(models), 'models.dev', fetchedAt);
const connectionInput = (provider, name, extra = {}) => ({ providerId: provider.id, name, enabled: true, protocolId: 'chat-completions', baseUrl: 'https://account.invalid/v1', auth: 'api-key', timeoutMs: 10_000, ...extra });
async function sourceFixture(options = {}) {
  const f = await fixture({ protocols: [fakeProtocol('chat-completions')], ...options });
  await f.sourceData.accept(imported());
  return f;
}

test('JSON and user definitions share module types while keeping namespaced source identities', async t => {
  const f = await sourceFixture(); t.after(() => f.close());
  const external = f.settings.providers()[0];
  const custom = await f.settings.createProvider({ name: external.name, connectionHints: { protocolIds: ['chat-completions'] } });
  assert.notEqual(external.id, custom.id); assert.equal(external.source.kind, 'external'); assert.deepEqual(custom.source, { kind: 'user' });
  assert.equal(external.source.providerId, 'upstream');
  const other = normalizeModelsDevCatalog(sourceInput(), 'other-source', 1);
  await f.sourceData.accept(other);
  assert.equal(f.settings.providers().length, 3); assert.equal(f.settings.models().length, 2);
  assert.equal(new Set(f.settings.models().map(model => model.id)).size, 2);
  for (const definition of [external, custom, ...f.settings.models()]) {
    assert.equal(definition.state, 'present'); assert.ok(definition.versionId); assert.equal(definition.revision, 1);
  }
  await assert.rejects(f.settings.updateProvider(external.id, { name: 'User overwrite' }, external.revision), { code: 'invalid-config' });
});

test('different providers create distinct runnable groups without changing external provenance', async t => {
  const f = await sourceFixture(); t.after(() => f.close());
  const provider = f.settings.providers()[0], before = structuredClone(provider);
  await f.sourceData.accept(normalizeModelsDevCatalog(sourceInput(), 'other-source', 1));
  const other = f.settings.providers().find(value => value.source.sourceId === 'other-source');
  const first = await f.settings.createProviderSettings(connectionInput(provider, 'first', { apiKey: 'private-first' }));
  const second = await f.settings.createProviderSettings(connectionInput(other, 'second', { apiKey: 'private-second' }));
  assert.equal(first.sync.state, 'ready'); assert.equal(second.sync.state, 'ready');
  assert.equal(f.models.list({ available: true }).length, 2);
  const [firstModel] = f.models.list({ providerId: first.id }), [secondModel] = f.models.list({ providerId: second.id });
  assert.notEqual(firstModel.id, secondModel.id); assert.notEqual(firstModel.modelDefinitionId, secondModel.modelDefinitionId);
  assert.equal(firstModel.providerId, provider.id); assert.equal(firstModel.source.kind, 'external');
  const inventoryModel = f.settings.providerModels(first.id).find(value => value.id === firstModel.modelDefinitionId);
  assert.equal(inventoryModel.runtimeModelId, firstModel.id);
  assert.notEqual(f.store.providerSettings(first.id).credentialRef, f.store.providerSettings(second.id).credentialRef);
  assert.deepEqual(f.settings.providers().find(value => value.id === provider.id), before); assert.equal(f.vault.reads.length, 0);
  await f.settings.retryProviderSettings(first.id); await f.settings.retryProviderSettings(second.id);
  assert.equal(f.settings.modelSettings().length, 2);
  const removedKey = await f.settings.deleteApiKey(first.id, first.revision);
  assert.equal(removedKey.credentialConfigured, false); assert.equal(f.models.get(firstModel.id).unavailableReason, 'credential-missing');
  assert.equal(f.models.get(secondModel.id).available, true);
  const publicText = JSON.stringify([f.settings.providers(), f.settings.configuredProviders(), f.settings.models(), f.models.list()]);
  assert.ok(!publicText.includes('private-first')); assert.ok(!publicText.includes(f.store.providerSettings(second.id).credentialRef));
});

test('a user Model may belong to a sourced Provider and is initialized using its provider settings', async t => {
  const f = await sourceFixture(); t.after(() => f.close());
  const provider = f.settings.providers()[0];
  const connection = await f.settings.createProviderSettings(connectionInput(provider, 'account', { apiKey: 'key' }));
  const model = await f.settings.createModel({ providerId: provider.id, remoteModelId: 'private-model', name: 'Custom model', capabilities: capabilities(),
    controls: { temperature: 'supported' }, modalities: { input: ['text'], output: ['text'] }, limits: {}, connectionHints: { protocolIds: ['chat-completions'] } });
  assert.deepEqual(model.source, { kind: 'user' }); assert.equal(model.providerId, provider.id);
  await f.settings.retryProviderSettings(connection.id);
  const runnable = f.models.list({ providerId: connection.id });
  assert.equal(runnable.length, 2); assert.equal(runnable.find(value => value.modelDefinitionId === model.id).source.kind, 'user');
  assert.equal(f.settings.providers()[0].source.kind, 'external');
});

test('source refresh adds compatible models and preserves user parameters, disabled state and pinned versions', async t => {
  const f = await sourceFixture(); t.after(() => f.close());
  const provider = f.settings.providers()[0];
  await f.settings.createProviderSettings(connectionInput(provider, 'account', { apiKey: 'key' }));
  const initial = f.models.list()[0];
  const edited = await f.settings.updateModelSettings(initial.id, { name: 'My configuration', parameters: params('chat-completions', { temperature: 0.3, maxOutputTokens: 42 }), enabled: false }, initial.revision);
  const candidate = imported({ first: { id: 'first', name: 'Renamed by source', tool_call: false }, second: { id: 'second', name: 'New model' },
    images: { id: 'images', name: 'Images', modalities: { input: ['text'], output: ['image'] } } }, 2);
  await f.sourceData.accept(candidate); await f.sourceData.accept(candidate);
  assert.equal(f.settings.modelSettings().length, 2);
  assert.deepEqual(f.settings.modelSettings().find(value => value.id === initial.id), edited);
  const definition = f.settings.models().find(value => value.id === initial.modelDefinitionId);
  assert.equal(definition.name, 'Renamed by source'); assert.notEqual(definition.versionId, initial.modelDefinitionVersionId);
  assert.equal(f.models.get(initial.id).modelDefinitionVersionId, initial.modelDefinitionVersionId);
  assert.equal(f.models.list({ available: true })[0].remoteModelId, 'second');
  assert.equal(f.settings.providerModels(provider.id).find(value => value.remoteModelId === 'images').unavailableReason, 'text-unsupported');
});

test('a model-only change advances provider sync atomically without revising unchanged definitions', async t => {
  const f = await fixture({ protocols: [fakeProtocol('chat-completions')] }); t.after(() => f.close());
  const first = { id: 'first', name: 'First' }, second = { id: 'second', name: 'Second' };
  const previous = imported({ first, second: { ...second, status: 'deprecated' } });
  await f.sourceData.accept(previous);
  const [provider] = f.settings.providers(), [unchanged] = f.settings.models();
  await f.settings.createProviderSettings(connectionInput(provider, 'account', { apiKey: 'key' }));
  assert.deepEqual(f.models.list().map(model => model.remoteModelId), ['first']);

  const commit = f.store.commit.bind(f.store), batches = [];
  f.store.commit = change => { if (change.sources?.length) batches.push(change); return commit(change); };
  const next = imported({ first, second }, 2);
  await f.sourceData.accept(next);
  assert.equal(batches.length, 1);
  const [batch] = batches;
  assert.equal(batch.providers?.length ?? 0, 0);
  assert.deepEqual(batch.models.map(({ record, expectedRevision }) => [record.remoteModelId, expectedRevision]), [['second', 1]]);
  assert.deepEqual(batch.syncStates, [{ providerId: provider.id, state: 'pending', targetSourceVersion: next.snapshotVersion, syncedSourceVersion: previous.snapshotVersion }]);
  assert.deepEqual(f.settings.providerHistory(provider.id), [provider]);
  assert.deepEqual(f.settings.modelHistory(unchanged.id), [unchanged]);
  assert.equal(f.store.syncState(provider.id).syncedSourceVersion, next.snapshotVersion);
  assert.deepEqual(f.models.list({ available: true }).map(model => model.remoteModelId).sort(), ['first', 'second']);
});

test('source removals and reinstatements retain historical definitions and existing configurations and executions', async t => {
  const f = await sourceFixture(); t.after(() => f.close());
  const provider = f.settings.providers()[0];
  await f.settings.createProviderSettings(connectionInput(provider, 'account', { apiKey: 'original-key' }));
  const configuration = f.models.list()[0], existing = await f.open({ modelId: configuration.id });
  const before = f.settings.modelSettings()[0];
  await f.sourceData.accept(normalizeModelsDevCatalog({}, 'models.dev', 2));
  assert.deepEqual(f.settings.providers(), []); assert.deepEqual(f.settings.models(), []);
  assert.equal(f.settings.models({ includeMissing: true })[0].state, 'missing');
  assert.deepEqual(f.settings.modelSettings()[0], before); assert.equal(f.models.get(configuration.id).available, true);
  const next = await f.open({ modelId: configuration.id });
  for (const execution of [existing, next]) {
    assert.equal(execution.snapshot.schemaVersion, 3); assert.equal(execution.snapshot.modelId, configuration.id);
    assert.equal(execution.snapshot.providerId, provider.id); assert.equal(execution.snapshot.providerDefinitionId, provider.id);
    assert.equal((await exchange(execution, { messages: [{ role: 'user', content: 'Still available' }] }).result).status, 'completed');
    await execution.close();
  }
  await f.sourceData.accept(imported(undefined, 3));
  for (const history of [f.settings.providerHistory(provider.id), f.settings.modelHistory(configuration.modelDefinitionId)]) {
    assert.deepEqual(history.map(value => [value.revision, value.state]), [[1, 'present'], [2, 'missing'], [3, 'present']]);
  }
  assert.deepEqual(f.settings.modelSettings(), [before]);
});

test('saved provider settings and Key survive a failed automatic batch and idempotent retry repairs it', async t => {
  const store = memoryStore(), commit = store.commit.bind(store); let failInitialization = false;
  store.commit = async change => { if (failInitialization && change.modelSettings?.length) throw modelsError('storage-unavailable'); return commit(change); };
  const f = await sourceFixture({ store }); t.after(() => f.close());
  const provider = f.settings.providers()[0]; failInitialization = true;
  const saved = await f.settings.createProviderSettings(connectionInput(provider, 'account', { apiKey: 'saved-key' }));
  assert.equal(saved.credentialConfigured, true); assert.equal(saved.sync.state, 'failed'); assert.equal(f.settings.modelSettings().length, 0);
  assert.ok(f.vault.secrets.has(store.providerSettings(saved.id).credentialRef));
  failInitialization = false; const repaired = await f.settings.retryProviderSettings(saved.id);
  assert.equal(repaired.sync.state, 'ready'); assert.equal(repaired.revision, saved.revision);
  await f.settings.retryProviderSettings(saved.id); assert.equal(f.models.list({ available: true }).length, 1);
});

test('protocol re-registration initializes models added while the provider protocol was absent', async t => {
  const protocol = fakeProtocol('chat-completions'), f = await sourceFixture({ protocols: [protocol] }); t.after(() => f.close());
  const provider = f.settings.providers()[0];
  await f.settings.createProviderSettings(connectionInput(provider, 'account', { apiKey: 'key' }));
  await f.registrations[0].unregister();
  await f.sourceData.accept(imported({ first: { id: 'first', name: 'First' }, later: { id: 'later', name: 'Later' } }, 2));
  assert.equal(f.models.list().length, 1); assert.equal(f.settings.configuredProviders()[0].sync.state, 'pending');
  const replacement = fakeProtocol('chat-completions', '2');
  const registration = f.registry.register(replacement); t.after(() => registration.unregister());
  await tick();
  assert.equal(f.models.list({ available: true }).length, 2); assert.equal(f.settings.configuredProviders()[0].sync.state, 'ready');
});

test('user definition writes reject malformed URLs and metadata with fixed errors and immutable associations', async t => {
  const f = await sourceFixture(); t.after(() => f.close());
  for (const connectionHints of [{ protocolIds: ['chat-completions'], baseUrl: 'private-malformed-address' }, { protocolIds: ['chat-completions', 'chat-completions'] }]) {
    await assert.rejects(f.settings.createProvider({ name: 'Custom', connectionHints }), error => error.code === 'invalid-config' && !String(error).includes('private-malformed-address'));
  }
  await assert.rejects(f.settings.createProvider({ name: 'Custom', documentationUrl: 'private-malformed-doc', connectionHints: { protocolIds: [] } }), { code: 'invalid-config' });
  const provider = f.settings.providers()[0], valid = { providerId: provider.id, remoteModelId: 'custom', name: 'Custom', capabilities: capabilities(),
    controls: { temperature: 'unknown' }, modalities: { input: ['text'], output: ['text'] }, limits: {}, connectionHints: { protocolIds: ['chat-completions'] } };
  for (const metadata of [{ openWeights: 'yes' }, { description: 1 }, { limits: { context: -1 } }, { controls: { temperature: 'unknown', structuredOutput: true } },
    { controls: { temperature: 'unknown', reasoning: [{ kind: 'effort', values: ['low', 'low'] }] } },
    { controls: { temperature: 'unknown', reasoning: [{ kind: 'budget', min: 100, max: 1 }] } },
    { controls: { temperature: 'unknown', reasoning: [{ kind: 'toggle', apiKey: 'private-key' }] } },
    { cost: { currency: 'USD', unit: 'million-tokens', apiKey: 'private-key' } },
    { cost: { currency: 'USD', unit: 'million-tokens', tiers: [{ input: -1 }] } },
    { modalities: { input: ['text', 'text'], output: ['text'] } }]) {
    await assert.rejects(f.settings.createModel({ ...valid, ...metadata }), error => error.code === 'invalid-config' && !String(error).includes('private-key'));
  }
  const created = await f.settings.createModel(valid), other = await f.settings.createProvider({ name: 'Other', connectionHints: { protocolIds: [] } });
  await assert.rejects(f.settings.updateModel(created.id, { providerId: other.id }, created.revision), { code: 'invalid-config' });
  assert.equal(f.settings.models().find(value => value.id === created.id).providerId, provider.id);
  assert.equal(f.settings.models().length, 2);
});

for (const [format, createStore] of [['sqlite', createModelsStoreComponent], ['json', createModelsJsonStoreComponent]]) {
  test(`${format} retains only changed catalog revisions and reopens the complete snapshot offline`, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'source-roundtrip-')), path = join(directory, `models.${format}`);
    let root = new Context();
    t.after(async () => { await root.fiber.dispose(); await rm(directory, { recursive: true, force: true }); });
    async function open() {
      await root.installComponent(createStore({ path }));
      root.provide('models.vault', memoryVault());
      await root.installComponent(createModelsComponent());
      return root.get('models.source-data');
    }
    const source = await open(), store = root.get('models.store');
    const tiered = { id: 'first', name: 'Tiered', reasoning: true, reasoning_options: [{ type: 'budget_tokens', min: 100, max: 200 }],
      cost: { input: 0.1, reasoning: 0.2, tiers: [{ input: 0.4, output: 0.5, reasoning: 0.6, tier: { type: 'context', size: 1000 } }] } };
    const catalog = time => imported({ first: tiered, second: { id: 'second', name: 'Second', limit: { context: 1000 * time } } }, time);
    await source.accept(catalog(1));
    const [provider] = store.providers(), unchanged = store.models().find(value => value.remoteModelId === 'first');
    const changed = store.models().find(value => value.remoteModelId === 'second');
    for (let time = 2; time <= 5; time++) {
      const next = structuredClone(catalog(time));
      // JSON stores omit optional fields whose value is undefined.
      next.models.find(value => value.id === unchanged.id).description = undefined;
      // A source version ID is metadata. Only normalized content proves a change.
      next.models.find(value => value.id === changed.id).versionId = changed.versionId;
      await source.accept(next);
      const saved = source.accepted('models.dev');
      validateCatalogSnapshot(saved);
      assert.equal(saved.snapshotVersion, next.snapshotVersion);
      assert.equal(saved.models.find(value => value.id === unchanged.id).source.sourceVersion, next.snapshotVersion);
    }
    await root.fiber.dispose();
    root = new Context();
    const reopened = await open(), settings = root.get('models.settings');
    const accepted = reopened.accepted('models.dev'); validateCatalogSnapshot(accepted);
    assert.equal(accepted.snapshotVersion, catalog(5).snapshotVersion);
    assert.deepEqual(settings.providerHistory(provider.id), [provider]);
    assert.deepEqual(settings.modelHistory(unchanged.id), [unchanged]);
    assert.deepEqual(settings.modelHistory(changed.id).map(value => value.limits.context), [1000, 2000, 3000, 4000, 5000]);
    root.provide('models.catalog-cache', createMemoryModelsCatalogCache());
    root.provide('models.catalog-source', { id: 'models.dev', cacheKey: 'source-roundtrip', fetch() { assert.fail('startup must not fetch'); } });
    await root.installComponent(createModelsCatalogComponent({ bundledSnapshot: normalizeModelsDevCatalog({}, 'models.dev', 0), autoRefresh: false }));
    assert.equal(root.get('models.catalog').status().origin, 'store');
    assert.equal(settings.models().find(value => value.id === unchanged.id).cost.tiers[0].reasoning, 0.6);
  });
}

test('source acceptance captures confirmation options before the asynchronous definition queue', async t => {
  const f = await sourceFixture(); t.after(() => f.close());
  const options = { confirmed: false }, alternative = imported({ first: { id: 'first', name: 'Unconfirmed change' } });
  const request = f.sourceData.accept(alternative, options); options.confirmed = true;
  const outcome = await request;
  assert.equal(outcome.accepted, false); assert.equal(f.settings.models()[0].name, 'First');
});

test('a concurrent Key rotation and source update serialize one additive model batch', async t => {
  const vault = memoryVault(), write = vault.write.bind(vault), gate = deferred(), started = deferred();
  vault.write = async (slot, value, signal) => { if (value === 'rotated-key') { started.resolve(); await gate.promise; } return write(slot, value, signal); };
  const f = await sourceFixture({ vault }); t.after(() => f.close());
  const provider = f.settings.providers()[0], connection = await f.settings.createProviderSettings(connectionInput(provider, 'account', { apiKey: 'original-key' }));
  const first = f.models.list()[0];
  const sourceCommitted = deferred(), commit = f.store.commit.bind(f.store);
  f.store.commit = async change => { await commit(change); if (change.sources?.some(state => state.fetchedAt === 2)) sourceCommitted.resolve(); };
  const changingKey = f.settings.setApiKey(connection.id, 'rotated-key', connection.revision); await started.promise;
  const updatingSource = f.sourceData.accept(imported({ first: { id: 'first', name: 'First' }, later: { id: 'later', name: 'Later' } }, 2));
  await sourceCommitted.promise; assert.equal(f.settings.models().length, 2); assert.equal(f.models.list().length, 1);
  const changingParams = f.settings.updateModelSettings(first.id, { parameters: params('chat-completions', { temperature: 0.4 }) }, first.revision);
  gate.resolve(); await Promise.all([changingKey, updatingSource, changingParams]);
  assert.equal(f.models.list({ available: true }).length, 2);
  assert.equal(f.models.get(first.id).parameters.value.temperature, 0.4);
  assert.equal(f.models.list().filter(value => value.remoteModelId === 'later').length, 1);
  assert.equal(vault.secrets.get(f.store.providerSettings(connection.id).credentialRef), 'rotated-key');
  assert.equal(vault.reads.length, 0);
});

test('closing Models drains an admitted source transaction and its later provider synchronization', async () => {
  const store = memoryStore(), commit = store.commit.bind(store), gate = deferred(), started = deferred();
  store.commit = async change => { if (change.sources?.some(state => state.fetchedAt === 2)) { started.resolve(); await gate.promise; } return commit(change); };
  const vault = memoryVault(), f = await sourceFixture({ store, vault }), provider = f.settings.providers()[0];
  await f.settings.createProviderSettings(connectionInput(provider, 'account', { apiKey: 'key' }));
  const candidate = imported({ first: { id: 'first', name: 'First' }, later: { id: 'later', name: 'Later' } }, 2);
  const request = f.sourceData.accept(candidate); await started.promise;
  let disposed = false; const disposal = f.component.dispose().then(() => { disposed = true; }); await tick();
  assert.equal(disposed, false); gate.resolve(); await Promise.all([request, disposal]);
  assert.equal(store.sources()[0].snapshotVersion, candidate.snapshotVersion);
  assert.equal(store.syncState(provider.id).targetSourceVersion, candidate.snapshotVersion);
  await f.close();
  const resumed = await fixture({ store, vault, protocols: [fakeProtocol('chat-completions')] });
  try { await tick(); assert.equal(resumed.models.list({ available: true }).length, 2); }
  finally { await resumed.close(); }
});
