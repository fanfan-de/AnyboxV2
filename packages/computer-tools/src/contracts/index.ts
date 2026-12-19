import type { JsonValue, ToolDescriptor } from '@anybox/tool-api'
import { equalToolJson, validateToolArguments } from '@anybox/tool-api'
import { bashToolDefinition, applyPatchToolDefinition } from './legacy.js'
export { bashToolDefinition, applyPatchToolDefinition } from './legacy.js'

export type LibraryToolName = 'exec_command' | 'write_stdin' | 'apply_patch' | 'view_image' | 'read_file' | 'write_file' | 'edit_file' | 'glob' | 'grep' | 'bash'

export interface ToolCatalogEntry extends ToolDescriptor {
  readonly name: string
  readonly category: 'command' | 'files' | 'search' | 'image' | 'plan'
  readonly dependencies: readonly string[]
  readonly selectable: boolean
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

function entry(toolId: string, name: LibraryToolName, category: ToolCatalogEntry['category'], description: string,
  parameters: Record<string, JsonValue>, dependencies: readonly string[] = []): ToolCatalogEntry {
  return { toolId, version: '2.0.0', name, category, definition: { name, description, parameters }, dependencies, selectable: true }
}

// IDs are durable Computer attachment and preference keys. Only definition.name is a callable name.
export const computerToolContracts: readonly ToolCatalogEntry[] = freeze([
  entry('codex.exec_command', 'exec_command', 'command', 'Run a command in the project or specified working directory using pipes. Returns a session_id if still running; continue it with write_stdin in the same workspace. PTY and independent background jobs are unsupported.', object({ cmd: str(), workdir: str(), shell: str(), login: bool, tty: { type: 'boolean', enum: [false] }, yield_time_ms: integer(0, 30_000), max_output_tokens: integer(1, 32_768) }, ['cmd']), ['codex.write_stdin']),
  entry('codex.write_stdin', 'write_stdin', 'command', 'Write characters to a process session belonging to this Run, or poll its incremental output. Empty chars observes without writing.', object({ session_id: integer(1, Number.MAX_SAFE_INTEGER), chars: str(), yield_time_ms: integer(0, 30_000), max_output_tokens: integer(1, 32_768) }, ['session_id']), ['codex.exec_command']),
  entry('codex.apply_patch', 'apply_patch', 'files', `${applyPatchToolDefinition.description} Supply the complete patch as patch.`, object({ patch: str() }, ['patch'])),
  entry('codex.view_image', 'view_image', 'image', 'Read a local static JPEG, PNG or WebP image. Its immutable bytes are supplied to models with image input support. PDF and animated images are unsupported.', object({ path: str(), detail: enumeration('high', 'original') }, ['path'])),
  entry('claude-code.Read', 'read_file', 'files', 'Read an ordinary UTF-8 text file using one-based offset and optional line limit, or a static JPEG, PNG or WebP image. Does not follow symbolic links. PDF and notebooks are unsupported.', fileRead),
  entry('claude-code.Write', 'write_file', 'files', 'Write an ordinary UTF-8 text file, replacing existing content through the shared serialized text writer.', fileWrite),
  entry('claude-code.Edit', 'edit_file', 'files', 'Replace an exact old_string in an ordinary UTF-8 text file. Match must be unique unless replace_all is true.', fileEdit),
  entry('claude-code.Glob', 'glob', 'search', 'Find files matching a glob beneath path or the project. Does not follow symbolic links.', fileGlob),
  entry('claude-code.Grep', 'grep', 'search', 'Search UTF-8 file content with a regular expression. Default output_mode is files_with_matches; results and context are bounded.', object({ pattern: str(), path: str(), glob: str(), output_mode: enumeration('content', 'files_with_matches', 'count'), '-A': integer(0, 100), '-B': integer(0, 100), '-C': integer(0, 100), context: integer(0, 100), '-n': bool, '-i': bool, '-o': bool, type: str(), head_limit: integer(0, 1_000), offset: integer(0), multiline: bool }, ['pattern'])),
  { toolId: 'anybox.bash', version: 'known-tools-v1', name: 'bash', category: 'command', definition: bashToolDefinition, dependencies: [], selectable: true },
])

// Explicit opt-in keeps future tools out of existing Agent defaults.
const recommendedNames: readonly LibraryToolName[] = [
  'exec_command', 'write_stdin', 'apply_patch', 'view_image', 'read_file', 'write_file', 'edit_file', 'glob', 'grep',
]
export const recommendedComputerToolIds = Object.freeze(recommendedNames.map(name =>
  computerToolContracts.find(tool => tool.name === name)!.toolId))

export function listTools(): readonly ToolCatalogEntry[] { return computerToolContracts }

// Exact former descriptors are needed to verify existing snapshots, grants and v1 worker reports.
// A historical contract is never added to a new worker directory.
function prior(current: LibraryToolName, name: string): ToolCatalogEntry {
  const tool = computerToolContracts.find(entry => entry.name === current)!
  const description = current === 'exec_command'
    ? 'Run a command in the project or specified working directory using pipes. Returns a session_id if still running; continue it with codex_write_stdin. PTY and independent background jobs are unsupported.'
    : tool.definition.description
  return { ...tool, version: '1.0.0', name, definition: { ...tool.definition, name, description }, selectable: false }
}
function retired(toolId: string, name: string, category: ToolCatalogEntry['category'], description: string,
  parameters: Record<string, JsonValue>): ToolCatalogEntry {
  return { toolId, version: '1.0.0', name, category, definition: { name, description, parameters }, dependencies: [], selectable: false }
}
const todos = (activeForm: boolean): JsonValue => ({ type: 'array', maxItems: 100, items: object({ content: str(), status: enumeration('pending', 'in_progress', 'completed'), ...(activeForm ? { activeForm: str() } : {}) }, activeForm ? ['content', 'status', 'activeForm'] : ['content', 'status']) })
export const historicalContracts: readonly ToolCatalogEntry[] = freeze([
  prior('exec_command', 'codex_exec_command'),
  prior('write_stdin', 'codex_write_stdin'),
  prior('apply_patch', 'codex_apply_patch'),
  prior('view_image', 'codex_view_image'),
  retired('codex.update_plan', 'codex_update_plan', 'plan', 'Replace the current Run plan. At most one step may be in_progress.', object({ explanation: str(), plan: { type: 'array', maxItems: 100, items: object({ step: str(), status: enumeration('pending', 'in_progress', 'completed') }, ['step', 'status']) } }, ['plan'])),
  retired('claude-code.Bash', 'claude_code_Bash', 'command', 'Run a foreground Bash command in the current project. Returns output after the process exits. Background execution is unsupported.', object({ command: str(), timeout: integer(1, 600_000), description: str(), run_in_background: { type: 'boolean', enum: [false] } }, ['command'])),
  prior('read_file', 'claude_code_Read'),
  prior('write_file', 'claude_code_Write'),
  prior('edit_file', 'claude_code_Edit'),
  prior('glob', 'claude_code_Glob'),
  prior('grep', 'claude_code_Grep'),
  retired('claude-code.TodoWrite', 'claude_code_TodoWrite', 'plan', 'Replace this Run todo list, preserving content, status and activeForm. At most one item may be in_progress.', object({ todos: todos(true) }, ['todos'])),
  retired('deepseek-harness.bash', 'deepseek_harness_bash', 'command', 'Run a foreground Bash command in workdir or the project with a description. Background execution is unsupported.', object({ description: str(), command: str(), timeoutMs: integer(1, 600_000), workdir: str(), run_in_background: { type: 'boolean', enum: [false] } }, ['description', 'command'])),
  retired('deepseek-harness.read', 'deepseek_harness_read', 'files', 'Read an ordinary UTF-8 text file with one-based offset and optional line limit. PDF, notebooks and symbolic links are unsupported.', fileRead),
  retired('deepseek-harness.read_image', 'deepseek_harness_read_image', 'image', 'Read a local static JPEG, PNG or WebP image for a model with image input support.', object({ file_path: str() }, ['file_path'])),
  retired('deepseek-harness.write', 'deepseek_harness_write', 'files', 'Write complete UTF-8 text content to a file through the shared serialized text writer.', fileWrite),
  retired('deepseek-harness.edit', 'deepseek_harness_edit', 'files', 'Replace an exact old_string with new_string, requiring a unique match unless replace_all is true.', fileEdit),
  retired('deepseek-harness.glob', 'deepseek_harness_glob', 'search', 'Find files matching pattern beneath path or the project without following symbolic links.', fileGlob),
  retired('deepseek-harness.grep', 'deepseek_harness_grep', 'search', 'Search UTF-8 file content by regular expression with an optional single positive include glob.', object({ pattern: str(), path: str(), include: str() }, ['pattern'])),
  retired('deepseek-harness.todo_write', 'deepseek_harness_todo_write', 'plan', 'Replace this Run todo list with content and status. At most one item may be in_progress.', object({ todos: todos(false) }, ['todos'])),
  { ...computerToolContracts.find(tool => tool.name === 'bash')!, selectable: false },
  { toolId: 'anybox.apply_patch', version: 'known-tools-v1', name: 'apply_patch', category: 'files', definition: applyPatchToolDefinition, dependencies: [], selectable: false },
])
export const historicalComputerTools = freeze(historicalContracts.filter(tool => tool.category !== 'plan'))

export function getToolById(toolId: string): ToolCatalogEntry | undefined {
  return computerToolContracts.find(tool => tool.toolId === toolId) ?? historicalContracts.find(tool => tool.toolId === toolId)
}
export function getToolByName(name: string): ToolCatalogEntry | undefined {
  return computerToolContracts.find(tool => tool.name === name) ?? historicalContracts.find(tool => tool.name === name)
}
// Only the nine exact renamed contracts keep their previously issued permission identity.
// Neither an arbitrary worker definition nor a replacement for a retired ID inherits a grant.
export function computerGrantDescriptor(tool: ToolDescriptor): ToolDescriptor {
  const current = computerToolContracts.find(entry => entry.toolId === tool.toolId)
  if (current?.version !== '2.0.0' || tool.version !== current.version ||
    JSON.stringify(tool.definition) !== JSON.stringify(current.definition)) return tool
  return historicalComputerTools.find(entry => entry.toolId === tool.toolId) ?? tool
}

export function matchesComputerContract(tool: ToolDescriptor): boolean {
  return [computerToolContracts, historicalContracts].some(entries => entries.some(entry =>
    entry.toolId === tool.toolId && entry.version === tool.version && equalToolJson({ ...entry.definition }, { ...tool.definition })))
}

export function validateComputerToolArguments(name: unknown, value: unknown): Readonly<Record<string, JsonValue>> {
  const tool = typeof name === 'string' && getToolByName(name)
  // Actual admission is checked against the Session declarations; old snapshots retain retired contracts.
  if (!tool) throw new TypeError('unknown computer tool')
  const args = validateToolArguments(tool.definition, value)
  for (const key of ['cmd', 'command', 'file_path', 'path', 'pattern', 'workdir', 'shell']) if (typeof args[key] === 'string' && !args[key].trim()) throw new TypeError('invalid tool arguments')
  if (typeof args.old_string === 'string' && !args.old_string.length) throw new TypeError('invalid edit match')
  if (name === 'deepseek_harness_grep' && typeof args.include === 'string' && (!args.include.length || args.include.startsWith('!') || args.include.includes(','))) throw new TypeError('invalid include glob')
  const plan = args.plan ?? args.todos
  if (Array.isArray(plan) && (plan.filter(item => item && typeof item === 'object' && !Array.isArray(item) && item.status === 'in_progress').length > 1 || plan.some(item => item && typeof item === 'object' && !Array.isArray(item) && ['content', 'step', 'activeForm'].some(key => typeof item[key] === 'string' && !String(item[key]).trim())))) throw new TypeError('invalid tool plan')
  return freeze(structuredClone(args))
}

export { validateComputerToolArguments as validateLibraryArguments }

/** Preserve the legacy Bash event metric while keeping that convention out of an Agent runtime. */
export function computerToolOutputBytes(name: string, result: JsonValue): number {
  const encoder = new TextEncoder()
  if (name === 'bash' && result && typeof result === 'object' && !Array.isArray(result)) {
    const value = result as Readonly<Record<string, JsonValue>>
    if (typeof value.stdout === 'string' && typeof value.stderr === 'string') return encoder.encode(value.stdout).byteLength + encoder.encode(value.stderr).byteLength
  }
  return encoder.encode(JSON.stringify(result)).byteLength
}
