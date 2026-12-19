import { createNativeComputerToolManifest, type NativeComputerTool } from '@anybox/computer-protocol'
import { listTools } from '@anybox/computer-tools/contracts'
import type { ShellRuntimeOptions } from '@anybox/computer-tools/platform/shell'
import { createNativeComputerTools, type ComputerWorkerTool } from '@anybox/tool-api/computer'
import { provider } from './provider.js'

export const workerPlatform = provider.platform
if (workerPlatform !== process.platform) throw new Error('Computer Worker was built for another operating system')

/** Take one capability snapshot for both dispatch and discovery. An explicit directory replaces every default. */
export function createWorkerToolset(custom?: readonly ComputerWorkerTool[], options?: ShellRuntimeOptions) {
  const selected = custom === undefined ? provider.resolve(options) : undefined
  const native = createNativeComputerTools(selected?.tools ?? custom ?? [])
  const shared = selected ? listTools().filter(tool => selected.accepts(tool.toolId))
    .map(({ toolId, version, definition, dependencies }): NativeComputerTool => ({
      toolId, version, definition, dependencies,
      ...(toolId === 'codex.exec_command' ? { shell: provider.defaultShell } : {}),
    })) : []
  const toolManifest = createNativeComputerToolManifest([...shared, ...native.descriptors])
  return { bundled: selected !== undefined, native, toolManifest }
}
