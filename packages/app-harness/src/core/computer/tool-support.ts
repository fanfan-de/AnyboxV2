import { createWorkerToolset } from '@anybox/computer-runtime'
import type { NativeComputerToolManifest } from '@anybox/computer-protocol'
import { resolveRuntimeDirectory } from '../platform/runtime-path.js'

export { createNativeComputerToolManifest, parseNativeComputerToolManifest as parseComputerToolManifest,
  type NativeComputerTool, type NativeComputerToolManifest, type NativeComputerToolManifest as ComputerToolManifest } from '@anybox/computer-protocol'
export { computerToolExecutor, type ComputerToolExecutor } from '@anybox/computer-tools/adapters'

/** Default distribution only. A worker may instead provide its own complete directory (including none). */
export function defaultComputerToolManifest(): NativeComputerToolManifest {
  return createWorkerToolset(undefined, { runtimeDirectory: resolveRuntimeDirectory() }).toolManifest
}
