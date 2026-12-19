import { isDeepStrictEqual } from 'node:util'
import { createNativeComputerToolManifest, type NativeComputerTool, type NativeComputerToolManifest } from '@anybox/computer-protocol'
import { historicalComputerTools, listTools, type ToolCatalogEntry } from '@anybox/computer-tools/contracts'
import type { ShellRuntimeOptions } from '@anybox/computer-tools/platform/shell'
import { createNativeComputerTools, type ComputerWorkerTool } from '@anybox/tool-api/computer'
import { provider } from './provider.js'

export const workerPlatform = provider.platform
if (workerPlatform !== process.platform) throw new Error('Computer Worker was built for another operating system')

// These retired IDs no longer have a directory entry. The mapping checks execution support only:
// the original ID, version and definition still govern admission, grants and dispatch.
const supportedBy = new Map([
  ['anybox.apply_patch', 'codex.apply_patch'], ['claude-code.Bash', 'anybox.bash'], ['deepseek-harness.bash', 'anybox.bash'],
  ['deepseek-harness.read', 'claude-code.Read'], ['deepseek-harness.read_image', 'codex.view_image'],
  ['deepseek-harness.write', 'claude-code.Write'], ['deepseek-harness.edit', 'claude-code.Edit'],
  ['deepseek-harness.glob', 'claude-code.Glob'], ['deepseek-harness.grep', 'claude-code.Grep'],
])

/** Recover the historical contracts supported by this exact bundled directory, including its shell availability. */
export function bundledHistoricalTools(manifest: NativeComputerToolManifest): readonly ToolCatalogEntry[] {
  if (manifest.bundledHistory !== true) return []
  const reported = new Map(manifest.tools.map(tool => [tool.toolId, tool]))
  const available = new Set(listTools().filter(tool => {
    const current = reported.get(tool.toolId)
    return current?.version === tool.version && isDeepStrictEqual(current.definition, tool.definition) &&
      isDeepStrictEqual(current.dependencies ?? [], tool.dependencies)
  }).map(tool => tool.toolId))
  return Object.freeze(historicalComputerTools.filter(tool =>
    available.has(supportedBy.get(tool.toolId) ?? tool.toolId) && tool.dependencies.every(id => available.has(id))))
}

/** Take one capability snapshot for both dispatch and discovery. An explicit directory replaces every default. */
export function createWorkerToolset(custom?: readonly ComputerWorkerTool[], options?: ShellRuntimeOptions) {
  const selected = custom === undefined ? provider.resolve(options) : undefined
  const native = createNativeComputerTools(selected?.tools ?? custom ?? [])
  const shared = selected ? listTools().filter(tool => selected.accepts(tool.toolId))
    .map(({ toolId, version, definition, dependencies }): NativeComputerTool => ({
      toolId, version, definition, dependencies,
      ...(toolId === 'codex.exec_command' ? { shell: provider.defaultShell } : {}),
    })) : []
  const toolManifest = createNativeComputerToolManifest([...shared, ...native.descriptors], selected ? { bundledHistory: true } : undefined)
  return { bundled: selected !== undefined, native, toolManifest, historicalTools: bundledHistoricalTools(toolManifest) }
}
