import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { JsonValue, ToolCall, ToolEnvironmentResult } from '@anybox/tool-api'
import type { ComputerWorkerTool, NativeComputerInput } from '@anybox/tool-api/computer'
import { spawnManagedProcess } from '@anybox/computer-tools/platform/process-runtime'
import { toolEnvironment, type ShellRuntimeOptions } from '@anybox/computer-tools/platform/shell'

export interface PlatformProvider {
  readonly platform: 'darwin' | 'linux' | 'win32'
  readonly defaultShell: 'bash' | 'pwsh'
  resolve(options?: ShellRuntimeOptions): {
    accepts(toolId: string): boolean
    readonly tools: readonly ComputerWorkerTool[]
  }
}

export function acceptsWithShell(shell: PlatformProvider['defaultShell'] | undefined) {
  return (toolId: string): boolean => {
    if (toolId === 'codex.exec_command' || toolId === 'codex.write_stdin') return !!shell
    if (['anybox.bash', 'claude-code.Bash', 'deepseek-harness.bash'].includes(toolId)) return shell === 'bash'
    return true
  }
}

export function availableFile(path: string, mode: number = constants.X_OK): boolean {
  try {
    accessSync(path, mode)
    return statSync(path).isFile()
  } catch { return false }
}

type Observation = ToolCall<ToolEnvironmentResult>
const maxBytes = 256 * 1024

/** A file read owns its handle until settlement, even if the caller has cancelled. */
export function readOnly(input: NativeComputerInput, read: (signal: AbortSignal) => Promise<JsonValue>): Observation {
  const controller = new AbortController()
  const signal = AbortSignal.any([input.signal, controller.signal])
  const result = Promise.resolve().then(async () => {
    signal.throwIfAborted()
    const value = await read(signal)
    signal.throwIfAborted()
    return { result: value }
  })
  const done = result.then(() => {}, error => {
    if (error?.category === 'cleanup-failure') throw error
  })
  return { result, done, cancel: reason => controller.abort(reason) }
}

/** Only fixed local utilities are called. Their output and lifetime are bounded independently. */
export function runProgram(input: NativeComputerInput, executable: string, args: readonly string[],
  parse: (stdout: string) => JsonValue, extra: Readonly<Record<string, string>> = {}): Observation {
  input.signal.throwIfAborted()
  if (!isAbsolute(executable) || Object.keys(extra).some(key => !/^ANYBOX_TOOL_[A-Z_]+$/.test(key))) throw new TypeError('invalid system query')
  const proc = spawnManagedProcess({ cwd: input.workspacePath, executable, args,
    env: { ...toolEnvironment(), LC_ALL: 'C', ...extra }, stdin: 'ignore', maxBufferedOutputBytes: maxBytes })
  const chunks: Buffer[] = []
  let bytes = 0, reason: 'timeout' | 'cancelled' | 'unavailable' | undefined
  const terminate = (category: NonNullable<typeof reason>) => {
    if (reason) return
    reason = category
    proc.terminate()
  }
  const cancel = () => terminate('cancelled')
  input.signal.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => terminate('timeout'), 15_000)
  proc.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.length
    if (bytes > maxBytes) terminate('unavailable')
    else chunks.push(chunk)
  })
  // Diagnostics can contain private paths or values. They are never sent to the model.
  proc.stderr.resume()
  const done = proc.done.finally(() => {
    clearTimeout(timer)
    input.signal.removeEventListener('abort', cancel)
  })
  const result = Promise.all([proc.exited, done]).then(([exit]) => {
    if (reason || exit.exitCode !== 0 || proc.outputTruncated) {
      throw Object.assign(new Error('System query failed'), { category: reason ?? 'unavailable' })
    }
    return { result: parse(Buffer.concat(chunks).toString('utf8')) }
  })
  return { result, done, cancel }
}
