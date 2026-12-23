import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import type { JsonValue } from '@anybox/models'
import { ScriptCallRejection, checkProgramSyntax, describeProgramFailure, emptyScriptLogs, exhaustedMemory, appendScriptLog, parseScriptEngineIdentity,
  resolveScriptLimits, sameScriptEngine, scriptCompletion, scriptFailure, supportedScriptRuntime, truncateScriptLogs } from './domain.js'
import type { ScriptEngineIdentity, ScriptLimits, ScriptOutcome } from './domain.js'
import { scriptBootVersion, scriptGlobals, scriptProcessSource, scriptRuntimeProbe, scriptThreadSource } from './engine-code.js'

/** An independent Node.js. Electron itself is never used as one. */
export interface ScriptRuntime { readonly executable: string; readonly prefixArgs: readonly string[] }

export interface ScriptRunInput {
  readonly code: string
  /** Exposed to the program as `tools.<name>`. */
  readonly tools: readonly string[]
  /**
   * Invoked for one call at a time, in the order the program initiated them. A ScriptCallRejection is thrown
   * inside the program; any other rejection ends the script and becomes the rejection of `result`.
   */
  call(name: string, args: JsonValue): Promise<JsonValue>
  readonly signal?: AbortSignal
}

export interface ScriptRun {
  /** Settles once the program has ended and the call it had handed to the host has settled. */
  readonly result: Promise<ScriptOutcome>
  cancel(): void
  /** Settles only after the script process has actually exited. */
  readonly done: Promise<void>
}

export interface ScriptEngine {
  run(input: ScriptRunInput): ScriptRun
  /** Script processes that have not been observed to exit. */
  processes(): number
  /** Refuses new scripts, ends every script process and waits for each actual exit. */
  close(): Promise<void>
}

export interface ScriptEngineOptions {
  readonly runtime: ScriptRuntime
  /** Text of the isolation library, evaluated inside the bare context of every script process. */
  readonly sesSource: string
  readonly identity: ScriptEngineIdentity
  readonly limits?: Partial<ScriptLimits>
  /** Host-side diagnostics only; never part of a result. */
  readonly report?: (event: 'identity-changed' | 'engine-failed', detail: Readonly<Record<string, unknown>>) => void
}

// A script process inherits nothing from the service. Windows cannot start Node.js without SystemRoot.
const processEnvironment = (): NodeJS.ProcessEnv =>
  process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}

const cancelledError = () => Object.assign(new Error('script call was cancelled'), { category: 'cancelled' as const })
const closingError = () => new Error('script engine is closing')
const byteLength = (text: string) => Buffer.byteLength(text, 'utf8')

/** Start the runtime once, without the library, to learn what a program would observe. */
export function probeScriptRuntime(runtime: ScriptRuntime, sesVersion: string, signal?: AbortSignal): Promise<ScriptEngineIdentity | undefined> {
  return new Promise(resolve => {
    try {
      execFile(runtime.executable, [...runtime.prefixArgs, '-p', scriptRuntimeProbe],
        { env: processEnvironment(), timeout: 15_000, windowsHide: true, maxBuffer: 65_536, encoding: 'utf8', ...(signal ? { signal } : {}) },
        (error, stdout) => {
          if (error) { resolve(undefined); return }
          try {
            const identity = parseScriptEngineIdentity({ ...JSON.parse(stdout) as object, ses: sesVersion, boot: scriptBootVersion })
            resolve(supportedScriptRuntime(identity.node) ? identity : undefined)
          } catch { resolve(undefined) }
        })
    } catch { resolve(undefined) }
  })
}

export function createScriptEngine(options: ScriptEngineOptions): ScriptEngine {
  const limits = resolveScriptLimits(options.limits)
  const { runtime, sesSource, identity } = options
  const owners = new Set<{ readonly done: Promise<void>; stop(error: unknown): void }>()
  const waiting: (() => void)[] = []
  let alive = 0, accepting = true

  function run(input: ScriptRunInput): ScriptRun {
    if (typeof input.code !== 'string' || !Array.isArray(input.tools) || input.tools.some(name => typeof name !== 'string') || typeof input.call !== 'function') {
      throw new TypeError('invalid script run')
    }
    if (!accepting) return { result: Promise.reject(closingError()), done: Promise.resolve(), cancel() {} }
    if (input.signal?.aborted) return { result: Promise.reject(cancelledError()), done: Promise.resolve(), cancel() {} }
    const invalid = checkProgramSyntax(input.code)
    if (invalid) {
      return { result: Promise.resolve(scriptFailure('script-syntax', invalid.message, emptyScriptLogs, [], invalid.line)), done: Promise.resolve(), cancel() {} }
    }

    const names = Object.freeze([...new Set(input.tools)])
    const calls: string[] = []
    const queue: { readonly id: number; readonly name: string; readonly args: JsonValue }[] = []
    let logs = emptyScriptLogs
    let child: ChildProcess | undefined
    // The program's fate is decided once; the result settles only after the in-flight host call does.
    let ended = false, conclude: (() => ScriptOutcome) | undefined, fatal: { readonly error: unknown } | undefined
    let inflight: Promise<void> | undefined
    let received = 0, awaitingIdle = 0, spentMs = 0, segmentStart: number | undefined
    let watchdog: NodeJS.Timeout | undefined, startTimer: NodeJS.Timeout | undefined
    // `gone`: the exit of the script process was observed. `drained`: its error output was read to the end.
    let started = false, ready = false, killed = false, gone = false, drained = false, exited = false, stderr = ''
    let resolveResult!: (value: ScriptOutcome) => void, rejectResult!: (error: unknown) => void
    const result = new Promise<ScriptOutcome>((resolve, reject) => { resolveResult = resolve; rejectResult = reject })
    let resolveDone!: () => void, rejectDone!: (error: unknown) => void
    const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject })
    void result.catch(() => {})
    void done.catch(() => {})

    const failure = (code: Parameters<typeof scriptFailure>[0], message: string, line?: number) => () => scriptFailure(code, message, logs, calls, line)
    const engineFailed = (reason: string, detail: Readonly<Record<string, unknown>> = {}) => {
      options.report?.('engine-failed', { reason, ...detail })
      return failure('script-engine-failed', 'The script engine failed to run this program. Call the tools directly instead.')
    }
    const kill = () => {
      if (!child || killed || gone) return
      killed = true
      // Either one ends the process: the signal, or the closed channel its main thread watches.
      try { child.kill('SIGKILL') } catch { /* The exit event is the only proof either way. */ }
      try { if (child.connected) child.disconnect() } catch { /* Already closed. */ }
    }
    const settle = async () => {
      await inflight
      if (fatal) rejectResult(fatal.error)
      else resolveResult(conclude!())
    }
    const end = (next: (() => ScriptOutcome) | { readonly error: unknown }) => {
      if (ended) return
      ended = true
      clearTimeout(watchdog); clearTimeout(startTimer)
      input.signal?.removeEventListener('abort', onAbort)
      queue.length = 0
      if (typeof next === 'function') conclude = next; else fatal = next
      kill()
      if (!started) leave()
      observe()
      void settle()
    }
    const onAbort = () => end({ error: cancelledError() })

    const arm = () => {
      segmentStart = performance.now()
      clearTimeout(watchdog)
      watchdog = setTimeout(() => end(failure('script-limit', `The program used more than ${limits.runMs} ms of execution time`)), Math.max(1, limits.runMs - spentMs))
    }
    const disarm = () => {
      if (segmentStart !== undefined) { spentMs += performance.now() - segmentStart; segmentStart = undefined }
      clearTimeout(watchdog)
    }
    const send = (message: Readonly<Record<string, unknown>>) => {
      if (ended || !child) return
      if (awaitingIdle++ === 0) arm()
      // A failed send is followed by the exit of the process, which decides the outcome.
      try { child.send(message, () => {}) } catch { /* The channel is already closed. */ }
    }
    const pump = () => {
      if (ended || inflight || !queue.length) return
      const entry = queue.shift()!
      calls.push(entry.name)
      inflight = (async () => {
        let ok = false, text: string
        try {
          const value = await input.call(entry.name, entry.args)
          const serialized = JSON.stringify(value === undefined ? null : value)
          if (byteLength(serialized) > limits.toolResultBytes) {
            text = `The result of ${entry.name} is larger than ${limits.toolResultBytes} bytes, the most a program can receive. Narrow the request.`
          } else { ok = true; text = serialized }
        } catch (error) {
          if (!(error instanceof ScriptCallRejection)) {
            // An infrastructure failure outranks anything the program concluded meanwhile.
            fatal ??= { error }
            end(fatal)
            return
          }
          calls.pop()
          text = error.message
        }
        inflight = undefined
        send({ type: 'settle', id: entry.id, ok, text })
        pump()
      })()
    }

    const onMessage = (raw: unknown) => {
      if (ended || !raw || typeof raw !== 'object') return
      const message = raw as Readonly<Record<string, unknown>>
      switch (message.type) {
        case 'ready': {
          if (ready) return
          ready = true
          clearTimeout(startTimer)
          let actual: ScriptEngineIdentity | undefined
          try {
            actual = parseScriptEngineIdentity({ ...identity, node: message.node, v8: message.v8, icu: message.icu, locale: message.locale, timeZone: message.timeZone })
          } catch { /* Reported as a changed runtime below. */ }
          if (!sameScriptEngine(actual, identity)) {
            options.report?.('identity-changed', { expected: identity, actual: actual ?? null })
            end(engineFailed('the script runtime is not the one that was probed'))
            return
          }
          send({ type: 'run', code: input.code })
          return
        }
        case 'idle':
          if (awaitingIdle > 0 && --awaitingIdle === 0) {
            disarm()
            if (!inflight && !queue.length) end(failure('script-limit', 'The program stopped without finishing: it awaits something that can never settle'))
          }
          return
        case 'log':
          if (typeof message.text === 'string') logs = appendScriptLog(logs, message.text, limits.logBytes)
          return
        case 'log-overflow': logs = truncateScriptLogs(logs); return
        case 'call': {
          const { id, name, text } = message
          if (typeof id !== 'number' || !Number.isSafeInteger(id) || typeof name !== 'string' || !names.includes(name) || typeof text !== 'string') {
            end(engineFailed('invalid tool call message'))
            return
          }
          if (++received > limits.calls) { end(failure('script-limit', `The program made more than ${limits.calls} tool calls`)); return }
          let args: JsonValue
          try { args = JSON.parse(text) as JsonValue } catch { end(engineFailed('unreadable tool arguments')); return }
          queue.push({ id, name, args })
          pump()
          return
        }
        case 'done': {
          disarm()
          if (message.ok === true && typeof message.large === 'number') {
            end(failure('script-result-too-large', `The returned value is larger than ${limits.resultBytes} bytes. Return a smaller value.`))
          } else if (typeof message.text !== 'string') end(engineFailed('invalid completion message'))
          else if (message.ok === true) { const text = message.text; end(() => scriptCompletion(text, logs, calls, limits.resultBytes)) }
          else { const error = describeProgramFailure(message.text); end(failure(error.code, error.message, error.line)) }
          return
        }
        case 'thread-error':
          if (message.code === 'ERR_WORKER_OUT_OF_MEMORY') end(failure('script-limit', `The program used more memory than its ${limits.heapMiB} MiB limit`))
          else end(engineFailed('the script thread failed', { code: message.code, message: message.message }))
          return
        case 'thread-exit': end(engineFailed('the script thread exited')); return
        default: return
      }
    }

    const owner = { done, stop: (error: unknown) => end({ error }) }
    // Runs when the process exits, when its error output ends and when the outcome is decided.
    const observe = () => {
      if (!gone || exited) return
      if (!ended) {
        // An exit nobody asked for is explained by what the process wrote last.
        if (!drained) return
        if (exhaustedMemory(stderr)) end(failure('script-limit', `The program used more memory than its ${limits.heapMiB} MiB limit`))
        else end(engineFailed('the script process exited', { exitCode: child?.exitCode ?? null, signal: child?.signalCode ?? null, stderr: stderr.slice(-2_000) }))
      }
      exit()
    }
    const exit = () => {
      if (exited) return
      exited = true
      alive--
      owners.delete(owner)
      resolveDone()
      waiting.shift()?.()
    }
    const leave = () => {
      // Cancelled while queued for a process slot: nothing was started.
      const index = waiting.indexOf(start)
      if (index >= 0) waiting.splice(index, 1)
      owners.delete(owner)
      resolveDone()
    }
    const start = () => {
      if (ended) return
      started = true
      alive++
      try {
        child = spawn(runtime.executable, [...runtime.prefixArgs, '--permission', '--allow-worker', '--input-type=module', '-e', scriptProcessSource],
          { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: processEnvironment(), windowsHide: true, serialization: 'json' })
      } catch (error) {
        end(engineFailed('the script process could not be started', { error: String(error) }))
        exit()
        return
      }
      const owned = child
      owned.stderr?.setEncoding('utf8').on('data', (chunk: string) => { if (stderr.length < 65_536) stderr += chunk })
      owned.on('message', onMessage)
      owned.on('error', error => {
        if (owned.pid === undefined) {
          // Never started: there is no process to wait for.
          end(engineFailed('the script process could not be started', { error: String(error) }))
          exit()
        } else if (killed && !gone) rejectDone(Object.assign(new Error('script process could not be ended'), { category: 'cleanup-failure' as const }))
      })
      // Not the `close` event of the process: Node.js never emits it once this side has closed the channel.
      owned.once('exit', () => { gone = true; observe() })
      if (owned.stderr) owned.stderr.once('close', () => { drained = true; observe() })
      else drained = true
      startTimer = setTimeout(() => end(engineFailed('the script process did not become ready in time')), limits.startMs)
      try {
        owned.send({ thread: scriptThreadSource, resourceLimits: { maxOldGenerationSizeMb: limits.heapMiB, maxYoungGenerationSizeMb: limits.youngHeapMiB, stackSizeMb: limits.stackMiB },
          data: { names, sesSource, globals: scriptGlobals,
            limits: { calls: limits.calls, logBytes: limits.logBytes, resultBytes: limits.resultBytes, argumentBytes: limits.argumentBytes } } }, () => {})
      } catch { /* The exit that follows decides the outcome. */ }
    }

    owners.add(owner)
    input.signal?.addEventListener('abort', onAbort, { once: true })
    if (alive < limits.processes) start(); else waiting.push(start)
    return { result, done, cancel: onAbort }
  }

  return {
    run,
    processes: () => alive,
    async close() {
      accepting = false
      const pending = [...owners]
      for (const owner of pending) owner.stop(closingError())
      const failures = (await Promise.allSettled(pending.map(owner => owner.done))).flatMap(outcome => outcome.status === 'rejected' ? [outcome.reason] : [])
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, 'script processes could not be ended')
    },
  }
}
