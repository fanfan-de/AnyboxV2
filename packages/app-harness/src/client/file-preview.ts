import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { failure, json, requestObject } from '@anybox/application-api/node'
import { decodeFileText, fileLimits } from '../core/project-files/domain.js'
import { documentType, previewAssetType } from '../core/project-files/preview-asset.js'
import type { ConnectionsPort } from './connections.js'
import { expectedConnection, requestBinding, type RequestBinding } from './connection-proxy.js'

interface Target {
  readonly connectionId: string
  readonly binding: RequestBinding
  readonly session: string
  readonly entry: string
}
interface Preview extends Target {
  readonly expires: number
  readonly timer: NodeJS.Timeout
  readonly stop: AbortController
  readonly reads: Set<Promise<Buffer>>
  /** The initial navigation consumes the exact bytes shown in the source tab. */
  initial?: Buffer
}

function previewTarget(request: IncomingMessage, connectionId: string, session: string) {
  const binding = requestBinding(request)
  if (!binding.instance || binding.productId !== 'agent' || !session || /[\\/\0]/.test(session) || session === '.' || session === '..') throw failure(400, 'invalid-input')
  return { connectionId, session, binding }
}

function contentType(entry: string, asset: string): string {
  try { return previewAssetType(entry, asset) }
  catch { throw failure(400, 'file-invalid') }
}

async function readAsset(connections: ConnectionsPort, preview: Target, path: string, signal: AbortSignal, initial?: Buffer): Promise<Buffer> {
  const { connection, token } = await connections.acquire(preview.connectionId, signal)
  expectedConnection(preview.binding, connection)
  signal.throwIfAborted()
  if (initial) return initial
  const endpoint = new URL(`${connection.endpoint}/api/v1/apps/agent/sessions/${encodeURIComponent(preview.session)}/project-files/asset`)
  endpoint.search = new URLSearchParams({ entry: preview.entry, path }).toString()
  const result = await fetch(endpoint, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
    headers: { Authorization: `Bearer ${token}`, 'X-Anybox-Instance-Id': connection.instanceId, 'X-Anybox-Product-Id': 'agent' } })
  const reader = result.body?.getReader()
  try {
    if (result.status === 401) throw failure(401, 'authentication-failed')
    if (result.headers.get('x-anybox-instance-id') !== connection.instanceId) throw failure(409, 'instance-mismatch')
    if (result.status === 404) throw failure(404, 'file-missing')
    if (result.status === 413) throw failure(413, 'file-too-large')
    if (result.status !== 200 || !reader || result.headers.get('content-type') !== contentType(preview.entry, path)) throw failure(502, 'file-unavailable')
    const chunks: Uint8Array[] = []
    let size = 0
    while (true) {
      const part = await reader.read()
      if (part.done) return Buffer.concat(chunks, size)
      size += part.value.byteLength
      if (size > fileLimits.maxSourceBytes) throw failure(413, 'file-too-large')
      chunks.push(part.value)
    }
  } finally {
    await reader?.cancel().catch(() => {})
    reader?.releaseLock()
  }
}

// The sandbox receives an opaque directory, never a connection, device token, or native path.
export function createFilePreviews(connections: ConnectionsPort, now = Date.now) {
  const grants = new Map<string, Preview>()
  const lifetime = 10 * 60_000
  const retire = (id: string, grant: Preview) => {
    grants.delete(id)
    clearTimeout(grant.timer)
    grant.stop.abort()
  }
  return {
    // Single-file reads carry no grant and never expose a navigable document on the application origin.
    async document(request: IncomingMessage, response: ServerResponse, connectionId: string, session: string, search: URLSearchParams, signal: AbortSignal) {
      const target = previewTarget(request, connectionId, session)
      const entry = search.get('path')
      if (search.size !== 1 || !entry || !documentType(entry)) throw failure(400, 'file-invalid')
      const filename = entry.split('/').at(-1)!, type = contentType(entry, filename)
      const bytes = await readAsset(connections, { ...target, entry }, filename, signal)
      signal.throwIfAborted()
      json(response, 200, { contentType: type, byteLength: bytes.byteLength, base64: bytes.toString('base64') })
    },
    async open(request: IncomingMessage, response: ServerResponse, connectionId: string, session: string, signal: AbortSignal) {
      const target = previewTarget(request, connectionId, session)
      const { path } = await requestObject(request, ['path'])
      if (typeof path !== 'string' || !/\.html?$/i.test(path)) throw failure(400, 'file-invalid')
      const filename = path.split('/').at(-1)!
      contentType(path, filename)
      const preview = { ...target, entry: path }
      const bytes = await readAsset(connections, preview, filename, signal)
      signal.throwIfAborted()
      let source: string
      try { source = decodeFileText(bytes) } catch { throw failure(400, 'file-unsupported') }
      // Bound even abandoned navigations. Normally only the descriptor remains after the first GET.
      let retained = bytes.byteLength
      for (const grant of grants.values()) retained += grant.initial?.byteLength ?? 0
      for (const [id, grant] of grants) {
        if (grants.size < 64 && retained <= 32 * 1024 * 1024) break
        retained -= grant.initial?.byteLength ?? 0
        retire(id, grant)
      }
      const previewId = randomUUID()
      const grant: Preview = { ...preview, initial: bytes, expires: now() + lifetime, stop: new AbortController(), reads: new Set(),
        timer: setTimeout(() => retire(previewId, grant), lifetime).unref() }
      grants.set(previewId, grant)
      json(response, 200, { previewId, source })
    },
    async close(request: IncomingMessage, response: ServerResponse, connectionId: string, session: string) {
      const { previewId } = await requestObject(request, ['previewId'])
      if (typeof previewId !== 'string') throw failure(400, 'invalid-input')
      const grant = grants.get(previewId), binding = requestBinding(request)
      if (grant && grant.connectionId === connectionId && grant.session === session && binding.productId === grant.binding.productId &&
          binding.instance === grant.binding.instance && binding.revision === grant.binding.revision) {
        retire(previewId, grant)
        await Promise.allSettled(grant.reads)
      }
      json(response, 200, { ok: true })
    },
    async serve(response: ServerResponse, id: string, encodedPath: string, signal: AbortSignal) {
      const grant = grants.get(id)
      if (!grant || grant.expires <= now()) throw failure(404, 'file-expired')
      if (/%2f|%5c/i.test(encodedPath)) throw failure(400, 'file-invalid')
      const path = decodeURIComponent(encodedPath), type = contentType(grant.entry, path)
      const initial = path === grant.entry.split('/').at(-1) ? grant.initial : undefined
      if (initial) grant.initial = undefined
      const read = readAsset(connections, grant, path, AbortSignal.any([signal, grant.stop.signal]), initial)
      grant.reads.add(read)
      let bytes: Uint8Array
      try { bytes = await read } finally { grant.reads.delete(read) }
      signal.throwIfAborted()
      if (grants.get(id) !== grant || grant.expires <= now()) throw failure(404, 'file-expired')
      response.setHeader('Content-Type', type)
      response.setHeader('Content-Length', bytes.byteLength)
      response.setHeader('Referrer-Policy', 'no-referrer')
      response.setHeader('Access-Control-Allow-Origin', 'null')
      response.setHeader('Content-Security-Policy', [
        'sandbox allow-scripts', "default-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'",
        "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'", "style-src 'self' 'unsafe-inline'", "connect-src 'self'",
        "img-src 'self' data: blob:", "font-src 'self' data:",
      ].join('; '))
      response.end(bytes)
    },
    clear() { for (const [id, grant] of grants) retire(id, grant) },
  }
}
