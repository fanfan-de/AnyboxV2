import { isCliFailure, isCliObject, type CliContext, type CliJson } from '@anybox/application-api/cli'
import { setTimeout as delay } from 'node:timers/promises'
import { decodeProtocolView } from '../core/view/decode.js'
import { applicationBase, createHarnessCliHttp, redactCliData, segment } from '../cli/http.js'
import type { HarnessCliTarget } from '../cli/config.js'
import { terminal, watch, type Run } from '../cli/runs.js'
import { conversationClient } from '../cli/conversations.js'
import type { createTerminal } from './terminal.js'

export type Terminal = ReturnType<typeof createTerminal>
export function responseText(value: CliJson, run: Run): string {
  const snapshot = decodeProtocolView(value)
  if (!snapshot || snapshot.runId !== run.id || snapshot.sessionId !== run.sessionId) return ''
  return snapshot.exchanges.flatMap(exchange => exchange.blocks.map(block => {
    switch (block.type) {
      case 'chat.content': case 'chat.refusal': case 'anthropic.text': return block.text
      case 'responses.message': case 'gemini.model_output': return block.content.map(part => part.text).join('')
      default: return ''
    }
  })).filter(Boolean).join('\n')
}

export function toolSummary(event: CliJson): string | undefined {
  if (!isCliObject(event) || typeof event.name !== 'string') return
  const workspace = isCliObject(event.workspace) && typeof event.workspace.name === 'string' ? ' · ' + event.workspace.name : ''
  const name = event.name + workspace
  if (event.kind === 'tool-started') {
    const args = isCliObject(event.arguments) ? event.arguments : {}
    const detail = [event.command, args.command, args.path, args.file_path].find(value => typeof value === 'string')
    return '◐ ' + name + (detail ? '  ' + String(detail).replace(/\s+/g, ' ').slice(0, 150) : '')
  }
  if (event.kind !== 'tool-observed' && event.kind !== 'tool-failed') return
  const result = isCliObject(event.result) ? event.result : event
  const failed = event.kind === 'tool-failed' || typeof result.exitCode === 'number' && result.exitCode !== 0 ||
    result.status === 'rejected' || result.status === 'partial' || result.status === 'cancelled' || Boolean(result.signal)
  const changes = Array.isArray(result.changes) ? result.changes.flatMap(change =>
    isCliObject(change) && typeof change.path === 'string' && typeof change.kind === 'string' ? [change.kind + ' ' + change.path] : []) : []
  const lines = [(failed ? '✗ ' : '✓ ') + name + (typeof result.exitCode === 'number' ? ' · exit ' + result.exitCode : '')]
  if (changes.length) lines.push(...changes.slice(0, 8), ...(changes.length > 8 ? ['… +' + (changes.length - 8)] : []))
  for (const output of [result.stdout, result.stderr]) {
    if (typeof output === 'string' && output.trim()) lines.push(output.trim().slice(0, 300) + (output.trim().length > 300 || result.truncated ? ' …' : ''))
  }
  return lines.join('\n  ')
}

/** A disconnect stops observation only. Cancellation is a separate authenticated, one-shot request. */
export async function observeRun(initial: Run, target: HarnessCliTarget, context: CliContext, ui: Terminal): Promise<Run | undefined> {
  const lifetime = new AbortController()
  const signal = AbortSignal.any([ui.signal, lifetime.signal])
  const http = createHarnessCliHttp(target, signal)
  const base = applicationBase + '/runs/' + segment(initial.id)
  let seq = 0, current = initial, cancelling = false
  const redact = (text: string) => text.replaceAll(target.token, '[REDACTED]')
  async function render(run: Run) {
    current = run
    const optional = async (suffix: string) => {
      try { return await http.request(base + suffix) }
      catch (error) {
        if (isCliFailure(error) && [4, 6].includes(error.exitCode) && !signal.aborted) return null
        throw error
      }
    }
    const events = await optional('/events?afterSeq=' + seq)
    if (Array.isArray(events)) {
      for (const item of events) {
        if (!isCliObject(item) || typeof item.seq !== 'number' || !Number.isSafeInteger(item.seq) || item.seq <= seq) continue
        seq = item.seq
        const summary = toolSummary(redactCliData(item, target.token))
        if (summary) await ui.write(summary)
      }
    }
    if (terminal(run)) {
      await ui.preview('')
      if (run.status === 'completed') await ui.write(typeof run.output === 'string' ? run.output : '✓ Completed')
      else await ui.write('✗ ' + run.status + (typeof run.errorCategory === 'string' ? ' · ' + run.errorCategory : ''))
    } else {
      const text = responseText(await optional('/view'), run)
      await ui.preview('◐ ' + run.status + ' · /cancel  /exit' + (text ? '\n' + redact(text).slice(-3600) : ''))
    }
  }
  async function observe() {
    for (let retries = 0; ; retries++) {
      try { await watch(http, current, { ...context, signal }, render); return current }
      catch (error) {
        if (signal.aborted || !isCliFailure(error) || error.code !== 'server-unavailable' || retries >= 3) throw error
        await ui.preview('◐ Reconnecting · ' + initial.id)
        await delay(500 * (retries + 1), undefined, { signal })
      }
    }
  }
  if (terminal(initial)) { await render(initial); return initial }
  const observer = observe()
  try {
    for (;;) {
      const result = await Promise.race([observer, ui.read('› ')])
      if (result === null || typeof result === 'string' && result.trim() === '/exit') return
      if (typeof result !== 'string') return result
      if (result.trim() === '/cancel') {
        if (!cancelling && !terminal(current)) {
          cancelling = true
          await conversationClient(http).cancel(current)
          await ui.write('◐ Cancellation requested. Waiting for actual exit…')
        }
      } else if (result.trim()) await ui.write('Run in progress. Use /cancel to stop it or /exit to disconnect.')
    }
  } finally {
    lifetime.abort()
    ui.cancelRead()
    await observer.catch(() => {})
    if (!ui.signal.aborted) await ui.preview('')
  }
}
