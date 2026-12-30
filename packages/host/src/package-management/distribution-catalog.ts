import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto'
import { valid, validRange } from 'semver'
import { defaultApplicationArchiveLimits, parseApplicationArchiveJson, type ApplicationArchiveTarget } from './archive.js'

export interface DistributionCatalogPolicy {
  readonly url: string
  readonly keyId: string
  readonly publicKey: string
}
export interface DistributionCatalogEntry {
  readonly appId: string
  readonly displayName: string
  readonly version: string
  readonly target: ApplicationArchiveTarget
  readonly applicationApi: string
  readonly archiveSize: number
  readonly archiveDigest: string
  readonly releaseNotes?: string
  /** Relative content-addressed filename on the wire. Verification resolves it against the configured HTTPS URL. */
  readonly url: string
}
export interface DistributionCatalog {
  readonly schemaVersion: 1
  readonly revision: number
  readonly entries: readonly DistributionCatalogEntry[]
}

export const maximumCatalogBytes = 2 * 1024 * 1024
const domain = Buffer.from('Anybox Application Catalog v1\0')
const name = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const platform = /^[a-z0-9][a-z0-9_-]{0,31}$/
function fail(code = 'catalog-invalid'): never { throw Object.assign(new Error(code), { code }) }
function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).some(key => !keys.includes(key))) fail()
  return value as Record<string, unknown>
}
function text(value: unknown, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) fail()
  return value
}
function positive(value: unknown, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > maximum) fail()
  return value
}

/** The host pins the catalog address and key separately from publisher authorization. */
export function parseDistributionCatalogPolicy(value: unknown): DistributionCatalogPolicy {
  const input = record(value, ['url', 'keyId', 'publicKey'])
  const url = text(input.url, 2048), keyId = text(input.keyId), pem = input.publicKey
  if (!name.test(keyId) || !/^https:\/\/[^/@?#%\\\s]+(?:\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*)+$/.test(url) ||
      typeof pem !== 'string' || pem.length > 4096 || !pem.startsWith('-----BEGIN PUBLIC KEY-----')) fail()
  try {
    const address = new URL(url), key = createPublicKey(pem)
    const publicKey = key.export({ type: 'spki', format: 'pem' }).toString()
    if (address.username || address.password || key.asymmetricKeyType !== 'ed25519' ||
        publicKey.trim() !== pem.replaceAll('\r\n', '\n').trim()) fail()
    return Object.freeze({ url: address.href, keyId, publicKey })
  } catch { return fail() }
}

function catalogSnapshot(value: unknown, base?: string): DistributionCatalog {
  const input = record(value, ['schemaVersion', 'revision', 'entries'])
  if (input.schemaVersion !== 1 || !Array.isArray(input.entries) || input.entries.length > 4096) fail()
  const revision = positive(input.revision), releases = new Set<string>(), filenames = new Set<string>()
  const entries = input.entries.map(raw => {
    const item = record(raw, ['appId', 'displayName', 'version', 'target', 'applicationApi', 'archiveSize', 'archiveDigest', 'releaseNotes', 'url'])
    const appId = text(item.appId), displayName = text(item.displayName), version = text(item.version), applicationApi = text(item.applicationApi)
    const target = record(item.target, ['os', 'arch']), os = text(target.os), arch = text(target.arch)
    const archiveSize = positive(item.archiveSize, defaultApplicationArchiveLimits.archiveBytes), archiveDigest = text(item.archiveDigest)
    const filename = text(item.url, 255), release = JSON.stringify([appId, version, os, arch])
    if (!name.test(appId) || valid(version) !== version || !validRange(applicationApi) || !platform.test(os) || !platform.test(arch) ||
        !/^[a-f0-9]{64}$/.test(archiveDigest) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(filename) ||
        (filename !== `${archiveDigest}.anybox-app` && !filename.endsWith(`-${archiveDigest}.anybox-app`)) ||
        releases.has(release) || filenames.has(filename.toLowerCase())) fail()
    releases.add(release); filenames.add(filename.toLowerCase())
    return Object.freeze({ appId, displayName, version, target: Object.freeze({ os, arch }), applicationApi, archiveSize, archiveDigest,
      ...(item.releaseNotes === undefined ? {} : { releaseNotes: text(item.releaseNotes, 4096) }),
      url: base ? new URL(filename, base).href : filename })
  })
  return Object.freeze({ schemaVersion: 1, revision, entries: Object.freeze(entries) })
}

function signingMessage(keyId: string, catalog: unknown) {
  return Buffer.concat([domain, Buffer.from(JSON.stringify({ schemaVersion: 1, keyId, catalog }))])
}

/** Build-time publisher helper. Only signed public metadata belongs in the output. */
export function signDistributionCatalog(value: DistributionCatalog, signer: { readonly keyId: string; readonly privateKey: string | KeyObject }): Uint8Array {
  const catalog = catalogSnapshot(value), keyId = text(signer.keyId)
  if (!name.test(keyId)) fail()
  const key = typeof signer.privateKey === 'string' ? createPrivateKey(signer.privateKey) : signer.privateKey
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') fail()
  const signature = sign(null, signingMessage(keyId, catalog), key).toString('base64')
  const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, keyId, catalog, signature }) + '\n')
  if (bytes.length > maximumCatalogBytes) fail()
  return bytes
}

export function verifyDistributionCatalog(bytes: Uint8Array, policy: DistributionCatalogPolicy): DistributionCatalog {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > maximumCatalogBytes) fail()
  const trusted = parseDistributionCatalogPolicy(policy)
  let raw: unknown
  try { raw = parseApplicationArchiveJson(bytes) } catch { return fail() }
  const envelope = record(raw, ['schemaVersion', 'keyId', 'catalog', 'signature'])
  if (envelope.schemaVersion !== 1) fail()
  const signature = envelope.signature
  if (envelope.keyId !== trusted.keyId || typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature) ||
      Buffer.from(signature, 'base64').toString('base64') !== signature ||
      !verify(null, signingMessage(trusted.keyId, envelope.catalog), trusted.publicKey, Buffer.from(signature, 'base64'))) fail('catalog-signature-invalid')
  return catalogSnapshot(envelope.catalog, trusted.url)
}
