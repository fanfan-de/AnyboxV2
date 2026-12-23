import assert from 'node:assert/strict'
import { test } from 'node:test'
import { configEdits, editableConfig } from '../dist/config-edits.js'

const version = id => ({ id, revision: 3, versionId: `${id}-3`, createdAt: '2026-01-01', updatedAt: '2026-02-01' })
const providers = ['p', 'q'].map(id => ({
  ...version(id), name: id, enabled: true, protocolId: 'responses', baseUrl: 'https://example.invalid/v1', auth: 'api-key', timeoutMs: 5000,
  credentialRef: 'private-slot', historyScopeEpoch: 'private-epoch', restoreScopeId: 'private-scope',
}))
const models = ['a', 'b'].map(id => ({
  ...version(id), name: id, enabled: true, providerId: 'p', runtimeModelId: `runtime-${id}`, modelDefinitionVersionId: `pinned-${id}`, remoteModelId: `remote-${id}`,
  capabilities: { tools: { support: 'supported' }, streaming: { support: 'unknown' }, imageInput: { support: 'unknown' }, reasoning: { support: 'unknown' } },
  parameters: { protocolId: 'responses', formatVersion: 1, value: { temperature: 0.3, maxOutputTokens: 500 } },
}))
const decisions = { now: '2026-03-01', versionId: (id, revision) => `${id}-${revision}`, historyScopeEpoch: id => `rotated-${id}` }
const config = () => editableConfig('store', providers, models)
const edits = input => configEdits(input, 'store', providers, models, decisions)

test('editable config contains only current settings and revision guards, with no references to stored objects', () => {
  const doc = config()
  assert.deepEqual(Object.keys(doc).sort(), ['modelSettings', 'providerSettings', 'schemaVersion', 'storeId'])
  assert.equal(doc.schemaVersion, 4)
  assert.equal(doc.storeId, 'store')
  assert.deepEqual(doc.providerSettings[0], { id: 'p', revision: 3, versionId: 'p-3', name: 'p', enabled: true,
    protocolId: 'responses', baseUrl: 'https://example.invalid/v1', auth: 'api-key', timeoutMs: 5000 })
  assert.doesNotMatch(JSON.stringify(doc), /private-|credentialRef|restoreScopeId|historyScopeEpoch|createdAt|updatedAt/)
  doc.providerSettings.reverse()
  doc.modelSettings.reverse()
  doc.modelSettings[0].parameters.value = { maxOutputTokens: 500, temperature: 0.3 }
  assert.deepEqual(edits(doc), { providers: [], models: [] })
  doc.modelSettings[0].capabilities.tools.support = 'unknown'
  assert.equal(models[1].capabilities.tools.support, 'supported')
})

test('only edited settings receive new revisions and only endpoint or auth changes rotate the provider epoch', () => {
  const doc = config()
  Object.assign(doc.providerSettings[0], { name: 'Account', timeoutMs: 7000, enabled: false })
  doc.modelSettings[1].capabilities.reasoning = { support: 'supported', efforts: ['high'] }
  doc.modelSettings[1].parameters.value.temperature = 0.5
  const result = edits(doc)
  assert.deepEqual(result.providers, [{ ...providers[0], name: 'Account', timeoutMs: 7000, enabled: false,
    revision: 4, versionId: 'p-4', updatedAt: decisions.now }])
  assert.deepEqual(result.models, [{ ...models[1], ...doc.modelSettings[1], revision: 4, versionId: 'b-4', updatedAt: decisions.now }])
  doc.modelSettings[1].parameters.value.temperature = 0.7
  assert.equal(result.models[0].parameters.value.temperature, 0.5)
  assert.equal(models[1].parameters.value.temperature, 0.3)
  for (const patch of [{ baseUrl: 'https://other.invalid/v1' }, { auth: 'none' }]) {
    const updated = config()
    Object.assign(updated.providerSettings[1], patch)
    assert.deepEqual(edits(updated).providers, [{ ...providers[1], ...patch, historyScopeEpoch: 'rotated-q',
      revision: 4, versionId: 'q-4', updatedAt: decisions.now }])
  }
})

test('manual edits reject foreign, stale, incomplete or expanded settings and changes to immutable identity', () => {
  for (const mutate of [
    doc => { doc.schemaVersion = 3 }, doc => { doc.storeId = 'another-store' }, doc => { doc.history = {} },
    doc => { delete doc.providerSettings }, doc => { doc.modelSettings = {} },
    doc => { doc.providerSettings[0].credentialRef = 'another-slot' }, doc => { doc.providerSettings[0].protocolId = 'other' },
    doc => { doc.providerSettings[0].baseUrl = 'https://example.invalid/?key=unexpected' }, doc => { doc.providerSettings[0].timeoutMs = 0 },
    doc => { doc.modelSettings[0].capabilities.reasoning.efforts = ['high', 'high'] },
    doc => { doc.modelSettings[0].capabilities.tools.extra = true },
    doc => { doc.modelSettings[0].parameters = null }, doc => { doc.modelSettings[0].parameters.protocolId = 'other' },
    doc => { doc.modelSettings[0].parameters.formatVersion = 0 },
    ...['runtimeModelId', 'providerId', 'remoteModelId', 'modelDefinitionVersionId'].map(key => doc => { doc.modelSettings[0][key] = 'replacement' }),
    ...['providerSettings', 'modelSettings'].flatMap(key => [
      doc => { doc[key].pop() }, doc => { doc[key].push(doc[key][0]) }, doc => { doc[key][0] = doc[key][1] },
      doc => { doc[key][0].id = 'new' }, doc => { doc[key][0].revision-- }, doc => { doc[key][0].versionId = 'stale' },
      doc => { delete doc[key][0].name }, doc => { doc[key][0].unknown = true }, doc => { doc[key][0].enabled = 0 },
    ]),
  ]) {
    const doc = config()
    mutate(doc)
    assert.throws(() => edits(doc), { code: 'invalid-config' }, String(mutate))
  }
  const exhausted = [{ ...providers[0], revision: Number.MAX_SAFE_INTEGER }]
  const doc = editableConfig('store', exhausted, [])
  doc.providerSettings[0].name = 'Overflow'
  assert.throws(() => configEdits(doc, 'store', exhausted, [], decisions), { code: 'invalid-config' })
})

test('offline parameter edits reject extra envelope fields, authentication headers and nested credentials', () => {
  for (const patch of [
    { extra: true }, { apiKey: 'private-test-value' }, { value: { api_key: 'private-test-value' } },
    { value: { extra_headers: { 'X-API-Key': 'private-test-value' } } },
    { value: { nested: [{ Authorization: 'private-test-value' }] } },
    { value: { nested: { 'X-Goog-Api-Key': 'private-test-value' } } },
    { value: { nested: { credentialRef: 'private-test-value' } } },
    { value: { headers: [['custom', 'private-test-value']] } },
    { value: { nested: ['Authorization: Bearer private-test-value'] } },
  ]) {
    const doc = config()
    Object.assign(doc.modelSettings[0].parameters, patch)
    assert.throws(() => edits(doc), error => error.code === 'invalid-config' && !String(error).includes('private-test-value'))
  }
})

test('legacy parameters survive unrelated edits but only current native parameters can replace them', () => {
  const legacy = [{ ...models[0], parameters: { protocolId: 'extension', formatVersion: 0, value: { custom: { option: true, token: 42 } } } }]
  const doc = editableConfig('store', providers, legacy)
  const plan = () => configEdits(doc, 'store', providers, legacy, decisions)
  doc.modelSettings[0].name = 'Renamed'
  assert.deepEqual(plan().models[0].parameters, legacy[0].parameters)
  doc.modelSettings[0].parameters.value.custom.option = false
  assert.throws(plan, { code: 'invalid-config' })
  doc.modelSettings[0].parameters.formatVersion = 1
  assert.throws(plan, { code: 'invalid-config' })
  delete doc.modelSettings[0].parameters.value.custom.token
  assert.deepEqual(plan().models[0].parameters, doc.modelSettings[0].parameters)
})
