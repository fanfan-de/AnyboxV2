import type { RunEventView, RunView, ToolTrace } from './client-types.js'
import { toolTrace } from './tool-trace.js'

/** The ask_user call a running Run is waiting on; its answer becomes the call's result. */
export interface PendingQuestion {
  readonly runId: string
  readonly requestId: string
  readonly operationId?: string
  readonly legacyAmbiguous?: true
  readonly question: string
  readonly options: readonly string[]
}

/** The built-in tool has no environment binding. An environment tool with the same name is never answered here. */
export function isQuestionTool(call: Pick<ToolTrace, 'name' | 'environmentTool'>): boolean {
  return call.name === 'ask_user' && !call.environmentTool
}

function waitingQuestion(run: RunView, events: readonly RunEventView[]): PendingQuestion | undefined {
  if (run.status !== 'running') return undefined
  const call = [...toolTrace(run, events)].reverse().find(item => isQuestionTool(item) && item.state === 'running')
  const args = call && 'arguments' in call && call.arguments && typeof call.arguments === 'object' ? call.arguments as Readonly<Record<string, unknown>> : undefined
  const question = typeof args?.question === 'string' ? args.question.trim() : ''
  if (!call || !question) return undefined
  const options = Array.isArray(args?.options) ? args.options.filter((value): value is string => typeof value === 'string' && value.trim() !== '').slice(0, 8) : []
  const identity = call.operationId !== undefined ? { operationId: call.operationId }
    : events.filter(event => event.kind === 'tool-started' && event.requestId === call.id).length > 1 ? { legacyAmbiguous: true as const } : {}
  return Object.freeze({ runId: run.id, requestId: call.id, ...identity, question, options: Object.freeze(options) })
}

/** Prefer the focused Run, then any running Run of the Session. */
export function pendingQuestion(runs: readonly RunView[], events: ReadonlyMap<string, readonly RunEventView[]>,
  focusedRunId?: string): PendingQuestion | undefined {
  let first: PendingQuestion | undefined
  for (const run of runs) {
    if (run.status !== 'running' || (first && run.id !== focusedRunId)) continue
    const question = waitingQuestion(run, events.get(run.id) ?? [])
    if (question && (!focusedRunId || run.id === focusedRunId)) return question
    first ??= question
  }
  return first
}
