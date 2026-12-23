import vm from 'node:vm'
import { isDeepStrictEqual } from 'node:util'
import type { JsonValue } from '@anybox/models'

/** First-version limits of one script call. Trusted assembly and tests may lower them. */
export const scriptLimits = Object.freeze({
  /** Initiated tool calls, including the ones refused before registration. */
  calls: 100,
  /** Cumulative wall-clock time the program occupies its thread. Startup and tool waits are excluded. */
  runMs: 10_000,
  /** From starting the script process to its ready report. */
  startMs: 30_000,
  heapMiB: 64,
  youngHeapMiB: 8,
  stackMiB: 4,
  /** One serialized argument object leaving the program. */
  argumentBytes: 1_048_576,
  /** One serialized tool result entering the program. */
  toolResultBytes: 4 * 1_048_576,
  /** The returned value together with the retained console output. */
  resultBytes: 65_536,
  logBytes: 8_192,
  /** Script processes alive at once in one Agent service; later calls queue. */
  processes: 8,
})
export type ScriptLimits = { readonly [Key in keyof typeof scriptLimits]: number }

export function resolveScriptLimits(overrides: Partial<ScriptLimits> = {}): ScriptLimits {
  const limits = { ...scriptLimits, ...overrides }
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`invalid script limit ${name}`)
  }
  return Object.freeze(limits)
}

export type ScriptErrorCode = 'script-syntax' | 'script-exception' | 'script-limit' | 'script-result-too-large' | 'script-engine-failed'
export interface ScriptError { readonly code: ScriptErrorCode; readonly message: string; readonly line?: number }

/** What the model receives. `calls` names the registered nested calls in order. */
export type ScriptOutcome = ({ readonly value: JsonValue } | { readonly error: ScriptError }) &
  { readonly logs: readonly string[]; readonly calls: readonly string[] }

/** Everything that can change what the same program text computes from the same tool results. */
export interface ScriptEngineIdentity {
  readonly ses: string
  readonly node: string
  readonly v8: string
  readonly icu: string
  readonly locale: string
  readonly timeZone: string
  readonly boot: number
}

export function sameScriptEngine(left: ScriptEngineIdentity | undefined, right: ScriptEngineIdentity | undefined): boolean {
  return left !== undefined && right !== undefined && isDeepStrictEqual(left, right)
}

const identityText = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\0-\x1f\x7f]/.test(value)

export function parseScriptEngineIdentity(value: unknown): ScriptEngineIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('invalid script engine identity')
  const { ses, node, v8, icu, locale, timeZone, boot, ...rest } = value as Record<string, unknown>
  if (Object.keys(rest).length || ![ses, node, v8, icu, locale, timeZone].every(identityText) ||
    !Number.isSafeInteger(boot) || (boot as number) < 1) throw new TypeError('invalid script engine identity')
  return Object.freeze({ ses, node, v8, icu, locale, timeZone, boot } as ScriptEngineIdentity)
}

/** The first Node.js whose permission model and bare vm contexts this engine relies on. */
export function supportedScriptRuntime(node: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(node)
  if (!match) return false
  const [major, minor] = [Number(match[1]), Number(match[2])]
  return major > 22 || major === 22 && minor >= 13
}

/** A program is the body of an async function; its first line is line 2 of the evaluated text. */
export function wrapProgram(code: string): string {
  return `(async () => {\n${code}\n})()`
}

const programLine = (text: string): number | undefined => {
  const match = /script\.js:(\d+)/.exec(text)
  const line = match ? Number(match[1]) - 1 : 0
  return line >= 1 ? line : undefined
}

/** Compile without running, so a syntax error is reported with its line and no process is started. */
export function checkProgramSyntax(code: string): Omit<ScriptError, 'code'> | undefined {
  try { new vm.Script(wrapProgram(code), { filename: 'script.js' }); return undefined }
  catch (error) {
    const name = error instanceof Error ? error.name : 'SyntaxError'
    const message = error instanceof Error ? error.message : String(error)
    const line = programLine(error instanceof Error ? String(error.stack ?? '') : '')
    return { message: `${name}: ${message}`.slice(0, 2_000), ...(line === undefined ? {} : { line }) }
  }
}

/** The description the bootstrap sends for a program that did not produce a value. */
export function describeProgramFailure(text: string): ScriptError {
  let value: { phase?: unknown; name?: unknown; message?: unknown; stack?: unknown } = {}
  try { const parsed: unknown = JSON.parse(text); if (parsed && typeof parsed === 'object') value = parsed } catch { /* An unreadable description is still a program failure. */ }
  const name = typeof value.name === 'string' && value.name ? value.name : 'Error'
  const message = typeof value.message === 'string' ? value.message : 'The program failed'
  const line = programLine(typeof value.stack === 'string' ? value.stack : '') ?? programLine(message)
  // Only a failure to evaluate the text is a syntax error; a program may throw its own SyntaxError.
  return { code: value.phase === 'evaluate' && name === 'SyntaxError' ? 'script-syntax' : 'script-exception',
    message: `${name}: ${message}`.slice(0, 2_000), ...(line === undefined ? {} : { line }) }
}

const bytes = (text: string) => Buffer.byteLength(text, 'utf8')

export interface ScriptLogs { readonly lines: readonly string[]; readonly bytes: number; readonly truncated: boolean }
export const emptyScriptLogs: ScriptLogs = Object.freeze({ lines: Object.freeze([]), bytes: 0, truncated: false })
const truncationNotice = '[console output truncated]'

/** Keep whole lines up to the limit; later output is dropped and reported once. */
export function appendScriptLog(logs: ScriptLogs, text: string, limit: number): ScriptLogs {
  if (logs.truncated) return logs
  const size = bytes(text)
  if (logs.bytes + size > limit) return { ...logs, truncated: true }
  return { lines: [...logs.lines, text], bytes: logs.bytes + size, truncated: false }
}

export function truncateScriptLogs(logs: ScriptLogs): ScriptLogs { return logs.truncated ? logs : { ...logs, truncated: true } }

export function scriptLogLines(logs: ScriptLogs): readonly string[] {
  return Object.freeze(logs.truncated ? [...logs.lines, truncationNotice] : [...logs.lines])
}

export function scriptFailure(code: ScriptErrorCode, message: string, logs: ScriptLogs, calls: readonly string[], line?: number): ScriptOutcome {
  return Object.freeze({ error: Object.freeze({ code, message, ...(line === undefined ? {} : { line }) }), logs: scriptLogLines(logs), calls: Object.freeze([...calls]) })
}

/** The program's returned JSON text becomes the value unless it and the logs exceed the result limit. */
export function scriptCompletion(valueText: string, logs: ScriptLogs, calls: readonly string[], limit: number): ScriptOutcome {
  const size = bytes(valueText) + logs.bytes
  if (size > limit) return scriptFailure('script-result-too-large', `The returned value and console output are ${size} bytes; the limit is ${limit}. Return a smaller value.`, logs, calls)
  let value: JsonValue
  try { value = JSON.parse(valueText) as JsonValue }
  catch { return scriptFailure('script-engine-failed', 'The script engine returned an unreadable value', logs, calls) }
  return Object.freeze({ value, logs: scriptLogLines(logs), calls: Object.freeze([...calls]) })
}

/** V8 aborts the whole process on some allocations; its fatal report names the cause. */
export function exhaustedMemory(stderr: string): boolean {
  return /out of memory|Reached heap limit|CALL_AND_RETRY_LAST|invalid (table|array) (size|length)|invalid size error/i.test(stderr)
}

/** Refused before any operation is registered. The program can catch it. */
export class ScriptCallRejection extends Error {
  constructor(message: string) { super(message); this.name = 'ScriptCallRejection' }
}
