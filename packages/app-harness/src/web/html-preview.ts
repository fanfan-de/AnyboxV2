import type { Api } from './client-types.js'
import type { SessionRef } from './workspace-layout.js'
import { validateFilePath } from '../core/project-files/domain.js'

/** Only the selected session's gateway can issue a preview. Never navigate to a server-supplied URL. */
export async function openHtmlPreview(api: Api, ref: SessionRef, path: string, query: string, signal: AbortSignal) {
  const filename = validateFilePath(path).split('/').at(-1)!
  if (!/\.html?$/i.test(filename) || query && !/^[?#][^\x00-\x1f\x7f]*$/.test(query)) throw new Error('invalid-preview')
  const base = `/sessions/${encodeURIComponent(ref.sessionId)}/project-files/html`
  const { previewId, source } = await api<{ previewId: string; source: string }>(
    base, { path }, signal)
  if (typeof previewId !== 'string' || !/^[a-f0-9-]{36}$/.test(previewId) || typeof source !== 'string') throw new Error('invalid-preview')
  const close = async () => { await api(`${base}/close`, { previewId }) }
  return { close, url: `/api/client/v1/apps/agent/sandbox-assets/${previewId}/${encodeURIComponent(filename)}${query}`, source }
}
