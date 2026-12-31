import type { IncomingHttpHeaders } from 'node:http'

/** A client application must opt in and authorize the opaque directory on every GET.
 * Sandboxed frames have an opaque origin, including when loading same-host modules. */
export function isSandboxAsset(method: string, path: string): boolean {
  return method === 'GET' && /^\/api\/client\/v1\/apps\/[A-Za-z0-9._-]+\/sandbox-assets\/[a-f0-9-]{36}\/.+/.test(path)
}
export function clientOriginAllowed(method: string, path: string, headers: IncomingHttpHeaders, origin: string): boolean {
  const source = headers.origin
  if (isSandboxAsset(method, path) && (source === 'null' || source === undefined)) return true
  if (source !== undefined && source !== origin) return false
  if (headers['sec-fetch-site'] !== undefined && !['same-origin', 'none'].includes(String(headers['sec-fetch-site']))) return false
  return method === 'GET' || method === 'HEAD' || source === origin
}
