import type { JsonValue } from '@anybox/tool-api'
import { validateLibraryArguments } from './contracts/index.js'
import { computerToolResultSchemas, type ComputerToolResultSchema } from './contracts/results.js'

export interface FileToolRequest {
  readonly operation: 'read' | 'image' | 'write' | 'edit' | 'glob' | 'grep'
  readonly args: Readonly<Record<string, JsonValue>>
  readonly absolutePaths: boolean
  readonly detectImages: boolean
  readonly allowComplexGlob: boolean
}

export type ComputerToolExecutor = 'bash' | 'processes' | 'files' | 'apply-patch'

// Historical calls reach the same resource owners only after the worker has checked the exact declaration.
const fileOperations = new Map<string, FileToolRequest['operation']>([
  ['read_file', 'read'], ['write_file', 'write'], ['edit_file', 'edit'], ['glob', 'glob'], ['grep', 'grep'], ['view_image', 'image'],
  ['codex_view_image', 'image'], ['claude_code_Read', 'read'], ['claude_code_Write', 'write'], ['claude_code_Edit', 'edit'],
  ['claude_code_Glob', 'glob'], ['claude_code_Grep', 'grep'], ['deepseek_harness_read', 'read'], ['deepseek_harness_read_image', 'image'],
  ['deepseek_harness_write', 'write'], ['deepseek_harness_edit', 'edit'], ['deepseek_harness_glob', 'glob'], ['deepseek_harness_grep', 'grep'],
])
const processOperations = new Map<string, AdaptedProcessCall['operation']>([
  ['exec_command', 'execute'], ['write_stdin', 'write'], ['codex_exec_command', 'execute'], ['codex_write_stdin', 'write'],
  ['claude_code_Bash', 'foreground'], ['deepseek_harness_bash', 'foreground'],
])

/** Dispatch and the legacy worker report must agree on the resource owner. */
export function computerToolExecutor(name: string): ComputerToolExecutor | undefined {
  if (name === 'bash') return 'bash'
  if (name === 'apply_patch' || name === 'codex_apply_patch') return 'apply-patch'
  if (fileOperations.has(name)) return 'files'
  if (processOperations.has(name)) return 'processes'
  return undefined
}

/** The shape of `result` for a current or historical tool name, by the resource owner that produces it. */
export function computerToolResultSchema(name: string): ComputerToolResultSchema | undefined {
  const executor = computerToolExecutor(name)
  if (executor === 'bash') return computerToolResultSchemas.bash
  if (executor === 'apply-patch') return computerToolResultSchemas.patch
  if (executor === 'processes') return computerToolResultSchemas.process
  const operation = fileOperations.get(name)
  if (!operation) return undefined
  return operation === 'write' || operation === 'edit' ? computerToolResultSchemas.mutation : computerToolResultSchemas[operation]
}

export function adaptFileToolCall(name: string, raw: unknown): FileToolRequest {
  const operation = fileOperations.get(name)
  if (!operation) throw new TypeError('unsupported file tool')
  const args = validateLibraryArguments(name, raw)
  const absolutePaths = operation !== 'image' && !name.startsWith('deepseek_harness_')
  const normalized: Record<string, JsonValue> = { ...args }
  if (operation === 'image' && args.path !== undefined) normalized.file_path = args.path
  if (operation === 'grep') {
    const filter = absolutePaths ? args.glob : args.include
    delete normalized.include
    if (filter !== undefined) normalized.glob = filter
    normalized.output_mode = absolutePaths ? args.output_mode ?? 'files_with_matches' : 'content'
    normalized.head_limit = args.head_limit ?? (absolutePaths ? 100 : 250)
    normalized.only_matching = absolutePaths && args['-o'] === true
  }
  return { operation, args: normalized, absolutePaths, detectImages: absolutePaths && operation === 'read', allowComplexGlob: absolutePaths }
}
export type AdaptedProcessCall =
  | { readonly operation: 'execute'; readonly input: { readonly command: string; readonly workdir?: string; readonly shell?: string; readonly login?: boolean; readonly yieldTimeMs?: number; readonly maxOutputTokens?: number } }
  | { readonly operation: 'write'; readonly input: { readonly sessionId: number; readonly chars?: string; readonly yieldTimeMs?: number; readonly maxOutputTokens?: number } }
  | { readonly operation: 'foreground'; readonly input: { readonly command: string; readonly timeoutMs?: number; readonly workdir?: string } }
export function adaptProcessToolCall(name: string, raw: unknown): AdaptedProcessCall {
  const operation = processOperations.get(name)
  if (!operation) throw new TypeError('unsupported process tool')
  const args = validateLibraryArguments(name, raw)
  if (operation === 'execute') return { operation, input: {
    command: String(args.cmd), ...(typeof args.workdir === 'string' ? { workdir: args.workdir } : {}),
    ...(typeof args.shell === 'string' ? { shell: args.shell } : {}), ...(typeof args.login === 'boolean' ? { login: args.login } : {}),
    ...(typeof args.yield_time_ms === 'number' ? { yieldTimeMs: args.yield_time_ms } : {}),
    ...(typeof args.max_output_tokens === 'number' ? { maxOutputTokens: args.max_output_tokens } : {}),
  } }
  if (operation === 'write') return { operation, input: {
    sessionId: Number(args.session_id), ...(typeof args.chars === 'string' ? { chars: args.chars } : {}),
    ...(typeof args.yield_time_ms === 'number' ? { yieldTimeMs: args.yield_time_ms } : {}),
    ...(typeof args.max_output_tokens === 'number' ? { maxOutputTokens: args.max_output_tokens } : {}),
  } }
  return { operation, input: { command: String(args.command),
    ...(typeof (args.timeout ?? args.timeoutMs) === 'number' ? { timeoutMs: Number(args.timeout ?? args.timeoutMs) } : {}),
    ...(typeof args.workdir === 'string' ? { workdir: args.workdir } : {}),
  } }
}
