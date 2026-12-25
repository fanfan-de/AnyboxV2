import { formatTraceDuration } from '../run-trace.js'
import { createDisclosureChevron } from './primitives.js'
import type { ToolSummary } from '../tool-call-view.js'
import type { IndexedBlock } from '../../core/view/content.js'

/** Keep the source identity available before creating any tool or reasoning controls. */
export interface ActivityRow {
  readonly key: string
  readonly exchangeId: string
  readonly kind: IndexedBlock['kind']
  readonly previous?: HTMLElement
  readonly mount: () => HTMLElement
  readonly calls?: readonly ActivityCall[]
  readonly generating?: boolean
}

export function describeRows(rows: readonly ActivityRow[], elapsedMs?: number) {
  const calls = rows.flatMap(row => row.calls ?? [])
  let last = rows.length - 1
  while (rows[last]?.kind === 'hidden') last--
  return describeActivity(calls, rows.filter(row => row.kind === 'reasoning').length, rows[last]?.generating, elapsedMs)
}

export interface ActivityCall { readonly summary: ToolSummary; readonly reveal: () => void }

/** A text delta only needs to add its live tail to the saved call totals. */
export function tallyCalls(calls: readonly ActivityCall[]) {
  let active: ToolSummary | undefined, issue: ActivityCall | undefined, issueCount = 0, awaiting = 0
  for (const call of calls) {
    if (call.summary.busy) active ??= call.summary
    if (call.summary.awaitingFacts) awaiting++
    if (call.summary.attention) { issue ??= call; issueCount++ }
  }
  return { count: calls.length, active, issue, issueCount, awaiting }
}

export function describeActivity(calls: readonly ActivityCall[], reasoning: number, thinking?: boolean, elapsedMs?: number,
  saved?: ReturnType<typeof tallyCalls>) {
  const tail = tallyCalls(calls)
  const active = saved?.active ?? tail.active, count = (saved?.count ?? 0) + tail.count
  const awaiting = (saved?.awaiting ?? 0) + tail.awaiting
  const title = active ? (active.statusLabel === '等待执行' ? '等待执行 ' : '正在执行 ') + active.title :
    thinking ? '正在推理' : elapsedMs !== undefined ? '已用时 ' + formatTraceDuration(elapsedMs) : ''
  const counts = [count ? `${count} 次工具调用` : '', reasoning ? `${reasoning} 段推理` : '']
  if (awaiting) counts.push(`${awaiting} 个待同步`)
  return { title, counts: counts.filter(Boolean).join(' · '), preview: active?.preview ?? '', busy: Boolean(active || thinking),
    issue: saved?.issue ?? tail.issue, issueCount: (saved?.issueCount ?? 0) + tail.issueCount }
}

export function revealTool(row: HTMLElement, tool: HTMLElement) {
  const group = row.querySelector<HTMLButtonElement>('.native-tool-group-toggle')
  const control = tool.querySelector<HTMLButtonElement>('.native-tool-summary')
  // Use the original target listeners for lazy detail loading without moving the transcript twice.
  for (const button of [group, control]) {
    if (button && !button.hidden && button.getAttribute('aria-expanded') === 'false') button.dispatchEvent(new Event('click'))
  }
  control?.focus({ preventScroll: true })
  control?.scrollIntoView?.({ block: 'center', inline: 'nearest' })
}

let nextId = 0
export function mountActivity(key: string, changed?: (open: boolean) => void) {
  const element = document.createElement('section'), header = document.createElement('div')
  const toggle = document.createElement('button'), issue = document.createElement('button'), body = document.createElement('div')
  const title = document.createElement('span'), preview = document.createElement('span'), counts = document.createElement('span')
  element.className = 'native-activity'
  header.className = 'native-activity-header'
  toggle.type = 'button'; toggle.className = 'native-disclosure-toggle native-activity-toggle'; toggle.dataset.activityId = key
  title.className = 'native-activity-title'; preview.className = 'native-tool-preview'; counts.className = 'native-activity-counts'
  issue.type = 'button'; issue.className = 'native-activity-issue'
  body.className = 'native-activity-body'; body.id = 'agent--activity-' + ++nextId
  body.setAttribute('role', 'region'); body.setAttribute('aria-label', '执行过程详情')
  toggle.setAttribute('aria-controls', body.id)
  toggle.append(createDisclosureChevron(), counts, title, preview)
  header.append(toggle, issue); element.append(header, body)
  const listeners = new AbortController()
  let target: ActivityCall | undefined
  const expand = (open: boolean) => {
    if (toggle.getAttribute('aria-expanded') === String(open)) return
    if (!open && body.contains(document.activeElement)) toggle.focus({ preventScroll: true })
    body.hidden = !open; body.inert = !open
    toggle.setAttribute('aria-expanded', String(open))
    changed?.(open)
  }
  body.hidden = true; body.inert = true; toggle.setAttribute('aria-expanded', 'false')
  toggle.addEventListener('click', () => expand(body.hidden), { signal: listeners.signal })
  issue.addEventListener('click', () => {
    const selected = target
    if (!selected) return
    expand(true)
    selected.reveal()
  }, { signal: listeners.signal })
  return {
    element, body, toggle, issue, expand,
    update(summary: ReturnType<typeof describeActivity>, reveal = false) {
      if (title.textContent !== summary.title) title.textContent = summary.title
      title.hidden = !summary.title
      if (preview.textContent !== summary.preview) preview.textContent = preview.title = summary.preview
      preview.hidden = !summary.preview
      if (counts.textContent !== summary.counts) counts.textContent = summary.counts
      toggle.dataset.busy = String(summary.busy)
      toggle.title = [summary.counts, summary.title, summary.preview].filter(Boolean).join(' · ')
      target = summary.issue
      if (!target && document.activeElement === issue) toggle.focus({ preventScroll: true })
      issue.hidden = !target
      if (target) {
        const { tone, title, shortReason, statusLabel } = target.summary
        issue.dataset.tone = tone
        issue.textContent = `${summary.issueCount} 项需关注 · ${title} ${shortReason ?? statusLabel}`
        issue.title = '定位首项 · ' + issue.textContent
        issue.setAttribute('aria-label', issue.title)
      }
      if (reveal) expand(true)
    },
    dispose() { listeners.abort(); target = undefined; element.remove() },
  }
}
