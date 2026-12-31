import { setTimeout as delay } from 'node:timers/promises'
import { cliExit, cliFailure, isCliObject } from '@anybox/application-api/cli'
import type { CliContext, CliJson, CliExitCode } from '@anybox/application-api/cli'
import { applicationBase, segment } from './http.js'
import type { createHarnessCliHttp } from './http.js'

export type Http = ReturnType<typeof createHarnessCliHttp>
export type Run = { readonly id: string; readonly sessionId: string; readonly status: string; readonly revision: number; readonly [key: string]: CliJson }
export function runValue(value: CliJson): Run {
  if (!isCliObject(value) || typeof value.id !== 'string' || typeof value.sessionId !== 'string' ||
    !['running', 'cancelling', 'completed', 'cancelled', 'failed', 'interrupted'].includes(value.status as string) || !Number.isSafeInteger(value.revision) || Number(value.revision) < 0) throw cliFailure('invalid-response', 'Server returned an invalid run snapshot', cliExit.unavailable)
  return value as Run
}
export const terminal = (run: Run) => !['running', 'cancelling'].includes(run.status)

/** SSE frames are hints only. Query immediately, after each hint/EOF, and periodically. */
export async function watch(http: Http, initial: Run, context: CliContext, render?: (run: Run) => Promise<void>): Promise<CliExitCode> {
  let current = initial, last = '', wake: (() => void) | undefined, pendingHint = false
  const lifetime = new AbortController(), signal = AbortSignal.any([context.signal, lifetime.signal])
  const hint = () => { pendingHint = true; wake?.() }
  const hints = (async () => {
    while (!signal.aborted && !terminal(current)) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      try {
        // A bounded subscription is renewed even if a peer silently stops sending hints.
        const response = await http.open(`${applicationBase}/changes?sessionId=${segment(initial.sessionId)}`, undefined, AbortSignal.any([signal, AbortSignal.timeout(10000)]))
        if (!response.headers.get('content-type')?.startsWith('text/event-stream')) { await response.body?.cancel(); break }
        reader = response.body?.getReader()
        if (!reader) break
        hint() // Reconcile on every initial connection/reconnection.
        for (;;) {
          const next = await reader.read()
          if (next.done) break
          // No event contents or replay cursors are consumed. Bounded query cadence coalesces hints.
          hint()
        }
      } catch { /* Snapshot queries below surface authentication, availability and identity failures. */ }
      finally { await reader?.cancel().catch(() => {}); reader?.releaseLock(); hint() }
      if (!signal.aborted) await delay(500, undefined, { signal }).catch(() => {})
    }
  })()
  try {
    for (;;) {
      context.signal.throwIfAborted()
      if (render) await render(current)
      else {
        const encoded = JSON.stringify(current)
        if (encoded !== last) { await context.emit(current, undefined, 'snapshot'); last = encoded }
      }
      if (terminal(current)) return current.status === 'completed' ? cliExit.ok : cliExit.runFailed
      let timer: ReturnType<typeof setTimeout> | undefined
      const wait = new Promise<void>(resolve => { wake = resolve; timer = setTimeout(resolve, 1000) })
      if (pendingHint) { pendingHint = false; wake?.() }
      const onAbort = () => wake?.()
      context.signal.addEventListener('abort', onAbort, { once: true })
      try { if (!context.signal.aborted) await wait }
      finally { clearTimeout(timer); context.signal.removeEventListener('abort', onAbort); wake = undefined }
      context.signal.throwIfAborted()
      current = runValue(await http.request(`${applicationBase}/runs/${segment(initial.id)}`))
      if (current.id !== initial.id || current.sessionId !== initial.sessionId) throw cliFailure('invalid-response', 'Server returned a different run identity', cliExit.unavailable)
      // Prevent a noisy SSE peer from driving an unbounded request loop.
      if (!terminal(current)) await delay(100, undefined, { signal: context.signal })
    }
  } finally { lifetime.abort(); await hints }
}

export async function submitRun(http: Http, sessionId: string, parent: string, input: string, requestId: string, modelId?: string, questions = false, onlyIfIdle = false): Promise<Run> {
  const response = await http.request(`${applicationBase}/sessions/${segment(sessionId)}/runs`, {
    ...(onlyIfIdle ? { onlyIfIdle: true } : {}),
    parentNodeId: parent === 'root' ? null : parent, input, idempotencyKey: requestId, ...(modelId ? { modelId } : {}), ...(questions ? { questions: true } : {}),
  })
  try {
    const run = runValue(response)
    if (run.sessionId === sessionId) return run
  } catch { /* A malformed success does not prove that the server rejected the write. */ }
  throw cliFailure('unknown-outcome', 'Cannot confirm the Run. Query run find with the original request-id.', cliExit.unknownOutcome)
}
