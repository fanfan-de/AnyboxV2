import { once } from 'node:events'
import { lstat, rename, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import https from 'node:https'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { rcompare, satisfies } from 'semver'
import type { ApplicationArchiveTarget } from './archive.js'
import { digest } from './domain.js'
import { maximumCatalogBytes, verifyDistributionCatalog, type DistributionCatalog, type DistributionCatalogEntry, type DistributionCatalogPolicy } from './distribution-catalog.js'
import { installerFailure, type InstallationFiles } from './installer-files.js'

export interface CatalogView {
  readonly revision: number
  readonly cachedAt: string
  readonly stale: boolean
  readonly error?: { readonly code: string }
  readonly entries: readonly (Omit<DistributionCatalogEntry, 'url'> & { readonly compatible: boolean })[]
}
export interface CatalogSelection {
  readonly appId: string
  readonly version: string
  readonly archiveDigest: string
}

const fail = (code: string): never => { throw installerFailure(code) }

/** Only GETs to verified addresses. A retry before the first byte owns a fresh, independent socket. */
async function* readHttps(url: string, limit: number, signal: AbortSignal, purpose: 'catalog' | 'archive') {
  const failure = purpose === 'catalog' ? 'catalog-unavailable' : 'catalog-download-failed'
  const invalid = purpose === 'catalog' ? 'catalog-invalid' : 'catalog-archive-mismatch'
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(purpose === 'catalog' ? 15_000 : 300_000)])
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted()
    if (lifetime.aborted) fail(failure)
    const req = https.request(url, { method: 'GET', agent: false, rejectUnauthorized: true, signal: lifetime, headers: { 'Accept-Encoding': 'identity' } })
    const closed = new Promise<void>(resolve => req.once('close', resolve))
    // once(response) owns pre-header errors. After headers the response stream owns read failures.
    req.on('error', () => {})
    req.setTimeout(15_000, () => req.destroy(installerFailure(failure)))
    let response: IncomingMessage | undefined, received = 0, retryable = true
    try {
      const headers = once(req, 'response')
      req.end()
      response = (await headers)[0] as IncomingMessage
      const status = response.statusCode ?? 0
      if (status !== 200) { retryable = [502, 503, 504].includes(status); fail(failure) }
      const length = response.headers['content-length'], encoding = response.headers['content-encoding']
      if (encoding !== undefined && encoding !== 'identity' || length !== undefined &&
        (!/^\d+$/.test(length) || Number(length) > limit || purpose === 'archive' && Number(length) !== limit)) fail(invalid)
      for await (const chunk of response) {
        signal.throwIfAborted()
        received += chunk.byteLength
        if (received > limit) fail(invalid)
        yield chunk as Buffer
      }
      if (!response.complete || !received || purpose === 'archive' && received !== limit) fail(failure)
      return
    } catch (error) {
      signal.throwIfAborted()
      if ((error as { code?: string })?.code === invalid) throw error
      if (received || !retryable || attempt || lifetime.aborted) fail(failure)
    } finally {
      response?.destroy()
      req.destroy()
      await closed
    }
  }
}

export function downloadCatalogArchive(entry: DistributionCatalogEntry, signal: AbortSignal) {
  return readHttps(entry.url, entry.archiveSize, signal, 'archive')
}

interface CachedCatalog { readonly catalog: DistributionCatalog; readonly cachedAt: string }
function catalogView(snapshot: CachedCatalog, target: ApplicationArchiveTarget, api: string, error?: string): CatalogView {
  const entries = snapshot.catalog.entries.filter(entry => entry.target.os === target.os && entry.target.arch === target.arch)
    .sort((a, b) => a.appId.localeCompare(b.appId) || rcompare(a.version, b.version))
    .map(({ url: _url, ...entry }) => ({ ...entry, compatible: satisfies(api, entry.applicationApi) }))
  return { revision: snapshot.catalog.revision, cachedAt: snapshot.cachedAt, stale: !!error, ...(error ? { error: { code: error } } : {}), entries }
}

async function saveCatalog(files: InstallationFiles, path: string, bytes: Buffer, signal: AbortSignal) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  const handle = await files.openNew(temporary)
  try {
    try { await handle.writeFile(bytes); await handle.sync() }
    finally { await handle.close() }
    await files.assertRoot()
    signal.throwIfAborted()
    await rename(temporary, path)
  } catch (error) {
    try { await files.assertRoot(); await unlink(temporary) }
    catch { throw installerFailure('catalog-cache-cleanup-failed') }
    throw error
  }
  await files.syncDirectory(files.directory)
}

/** Scoped to the installer's single directory owner. Cache is for offline discovery only. */
export function createCatalogSource(files: InstallationFiles, policy: DistributionCatalogPolicy, target: ApplicationArchiveTarget, api: string) {
  const path = join(files.directory, 'catalog-' + digest(JSON.stringify(policy)) + '.json')
  let last: CachedCatalog | undefined, fresh: DistributionCatalog | undefined
  let previous = Promise.resolve()
  async function cached(): Promise<CachedCatalog | undefined> {
    if (last) return last
    try {
      if (!await files.exists(path)) return
      const catalog = verifyDistributionCatalog(await files.read(path, maximumCatalogBytes), policy)
      return { catalog, cachedAt: (await lstat(path)).mtime.toISOString() }
    } catch { return undefined }
  }
  async function refresh(signal: AbortSignal): Promise<CatalogView> {
    signal.throwIfAborted()
    last = await cached()
    fresh = undefined
    try {
      const chunks: Buffer[] = []
      for await (const chunk of readHttps(policy.url, maximumCatalogBytes, signal, 'catalog')) chunks.push(chunk)
      signal.throwIfAborted()
      const bytes = Buffer.concat(chunks), catalog = verifyDistributionCatalog(bytes, policy)
      if (last && (catalog.revision < last.catalog.revision || catalog.revision === last.catalog.revision &&
          JSON.stringify(catalog) !== JSON.stringify(last.catalog))) fail('catalog-stale')
      await saveCatalog(files, path, bytes, signal)
      last = { catalog, cachedAt: (await lstat(path)).mtime.toISOString() }
      signal.throwIfAborted()
      fresh = catalog
      return catalogView(last, target, api)
    } catch (error) {
      const code = (error as { code?: string })?.code
      if (code === 'catalog-cache-cleanup-failed') throw error
      signal.throwIfAborted()
      const reason = code && ['catalog-signature-invalid', 'catalog-invalid', 'catalog-stale'].includes(code) ? code : 'catalog-unavailable'
      if (!last) throw installerFailure(reason)
      return catalogView(last, target, api, reason)
    }
  }
  return {
    refresh(signal: AbortSignal) {
      const result = previous.then(() => refresh(signal))
      previous = result.then(() => {}, () => {})
      return result
    },
    select(input: CatalogSelection): DistributionCatalogEntry {
      const entry = fresh?.entries.find(value => value.appId === input.appId && value.version === input.version && value.archiveDigest === input.archiveDigest &&
        value.target.os === target.os && value.target.arch === target.arch)
      if (!entry) return fail('catalog-stale')
      if (!satisfies(api, entry.applicationApi)) return fail('catalog-incompatible')
      return entry
    },
  }
}
