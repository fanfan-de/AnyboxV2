import { createWorkerToolset } from '@anybox/computer-runtime'
import { resolveRuntimeDirectory } from '../platform/runtime-path.js'
import { createHash } from 'node:crypto'
import { historicalComputerTools } from '@anybox/computer-tools/contracts'
import { computerToolExecutor, type ComputerToolExecutor } from '@anybox/computer-tools/adapters'
import { parseNativeComputerToolManifest, type NativeComputerToolManifest } from '@anybox/computer-protocol'
export { createNativeComputerToolManifest, type NativeComputerTool, type NativeComputerToolManifest } from '@anybox/computer-protocol'

export type ComputerToolManifest = LegacyComputerToolManifest | NativeComputerToolManifest

/** Default distribution only. A worker may instead provide its own complete directory (including none). */
export function defaultComputerToolManifest(): NativeComputerToolManifest {
  return createWorkerToolset(undefined, { runtimeDirectory: resolveRuntimeDirectory() }).toolManifest
}

export { computerToolExecutor, type ComputerToolExecutor }

export interface ComputerToolContract {
  readonly toolId: string
  readonly version: string
  readonly definitionHash: string
  readonly executor: ComputerToolExecutor
}

const constraints = Object.freeze({
  terminal: 'pipes' as const,
  independentBackgroundJobs: false as const,
  filesystemSandbox: false as const,
  textEncoding: 'utf-8' as const,
  imageMediaTypes: Object.freeze(['image/jpeg', 'image/png', 'image/webp'] as const),
})

/** Reports contract implementation, not permissions, installed dependencies or readiness. */
export interface LegacyComputerToolManifest {
  readonly schemaVersion: 1
  readonly revision: string
  readonly tools: readonly ComputerToolContract[]
  readonly constraints: typeof constraints
}

export const computerToolManifestLimits = Object.freeze({ maxTools: 256, maxBytes: 16_384 })

const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
// V1 contained digests only. Keep the original definitions and names for validating those reports.
const contracts = new Map(historicalComputerTools.flatMap(tool => {
  const executor = computerToolExecutor(tool.definition.name)
  return executor ? [[tool.toolId, Object.freeze({ toolId: tool.toolId, version: tool.version,
    definitionHash: hash(tool.definition), executor })] as const] : []
}))

/** A tool set has a stable revision regardless of caller or object key order. */
export function createComputerToolManifest(toolIds: readonly string[] = [...contracts.keys()]): LegacyComputerToolManifest {
  if (!Array.isArray(toolIds) || toolIds.length > computerToolManifestLimits.maxTools || new Set(toolIds).size !== toolIds.length) {
    throw new TypeError('invalid Computer tool set')
  }
  const tools = Object.freeze(toolIds.map(toolId => {
    const tool = contracts.get(toolId)
    if (!tool) throw new TypeError('unsupported Computer tool')
    return tool
  }).sort((left, right) => left.toolId < right.toolId ? -1 : left.toolId > right.toolId ? 1 : 0))
  const content = { schemaVersion: 1 as const, tools, constraints }
  return Object.freeze({ schemaVersion: 1, revision: hash(content), tools, constraints })
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : undefined
}
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

/** V2 carries complete declarations. Only legacy v1 reports need the historical built-in catalog. */
export function parseComputerToolManifest(value: unknown): ComputerToolManifest | undefined {
  try {
    const input = record(value)
    if (input?.schemaVersion === 2) return parseNativeComputerToolManifest(input)
    if (!input || !exactKeys(input, ['schemaVersion', 'revision', 'tools', 'constraints']) || input.schemaVersion !== 1 ||
      typeof input.revision !== 'string' || !/^[0-9a-f]{64}$/.test(input.revision) || !Array.isArray(input.tools) ||
      input.tools.length > computerToolManifestLimits.maxTools) return undefined
    const reportedConstraints = record(input.constraints)
    const imageMediaTypes = reportedConstraints?.imageMediaTypes
    if (!reportedConstraints || !exactKeys(reportedConstraints, Object.keys(constraints)) ||
      reportedConstraints.terminal !== constraints.terminal || reportedConstraints.independentBackgroundJobs !== false ||
      reportedConstraints.filesystemSandbox !== false || reportedConstraints.textEncoding !== constraints.textEncoding ||
      !Array.isArray(imageMediaTypes) || imageMediaTypes.length !== constraints.imageMediaTypes.length ||
      !constraints.imageMediaTypes.every((mediaType, index) => imageMediaTypes[index] === mediaType)) return undefined
    const ids: string[] = []
    for (const candidate of input.tools) {
      const tool = record(candidate)
      if (!tool || !exactKeys(tool, ['toolId', 'version', 'definitionHash', 'executor']) || typeof tool.toolId !== 'string') return undefined
      const trusted = contracts.get(tool.toolId)
      if (!trusted || tool.version !== trusted.version || tool.definitionHash !== trusted.definitionHash || tool.executor !== trusted.executor) return undefined
      ids.push(tool.toolId)
    }
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > computerToolManifestLimits.maxBytes) return undefined
    const manifest = createComputerToolManifest(ids)
    return input.revision === manifest.revision ? manifest : undefined
  } catch { return undefined }
}
