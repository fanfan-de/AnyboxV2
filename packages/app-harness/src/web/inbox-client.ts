import type { InboxMessage, InboxSnapshot, InboxView } from '../core/run/inbox.js'
import type { PendingSubmission, RunView, SessionPosition } from './client-types.js'

/** A draft keeps its destination even if a sibling starts or finishes while the user is typing. */
export type DraftTarget = { readonly kind: 'run' | 'inbox'; readonly id: string } | { readonly kind: 'choose' | 'idle' }
export type InboxChoice = { readonly run?: RunView; readonly inbox?: InboxView }
export type ComposerMode = 'idle' | 'legacy' | 'queue' | 'choose' | 'stale' | 'unavailable'
export interface ComposerDestination {
  readonly mode: ComposerMode
  readonly choices: readonly InboxChoice[]
  readonly selected?: InboxChoice
  readonly previous?: RunView
}

export function draftTarget(raw: unknown): DraftTarget | undefined {
  if (raw === undefined) return
  if (raw && typeof raw === 'object' && 'kind' in raw) {
    if (raw.kind === 'idle') return { kind: 'idle' }
    if ((raw.kind === 'run' || raw.kind === 'inbox') && 'id' in raw && typeof raw.id === 'string' && raw.id) return { kind: raw.kind, id: raw.id }
  }
  return { kind: 'choose' }
}

export function destination(position: SessionPosition, runs: readonly RunView[], inbox: InboxSnapshot | undefined,
  supported: boolean | undefined, target?: DraftTarget): ComposerDestination {
  const parent = position.viewNodeId
  const here = runs.filter(run => run.history?.kind === 'tree' && run.history.parentNodeId === parent &&
    (run.status === 'running' || run.status === 'cancelling'))
  const candidates = inbox?.inboxes.filter(item => item.currentNodeId === parent) ?? []
  const running = new Map(candidates.map(item => [item.activeRunId, item]))
  const choices: InboxChoice[] = here.map(run => ({ run, inbox: running.get(run.id) }))
  const queued = new Set(inbox?.messages.filter(item => item.delivery === 'queue').map(item => item.inboxId))
  for (const item of candidates) {
    if ((item.activeRunId || queued.has(item.id)) && !choices.some(value => value.inbox?.id === item.id)) {
      choices.push({ inbox: item })
    }
  }
  if (supported === undefined || (supported && !inbox)) return { mode: 'unavailable', choices }
  if (!supported) return { mode: target && target.kind !== 'idle' ? 'stale' : here.length ? 'legacy' : 'idle', choices }
  if (target?.kind === 'run' || target?.kind === 'inbox') {
    const selected = choices.find(item => (target.kind === 'run' ? item.run?.id : item.inbox?.id) === target.id)
    if (!selected) {
      const previous = target.kind === 'run' ? runs.find(run => run.id === target.id && run.history?.kind === 'tree' && run.history.parentNodeId === parent) : undefined
      return { mode: 'stale', choices, previous }
    }
    return { mode: 'queue', choices, selected }
  }
  if (!choices.length) return { mode: target?.kind === 'choose' ? 'stale' : 'idle', choices }
  const selected = !target && (choices.find(item => item.run && item.run.id === position.follow?.runId)
    ?? (choices.length === 1 ? choices[0] : undefined))
  return selected ? { mode: 'queue', choices, selected } : { mode: 'choose', choices }
}

export const exitWarning = '上一任务是否已退出仍未确认。请先核对执行情况，队列中的消息只能撤回。'

export function choiceTarget(choice: InboxChoice): DraftTarget {
  return choice.run ? { kind: 'run', id: choice.run.id } : { kind: 'inbox', id: choice.inbox!.id }
}

export function captureTarget(value: ComposerDestination): DraftTarget {
  return value.selected ? choiceTarget(value.selected) : { kind: value.mode === 'idle' ? 'idle' : 'choose' }
}

export function inboxSubmissionValid(value: PendingSubmission): boolean {
  const target = value.destination
  if (!target || typeof target !== 'object' || value.schemaVersion !== 4 || value.parentNodeId === undefined ||
    value.invalidFiles || value.invalidImages || typeof value.input !== 'string') return false
  const run = typeof target.runId === 'string' && Boolean(target.runId)
  if (target.delivery === 'steer') return run && target.inboxId === undefined && !value.images?.length && !value.files?.length && !value.fileSelections?.length
  return target.delivery === 'queue' && (run && target.inboxId === undefined ||
    target.runId === undefined && typeof target.inboxId === 'string' && Boolean(target.inboxId))
}

export function inboxReceipt(value: InboxMessage, submission: PendingSubmission): boolean {
  const target = submission.destination
  return Boolean(target && value && typeof value.id === 'string' && value.id && typeof value.inboxId === 'string' && value.inboxId &&
    (value.delivery === 'queue' || value.delivery === 'steer') && typeof value.input === 'string' &&
    (!target.inboxId || target.inboxId === value.inboxId) && (target.delivery !== 'steer' || value.runId === target.runId && value.delivery === 'steer'))
}

export function steerStatus(message: InboxMessage): string {
  switch (message.status) {
    case 'pending': case 'preparing': return '等待送入本轮'
    case 'bound': return '已加入模型请求'
    case 'responded': return '已收到模型响应'
    case 'unknown': return '送达情况未知'
    case 'undelivered': return '未送达本轮'
    case 'withdrawn': return '已撤回'
  }
}
