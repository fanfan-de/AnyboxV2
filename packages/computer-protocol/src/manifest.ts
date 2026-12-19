import { createHash } from 'node:crypto'
import { validateToolDescriptors } from '@anybox/tool-api'
import type { NativeComputerTool } from '@anybox/tool-api/computer'
export type { NativeComputerTool } from '@anybox/tool-api/computer'

/** A Computer owns these descriptors. Only JSON declarations cross the wire. */
export interface NativeComputerToolManifest {
  readonly schemaVersion: 2
  /** The bundled worker also accepts its exact historical contracts for pinned Sessions. */
  readonly bundledHistory?: true
  readonly revision: string
  readonly tools: readonly (NativeComputerTool & { readonly definitionHash: string })[]
}

export const nativeComputerToolLimits = Object.freeze({ maxBytes: 262_144, maxTools: 256 })
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const plain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
const identity = (value: unknown) => typeof value === 'string' && value.length <= 256 && !!value.trim() && !/[\0-\x1f\x7f]/.test(value)

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}

function build(tools: readonly NativeComputerTool[], wire: boolean, bundledHistory?: true): NativeComputerToolManifest {
  if (!Array.isArray(tools) || tools.length > nativeComputerToolLimits.maxTools ||
    Buffer.byteLength(JSON.stringify(tools)) > nativeComputerToolLimits.maxBytes) throw new TypeError('invalid Computer tool set')
  const ids = new Set(validateToolDescriptors(tools).map(tool => tool.toolId))
  const entries = tools.map((tool: NativeComputerTool) => {
    const { toolId, version, definition, dependencies, shell } = tool
    if (!plain(tool) || !identity(toolId) || !identity(version) || !plain(definition) ||
        !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(definition.name) ||
        Object.keys(definition).some(key => !['name', 'description', 'parameters'].includes(key)) ||
        Object.keys(tool).some(key => !['toolId', 'version', 'definition', 'dependencies', 'shell'].includes(key) && !(wire && key === 'definitionHash')) ||
        (shell !== undefined && shell !== 'bash' && shell !== 'pwsh') ||
        (dependencies !== undefined && (!Array.isArray(dependencies) || new Set(dependencies).size !== dependencies.length ||
          dependencies.some(id => id === toolId || !ids.has(id))))) throw new TypeError('invalid native Computer tool')
    const definitionHash = hash(definition)
    if (wire && tool.definitionHash !== definitionHash) throw new TypeError('invalid native Computer tool digest')
    return { toolId, version, definition: structuredClone(definition), definitionHash,
      ...(dependencies?.length ? { dependencies: [...dependencies].sort() } : {}), ...(shell ? { shell } : {}) }
  }).sort((a, b) => a.toolId < b.toolId ? -1 : a.toolId > b.toolId ? 1 : 0)
  const content = { schemaVersion: 2 as const, ...(bundledHistory ? { bundledHistory } : {}), tools: entries }
  const result = { ...content, revision: hash(content) }
  if (Buffer.byteLength(JSON.stringify(result)) > nativeComputerToolLimits.maxBytes) throw new TypeError('Computer tool directory too large')
  return freeze(result)
}

export function createNativeComputerToolManifest(tools: readonly NativeComputerTool[], options?: { readonly bundledHistory?: true }): NativeComputerToolManifest {
  return build(tools, false, options?.bundledHistory)
}

/** A malformed declaration invalidates the entire directory, including otherwise valid siblings. */
export function parseNativeComputerToolManifest(value: unknown): NativeComputerToolManifest | undefined {
  try {
    if (!plain(value) || value.schemaVersion !== 2 || !Array.isArray(value.tools) ||
        Object.keys(value).length !== (value.bundledHistory === true ? 4 : 3) ||
        typeof value.revision !== 'string' || value.revision.length !== 64 ||
        Buffer.byteLength(JSON.stringify(value)) > nativeComputerToolLimits.maxBytes) return undefined
    const result = build(value.tools, true, value.bundledHistory === true ? true : undefined)
    return result.revision === value.revision ? result : undefined
  } catch { return undefined }
}
