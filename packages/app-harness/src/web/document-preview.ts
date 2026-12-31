import { decodeFileText, fileLimits, validateFilePath } from '../core/project-files/domain.js'
import { documentType } from '../core/project-files/preview-asset.js'
import type { Api } from './client-types.js'
import { createImagePreview } from './image-preview.js'
import { createPdfPreview } from './pdf-preview.js'
import { renderMarkdown } from './markdown.js'
import { renderJsonPreview } from './json-preview.js'

export function documentFormat(path: string) {
  const type = documentType(path)
  switch (type) {
    case 'text/markdown': return 'markdown'
    case 'application/json': return 'json'
    case 'image/svg+xml': return 'svg'
    case 'application/pdf': return 'pdf'
    default: return type?.startsWith('image/') ? 'image' : undefined
  }
}

export type FileDocument = { readonly byteLength: number; readonly canReference: boolean } & (
  | { readonly format: 'markdown' | 'json'; readonly text: string }
  | { readonly format: 'svg'; readonly text: string; readonly url: string }
  | { readonly format: 'image'; readonly text?: never; readonly url: string }
  | { readonly format: 'pdf'; readonly text?: never; readonly bytes: Uint8Array }
)

interface DocumentResponse { readonly contentType: string; readonly byteLength: number; readonly base64: string }

/** A complete, session-bound read. The text reference API may return a truncated prefix. */
export async function readFileDocument(api: Api, sessionId: string, path: string, signal: AbortSignal): Promise<FileDocument> {
  const format = documentFormat(validateFilePath(path))
  const invalid = () => Object.assign(new Error('file-unavailable'), { status: 502, code: 'file-unavailable' })
  if (!format) throw invalid()
  const data = await api<DocumentResponse>(`/sessions/${encodeURIComponent(sessionId)}/project-files/document?path=${encodeURIComponent(path)}`, undefined, signal)
  signal.throwIfAborted()
  if (data?.contentType !== documentType(path) || !Number.isSafeInteger(data.byteLength) || data.byteLength < 0 ||
      data.byteLength > fileLimits.maxSourceBytes || typeof data.base64 !== 'string' || data.base64.length !== Math.ceil(data.byteLength / 3) * 4) throw invalid()
  const { byteLength, base64, contentType } = data
  let binary: string
  try { binary = atob(base64) } catch { throw invalid() }
  if (binary.length !== byteLength || btoa(binary) !== base64) throw invalid()
  // Only fixed image MIME types can become data URLs. No object URL with the app's origin is issued.
  if (format === 'image') return { format, byteLength, canReference: false, url: `data:${contentType};base64,${base64}` }
  const bytes = new Uint8Array(byteLength)
  for (let i = 0; i < byteLength; i++) bytes[i] = binary.charCodeAt(i)
  if (format === 'pdf') return { format, byteLength, canReference: false, bytes }
  let text: string
  try { text = decodeFileText(bytes) }
  catch { throw Object.assign(new Error('file-unsupported'), { status: 400, code: 'file-unsupported' }) }
  const source = { text, byteLength, canReference: byteLength <= fileLimits.maxBytes }
  return format === 'svg' ? { ...source, format, url: `data:${contentType};base64,${base64}` } : { ...source, format }
}

export function mountFileDocument(container: HTMLElement, path: string, value: FileDocument) {
  const document = container.ownerDocument
  switch (value.format) {
    case 'image':
    case 'svg': return createImagePreview(container, path, value.url)
    case 'pdf': return createPdfPreview(container, value.bytes)
    case 'json': container.append(renderJsonPreview(document, value.text)); break
    case 'markdown': {
      const content = renderMarkdown(value.text, [], { document, path })
      if (content.classList.contains('markdown-plain')) throw new RangeError('Markdown preview limit')
      content.tabIndex = 0; content.setAttribute('aria-label', 'Markdown 预览')
      container.append(content)
      break
    }
  }
}
