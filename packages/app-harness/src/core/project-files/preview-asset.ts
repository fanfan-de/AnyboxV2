import { excludedPath, fileError, validateFilePath } from './domain.js'

export interface PreviewAsset { readonly bytes: Uint8Array; readonly contentType: string }

// A page can request only these static dependencies. Other documents, project configuration,
// source maps and generic text/JSON files are intentionally outside its read scope.
const dependencyTypes = new Map(Object.entries({
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', avif: 'image/avif',
  gif: 'image/gif', svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  glsl: 'text/plain; charset=utf-8', vert: 'text/plain; charset=utf-8', frag: 'text/plain; charset=utf-8',
  glb: 'model/gltf-binary', gltf: 'model/gltf+json', bin: 'application/octet-stream',
  hdr: 'image/vnd.radiance', ktx2: 'image/ktx2', wasm: 'application/wasm',
}))

function checkPath(path: string): void {
  validateFilePath(path)
  if (excludedPath(path.toLowerCase()) || /[:?#]/.test(path) ||
    path.split('/').some(part => part.startsWith('.') || /[. ]$/.test(part) ||
      /(?:^|[._-])(?:secrets?|credentials?|passwords?|private[-_]?keys?|api[-_]?keys?|tokens?|id_rsa|id_ed25519)(?:[._-]|$)/i.test(part))) {
    throw fileError('file-invalid')
  }
}

/** Both arguments are decoded paths, relative to the project and the HTML directory respectively. */
export function resolvePreviewAsset(entryPath: string, assetPath: string): { path: string; contentType: string } {
  checkPath(entryPath)
  checkPath(assetPath)
  if (!/\.html?$/i.test(entryPath)) throw fileError('file-unsupported')
  const path = validateFilePath(entryPath.slice(0, entryPath.lastIndexOf('/') + 1) + assetPath)
  if (path === entryPath) return { path, contentType: 'text/html; charset=utf-8' }
  const extension = /\.([a-z0-9]+)$/i.exec(assetPath)?.[1]
  const contentType = extension && dependencyTypes.get(extension.toLowerCase())
  if (!contentType) throw fileError('file-unsupported')
  return { path, contentType }
}

export function previewAssetType(entryPath: string, assetPath: string): string {
  return resolvePreviewAsset(entryPath, assetPath).contentType
}
