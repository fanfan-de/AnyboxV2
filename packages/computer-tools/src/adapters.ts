import type { JsonValue } from '@anybox/tool-api'
import { validateLibraryArguments } from './contracts/index.js'
import { computerToolResultSchemas, type ComputerToolResultSchema } from './contracts/results.js'

export interface FileToolRequest {
  readonly operation: 'read' | 'image' | 'write' | 'edit' | 'glob' | 'grep'
  readonly args: Readonly<Record<string, JsonValue>>
}

export type ComputerToolExecutor = 'bash' | 'processes' | 'files' | 'apply-patch'

const fileOperations = new Map<string, FileToolRequest['operation']>([
  ['read_file', 'read'], ['write_file', 'write'], ['edit_file', 'edit'], ['glob', 'glob'], ['grep', 'grep'], ['view_image', 'image'],
])
const processOperations = new Map<string, AdaptedProcessCall['operation']>([
  ['exec_command', 'execute'], ['write_stdin', 'write'],
])

export function computerToolExecutor(name: string): ComputerToolExecutor | undefined {
  if (name === 'bash') return 'bash'
  if (name === 'apply_patch') return 'apply-patch'
  if (fileOperations.has(name)) return 'files'
  if (processOperations.has(name)) return 'processes'
  return undefined
}

/** The shape of `result` for a built-in tool name, by the resource owner that produces it. */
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
  return { operation, args: validateLibraryArguments(name, raw) }
}

export type AdaptedProcessCall =
  | { readonly operation: 'execute'; readonly input: { readonly command: string; readonly workdir?: string; readonly shell?: string; readonly login?: boolean; readonly yieldTimeMs?: number; readonly maxOutputTokens?: number } }
  | { readonly operation: 'write'; readonly input: { readonly sessionId: number; readonly chars?: string; readonly yieldTimeMs?: number; readonly maxOutputTokens?: number } }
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
  return { operation, input: {
    sessionId: Number(args.session_id), ...(typeof args.chars === 'string' ? { chars: args.chars } : {}),
    ...(typeof args.yield_time_ms === 'number' ? { yieldTimeMs: args.yield_time_ms } : {}),
    ...(typeof args.max_output_tokens === 'number' ? { maxOutputTokens: args.max_output_tokens } : {}),
  } }
}
