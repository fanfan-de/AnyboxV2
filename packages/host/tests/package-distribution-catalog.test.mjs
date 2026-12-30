import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { maximumCatalogBytes, parseDistributionCatalogPolicy, signDistributionCatalog, verifyDistributionCatalog } from '../dist/package-management/distribution-catalog.js'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const signer = { privateKey, keyId: 'catalog-v1' }
const pem = key => key.export({ type: 'spki', format: 'pem' }).toString()
const policy = { url: 'https://official.example:8443/apps/stable/catalog.json', publicKey: pem(publicKey), keyId: signer.keyId }
const asset = (arch, digest) => ({ appId: 'calendar', displayName: '日历', version: '1.0.0', target: { os: 'linux', arch }, applicationApi: '^0.1.0',
  archiveSize: 256, archiveDigest: digest, url: `calendar-1.0.0-linux-${arch}-${digest}.anybox-app`, releaseNotes: '第一次发布' })
const entry = asset('x64', 'a'.repeat(64))
const catalog = { schemaVersion: 1, revision: 12, entries: [entry, asset('arm64', 'b'.repeat(64))] }
const bytes = signDistributionCatalog(catalog, signer)
const invalid = { code: 'catalog-invalid' }, badSignature = { code: 'catalog-signature-invalid' }
const encode = value => Buffer.from(JSON.stringify(value))

test('signed catalog supports multiple targets and only resolves filenames under the pinned HTTPS directory', () => {
  const result = verifyDistributionCatalog(bytes, policy)
  assert.deepEqual(result, { ...catalog, entries: catalog.entries.map(item => ({ ...item, url: new URL(item.url, policy.url).href })) })
  assert.throws(() => { result.entries[0].target.arch = 'arm64' }, TypeError)
  assert.throws(() => result.entries.pop(), TypeError)
  assert.equal(JSON.parse(bytes).catalog.entries[0].url, entry.url)
  const raw = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  assert.deepEqual(signDistributionCatalog(catalog, { ...signer, privateKey: raw }), bytes)
  assert.deepEqual(verifyDistributionCatalog(signDistributionCatalog({ ...catalog, entries: [] }, signer), policy).entries, [])
})

test('only a separately pinned Ed25519 public key and an unambiguous HTTPS URL are accepted', () => {
  const input = { ...policy }, snapshot = parseDistributionCatalogPolicy(input)
  input.url = 'http://elsewhere.test/'
  assert.deepEqual(snapshot, policy)
  assert.throws(() => { snapshot.url = input.url }, TypeError)
  for (const path of ['http://host/apps.json', 'https://host/', 'https://host/apps.json?', 'https://host/apps.json?token=redacted',
    'https://host/apps.json#x', 'https://user:pass@host/apps.json', 'https://@host/apps.json', 'https://host/../apps.json',
    'https://host/%2e%2e/apps.json', 'https://host\\evil/apps.json', 'https://host/apps.json\n', 'https://host//apps.json']) {
    assert.throws(() => parseDistributionCatalogPolicy({ ...policy, url: path }), invalid)
  }
  for (const patch of [{ publicKey: pem(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey) }, { keyId: '../key' },
    { publicKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }, { publicKey: policy.publicKey + policy.publicKey }, { redirect: true }]) {
    assert.throws(() => parseDistributionCatalogPolicy({ ...policy, ...patch }), invalid)
  }
})

test('the signature covers the revision, all release metadata and the pinned key ID in a dedicated domain', () => {
  for (const mutate of [
    doc => { doc.catalog.revision++ }, doc => { doc.catalog.entries[0].displayName = 'Calendar' },
    doc => { doc.catalog.entries[0].archiveDigest = 'c'.repeat(64) }, doc => { doc.catalog.entries.pop() },
    doc => { doc.signature = 'x'.repeat(88) }, doc => { doc.keyId = 'another' },
  ]) {
    const doc = JSON.parse(bytes); mutate(doc)
    assert.throws(() => verifyDistributionCatalog(encode(doc), policy), badSignature)
  }
  const doc = JSON.parse(bytes)
  assert.throws(() => verifyDistributionCatalog(encode({ ...doc, keyId: 'new' }), { ...policy, keyId: 'new' }), badSignature)
  const unsigned = { schemaVersion: 1, keyId: signer.keyId, catalog: doc.catalog }
  const signature = sign(null, encode(unsigned), privateKey).toString('base64')
  assert.throws(() => verifyDistributionCatalog(encode({ ...unsigned, signature }), policy), badSignature)
  assert.throws(() => verifyDistributionCatalog(bytes, { ...policy, publicKey: pem(generateKeyPairSync('ed25519').publicKey) }), badSignature)
})

test('invalid metadata, nonportable names, ambiguous targets and mutable or foreign URLs are rejected even if signed', () => {
  const oversized = 256 * 1024 * 1024 + 1
  const changes = [
    { appId: 'unsafe/id' }, { version: 'latest' }, { applicationApi: 'bad version' }, { displayName: 'a\nlabel' }, { releaseNotes: 'x'.repeat(4097) },
    { target: { os: 'linux', arch: 'x64', other: true } }, { target: { os: 'Linux', arch: 'x64' } },
    { archiveDigest: 'f'.repeat(63) }, { archiveSize: oversized }, { archiveSize: 1.2 }, { archiveSize: 0 }, { command: 'install' },
    ...['latest.anybox-app', `https://example.test/${entry.url}`, `//host/${entry.url}`, `../${entry.url}`, `nested/${entry.url}`,
      `..\\${entry.url}`, `x%2f${entry.url}`, `${entry.url}?next`, `${entry.url}#fragment`, `${'f'.repeat(64)}.anybox-app`].map(url => ({ url })),
  ]
  const malformed = [
    { ...catalog, revision: 0 }, { ...catalog, revision: Number.MAX_SAFE_INTEGER + 1 }, { ...catalog, schemaVersion: 2 },
    { ...catalog, entries: [entry, { ...entry, url: `also-${entry.url}` }] }, { ...catalog, entries: [entry, { ...entry, version: '1.1.0' }] },
    ...changes.map(change => ({ ...catalog, entries: [{ ...entry, ...change }] })),
  ]
  for (const bad of malformed) {
    assert.throws(() => signDistributionCatalog(bad, signer), invalid)
    const unsigned = { schemaVersion: 1, keyId: signer.keyId, catalog: bad }
    const signature = sign(null, Buffer.concat([Buffer.from('Anybox Application Catalog v1\0'), encode(unsigned)]), privateKey).toString('base64')
    assert.throws(() => verifyDistributionCatalog(encode({ ...unsigned, signature }), policy), invalid)
  }
})

test('catalog envelope rejects duplicate fields, invalid UTF-8, untrusted metadata and excess input before use', () => {
  const duplicate = Buffer.from(bytes.toString().replace('"revision":12', '"revision":9,"revision":12'))
  for (const input of [duplicate, Buffer.alloc(maximumCatalogBytes + 1), Buffer.from([0xff]), encode({ ...JSON.parse(bytes), publicKey: policy.publicKey })]) {
    assert.throws(() => verifyDistributionCatalog(input, policy), invalid)
  }
})

test('publishing requires a complete, explicit archive and revision selection before any output is staged', () => {
  const script = fileURLToPath(new URL('../../../scripts/build-application-artifacts.mjs', import.meta.url))
  const flags = ['--catalog-url', policy.url, '--catalog-revision', '2']
  for (const args of [flags, ['--archive', ...flags, '--host-only'], ['--archive', '--catalog-url', policy.url], ['--archive', '--catalog-revision', '12'],
    ['--archive', '--catalog-url', policy.url, '--catalog-revision', '0']]) {
    const result = spawnSync(process.execPath, [script, '--skip-build', ...args], { encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Catalog distribution requires/)
  }
})

test('publishing a new target preserves other signed platforms and rejects a rollback or rewritten release', async () => {
  const { mergeCatalogTarget } = await import('../../../scripts/application-artifacts.mjs')
  const previous = verifyDistributionCatalog(bytes, policy)
  const latest = { ...asset('x64', 'd'.repeat(64)), version: '1.0.1' }
  const entries = mergeCatalogTarget(previous, 13, entry.target, [latest])
  const updated = verifyDistributionCatalog(signDistributionCatalog({ ...catalog, revision: 13, entries }, signer), policy)
  assert.deepEqual(updated.entries.map(item => [item.target.arch, item.version]), [['arm64', '1.0.0'], ['x64', '1.0.1']])
  assert.deepEqual(updated.entries[0], previous.entries[1])
  assert.throws(() => mergeCatalogTarget(previous, 12, entry.target, [latest]), /revision/)
  assert.throws(() => mergeCatalogTarget(previous, 13, entry.target, [{ ...latest, version: entry.version }]), /version/)
})
