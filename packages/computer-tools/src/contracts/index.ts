import type { JsonValue, ToolDescriptor } from '@anybox/tool-api'
import { equalToolJson, validateToolArguments } from '@anybox/tool-api'

export type LibraryToolName = 'exec_command' | 'write_stdin' | 'apply_patch' | 'view_image' | 'read_file' | 'write_file' | 'edit_file' | 'glob' | 'grep' | 'bash'

export interface ToolCatalogEntry extends ToolDescriptor {
  readonly name: string
  readonly category: 'command' | 'files' | 'search' | 'image'
  readonly dependencies: readonly string[]
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}
const str = (description?: string): JsonValue => ({ type: 'string', ...(description ? { description } : {}) })
const bool: JsonValue = { type: 'boolean' }
const integer = (minimum = 0, maximum = 2_147_483_647): JsonValue => ({ type: 'integer', minimum, maximum })
const enumeration = (...values: string[]): JsonValue => ({ type: 'string', enum: values })
const object = (properties: Record<string, JsonValue>, required: readonly string[] = []): Record<string, JsonValue> => ({ type: 'object', properties, required: [...required], additionalProperties: false })
const fileRead = object({ file_path: str(), offset: integer(1), limit: integer(1, 10_000) }, ['file_path'])
const fileWrite = object({ file_path: str(), content: str() }, ['file_path', 'content'])
const fileEdit = object({ file_path: str(), old_string: str(), new_string: str(), replace_all: bool }, ['file_path', 'old_string', 'new_string'])
const fileGlob = object({ pattern: str(), path: str() }, ['pattern'])

function entry(name: LibraryToolName, category: ToolCatalogEntry['category'], description: string,
  parameters: Record<string, JsonValue>, dependencies: readonly LibraryToolName[] = []): ToolCatalogEntry {
  return { toolId: name, version: '2.0.0', name, category, definition: { name, description, parameters }, dependencies }
}

// The built-in directory uses a single functional name for selection, grants and calls.
export const computerToolContracts: readonly ToolCatalogEntry[] = freeze([
  entry('exec_command', 'command', 'Run a command in the project or specified working directory using pipes. Returns a session_id if still running; continue it with write_stdin in the same workspace. PTY and independent background jobs are unsupported.', object({ cmd: str(), workdir: str(), shell: str(), login: bool, tty: { type: 'boolean', enum: [false] }, yield_time_ms: integer(0, 30_000), max_output_tokens: integer(1, 32_768) }, ['cmd']), ['write_stdin']),
  entry('write_stdin', 'command', 'Write characters to a process session belonging to this Run, or poll its incremental output. Empty chars observes without writing.', object({ session_id: integer(1, Number.MAX_SAFE_INTEGER), chars: str(), yield_time_ms: integer(0, 30_000), max_output_tokens: integer(1, 32_768) }, ['session_id']), ['exec_command']),
  entry('apply_patch', 'files', 'Use this tool for precise UTF-8 text file edits. Use *** Begin Patch / *** End Patch with *** Add File:, *** Update File:, or *** Delete File: headers. An update may include *** Move to:. Add-file lines start with +; update hunks start with @@ (optionally followed by an exact anchor) and use space, -, and + lines for context, removal, and addition. *** End of File anchors a hunk at EOF. Context must match exactly and uniquely. Example:\n*** Begin Patch\n*** Add File: hello.txt\n+Hello\n*** End Patch\nRelative paths use the current project directory; absolute paths and parent-directory paths use the application user\'s filesystem permissions. All files are checked first, then committed in order. A failure or cancellation may leave completed changes; inspect changes and pending before retrying. Supply the complete patch as patch.', object({ patch: str() }, ['patch'])),
  entry('view_image', 'image', 'Read a local static JPEG, PNG or WebP image. Its immutable bytes are supplied to models with image input support. PDF and animated images are unsupported.', object({ path: str(), detail: enumeration('high', 'original') }, ['path'])),
  entry('read_file', 'files', 'Read an ordinary UTF-8 text file using one-based offset and optional line limit, or a static JPEG, PNG or WebP image. Does not follow symbolic links. PDF and notebooks are unsupported.', fileRead),
  entry('write_file', 'files', 'Write an ordinary UTF-8 text file, replacing existing content through the shared serialized text writer.', fileWrite),
  entry('edit_file', 'files', 'Replace an exact old_string in an ordinary UTF-8 text file. Match must be unique unless replace_all is true.', fileEdit),
  entry('glob', 'search', 'Find files matching a glob beneath path or the project. Does not follow symbolic links.', fileGlob),
  entry('grep', 'search', 'Search UTF-8 file content with a regular expression. Default output_mode is files_with_matches; results and context are bounded.', object({ pattern: str(), path: str(), glob: str(), output_mode: enumeration('content', 'files_with_matches', 'count'), '-A': integer(0, 100), '-B': integer(0, 100), '-C': integer(0, 100), context: integer(0, 100), '-n': bool, '-i': bool, '-o': bool, type: str(), head_limit: integer(0, 1_000), offset: integer(0), multiline: bool }, ['pattern'])),
  entry('bash', 'command', 'Run a Bash command in the current project directory. The command has the application user\'s filesystem and network access.', object({ command: str('Bash command to execute') }, ['command'])),
])

// Explicit opt-in keeps future tools out of existing Agent defaults.
export const recommendedComputerToolIds: readonly LibraryToolName[] = Object.freeze([
  'exec_command', 'write_stdin', 'apply_patch', 'view_image', 'read_file', 'write_file', 'edit_file', 'glob', 'grep',
])

export function listTools(): readonly ToolCatalogEntry[] { return computerToolContracts }
export function getToolById(toolId: string): ToolCatalogEntry | undefined {
  return computerToolContracts.find(tool => tool.toolId === toolId)
}
export { getToolById as getToolByName }
export const bashToolDefinition = getToolById('bash')!.definition
export const applyPatchToolDefinition = getToolById('apply_patch')!.definition

export function matchesComputerContract(tool: ToolDescriptor): boolean {
  const contract = getToolById(tool.toolId)
  return !!contract && contract.version === tool.version && equalToolJson({ ...contract.definition }, { ...tool.definition })
}

export function validateComputerToolArguments(name: unknown, value: unknown): Readonly<Record<string, JsonValue>> {
  const tool = typeof name === 'string' && getToolById(name)
  if (!tool) throw new TypeError('unknown computer tool')
  const args = validateToolArguments(tool.definition, value)
  for (const key of ['cmd', 'command', 'file_path', 'path', 'pattern', 'workdir', 'shell']) if (typeof args[key] === 'string' && !args[key].trim()) throw new TypeError('invalid tool arguments')
  if (typeof args.old_string === 'string' && !args.old_string.length) throw new TypeError('invalid edit match')
  return freeze(structuredClone(args))
}

export { validateComputerToolArguments as validateLibraryArguments }

/** Bash reports the combined byte count of its two output streams. */
export function computerToolOutputBytes(name: string, result: JsonValue): number {
  const encoder = new TextEncoder()
  if (name === 'bash' && result && typeof result === 'object' && !Array.isArray(result)) {
    const value = result as Readonly<Record<string, JsonValue>>
    if (typeof value.stdout === 'string' && typeof value.stderr === 'string') return encoder.encode(value.stdout).byteLength + encoder.encode(value.stderr).byteLength
  }
  return encoder.encode(JSON.stringify(result)).byteLength
}
