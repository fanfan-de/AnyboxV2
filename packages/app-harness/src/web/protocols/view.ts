import type { HistoryField, ProtocolViewBlock, ProtocolViewExchange, ProtocolViewSnapshot } from '../../core/view/types.js'
import { summarizeToolRequest, findProtocolToolFact, type ProtocolToolContext, type ToolSummary } from '../tool-call-view.js'
import type { HistoryReader } from '../session-client.js'
import { createHistoryBrowser, type PageRenderOptions } from './history.js'
import { disclosureMemory, mountOverview } from './overview.js'
import { decodeOverview } from './activity-decode.js'
import { describeContent, planContent } from '../../core/view/content.js'
import { createHistoryFields } from './history-fields.js'
import { createDisclosureChevron, generationLabel } from './primitives.js'
import { revealTool, mountActivity, describeRows, type ActivityRow, type ActivityCall } from './activity.js'
export { safeSourceUrl, decodeProtocolView, reduceProtocolView } from '../../core/view/decode.js'

export type ProtocolPresentation = 'compact' | 'detail'
export interface ProtocolTurnOptions {
  readonly history?: HistoryReader
  readonly reading?: boolean
  readonly viewport?: HTMLElement
  readonly isReading?: () => boolean
  readonly preserveScroll?: (mutate: () => void, prepend?: HTMLElement) => void
  readonly toolContext?: ProtocolToolContext
  readonly presentation?: ProtocolPresentation
}
export interface NativeBlockContext extends ProtocolTurnOptions {
  readonly presentation: ProtocolPresentation
  readonly sessionId?: string
  readonly runId: string
  readonly exchange: ProtocolViewExchange
  readonly snapshotStatus: ProtocolViewSnapshot['status']
  readonly partialArguments?: boolean
  readonly toolOccurrence: number
}
export interface MountedNativeBlock {
  readonly element: HTMLElement
  /** The owning renderer identifies local requests and supplies only display facts. */
  readonly localTool?: { summary(): ToolSummary; isExpanded(): boolean }
  update(block: ProtocolViewBlock, context: NativeBlockContext): void
  dispose(): void
}
export interface MountedProtocolTurn {
  readonly element: HTMLElement
  readonly hasPending?: boolean
  follow?(): void
  update(snapshot: ProtocolViewSnapshot, options?: ProtocolTurnOptions): void
  dispose(): void
}

export interface LocalToolBlock extends MountedNativeBlock {
  readonly localTool: NonNullable<MountedNativeBlock['localTool']>
}
interface MountedToolGroup {
  readonly element: HTMLElement
  update(tools: readonly LocalToolBlock[]): void
  prune(): void
  dispose(): void
}

function containsElement(element: HTMLElement, descendant: Element | null): boolean {
  for (let current = descendant; current; current = current.parentElement) if (current === element) return true
  return false
}

function hasFocus(element: HTMLElement): boolean { return containsElement(element, document.activeElement) }

function reconcileChildren(container: HTMLElement, nodes: readonly HTMLElement[], prune = true): void {
  let cursor: ChildNode | null = container.firstChild
  for (const node of nodes) {
    if (node === cursor) cursor = cursor.nextSibling
    else container.insertBefore(node, cursor)
  }
  if (prune) while (cursor) { const next = cursor.nextSibling; cursor.remove(); cursor = next }
}

/** A group counts public presentation facts without interpreting native protocol content. */
function groupSummary(summaries: readonly ToolSummary[]): ToolSummary {
  const busy = summaries.filter(summary => summary.busy).length
  const awaiting = summaries.filter(summary => summary.awaitingFacts).length
  const success = summaries.filter(summary => summary.success).length
  const danger = summaries.filter(summary => summary.attention && summary.tone === 'danger').length
  const warning = summaries.filter(summary => summary.attention && summary.tone !== 'danger').length
  const current = summaries.find(summary => summary.busy) ?? summaries.find(summary => summary.awaitingFacts) ?? summaries.at(-1)
  const issue = summaries.find(summary => summary.attention && summary.shortReason)
  const reason = issue ? [issue.title, issue.preview, issue.shortReason].filter(Boolean).join(' · ') : undefined
  const allSuccess = success === summaries.length
  return {
    title: `${summaries.length} 个工具`,
    preview: current ? [current.title, current.preview].filter(Boolean).join(' · ') : '',
    statusLabel: allSuccess ? '已完成' : [busy ? `${busy} 个执行中` : '', awaiting ? `${awaiting} 个待同步` : '',
      danger + warning ? `${danger + warning} 项需关注` : ''].filter(Boolean).join(' · ') || '已记录',
    busy: busy > 0, awaitingFacts: awaiting > 0, success: allSuccess,
    attention: danger + warning > 0, tone: danger ? 'danger' : warning ? 'warning' : 'neutral',
    ...(reason ? { shortReason: reason } : {}),
  }
}

let toolGroupId = 0
/** The shell exists for a singleton, so growth never reparents its focused tool. */
function mountToolGroup(key: string): MountedToolGroup {
  const element = document.createElement('section'), toggle = document.createElement('button')
  const chevron = createDisclosureChevron(), title = document.createElement('span')
  const preview = document.createElement('span'), state = document.createElement('span')
  const reason = document.createElement('p'), body = document.createElement('div')
  element.className = 'native-tool-group'; element.dataset.toolGroupId = key
  toggle.type = 'button'; toggle.className = 'native-disclosure-toggle native-tool-summary native-tool-group-toggle'; toggle.dataset.toolGroupId = key
  title.className = 'native-tool-title'; preview.className = 'native-tool-preview'; state.className = 'native-tool-state'
  reason.className = 'native-tool-reason native-tool-group-reason'; body.className = 'native-tool-group-body'
  body.id = `agent--tool-group-details-${++toolGroupId}`; body.setAttribute('role', 'region')
  toggle.setAttribute('aria-controls', body.id)
  toggle.append(chevron, title, preview, state); element.append(toggle, reason, body)
  const listeners = new AbortController()
  let count = 0, expanded = true, explicitExpanded: boolean | undefined
  let members: readonly HTMLElement[] = []
  const applyExpansion = (): void => {
    const multiple = count > 1
    toggle.hidden = !multiple; toggle.inert = !multiple
    if (multiple && !expanded && hasFocus(body)) toggle.focus({ preventScroll: true })
    body.hidden = multiple && !expanded; body.inert = body.hidden
    toggle.setAttribute('aria-expanded', String(!body.hidden))
    element.dataset.singleton = String(!multiple)
  }
  toggle.addEventListener('click', () => {
    if (count < 2) return
    expanded = !expanded; explicitExpanded = expanded; applyExpansion()
  }, { signal: listeners.signal })
  return {
    element,
    update(tools) {
      const previousCount = count
      count = tools.length
      if (count < 2) expanded = true
      else if (previousCount < 2) expanded = tools.some(tool => tool.localTool.isExpanded() || hasFocus(tool.element)) || (explicitExpanded ?? false)
      const summary = groupSummary(tools.map(tool => tool.localTool.summary()))
      title.textContent = summary.title; preview.textContent = summary.preview; state.textContent = summary.statusLabel
      preview.title = summary.preview
      const label = [summary.title, summary.preview, summary.statusLabel, summary.shortReason].filter(Boolean).join(' · ')
      toggle.title = label; toggle.setAttribute('aria-label', label); body.setAttribute('aria-label', `${summary.title}详情`)
      element.dataset.tone = summary.tone; toggle.dataset.tone = summary.tone
      reason.textContent = summary.shortReason ?? ''; reason.title = summary.shortReason ?? ''; reason.hidden = count < 2 || !summary.shortReason
      applyExpansion()
      members = tools.map(tool => tool.element)
      // A retained tool may move to a later group after a separator arrives.
      reconcileChildren(body, members, false)
    },
    prune() { reconcileChildren(body, members) },
    dispose() { listeners.abort(); element.remove() },
  }
}

interface ProtocolBinding {
  readonly name: string
  reduce(current: ProtocolViewSnapshot | undefined, next: ProtocolViewSnapshot): ProtocolViewSnapshot | undefined
  mountBlock(block: ProtocolViewBlock, context: NativeBlockContext): MountedNativeBlock
  stateText(exchange: ProtocolViewExchange, presentation?: ProtocolPresentation): string
}

/** An already opened singleton or visible progress message can anchor a live transcript. */
function keepVisible(row: ActivityRow, options: ProtocolTurnOptions): boolean {
  const element = row.previous
  if (!element || row.kind === 'hidden') return false
  if (row.kind === 'message' || row.kind === 'commentary') {
    if (!options.reading || !options.viewport?.contains(element)) return false
    const viewport = options.viewport.getBoundingClientRect(), rect = element.getBoundingClientRect()
    return rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom
  }
  return Array.from(element.querySelectorAll<HTMLElement>('.native-disclosure-toggle'))
    .some(button => !button.hidden && button.getAttribute('aria-expanded') === 'true')
}

/** Compute visibility before mounting rows. A closed parent retains keys, never its child pages. */
function mountPageLayout(element: HTMLElement, flat: boolean) {
  const containers = new Map<string, HTMLElement>()
  const activities = new Map<string, ReturnType<typeof mountActivity>>()
  const opened = new Set<string>(), memory = disclosureMemory()
  let redraw: (() => void) | undefined, exposed = new Set<string>()
  const update = (rows: readonly ActivityRow[], options: ProtocolTurnOptions, completed: boolean,
    focused: HTMLElement | undefined, refresh: () => void) => {
    redraw = undefined
    const activityIds = new Set<string>(), containerIds = new Set<string>(), nextExposed = new Set<string>()
    const show = (items: readonly ActivityRow[]): HTMLElement[] => {
      const nodes: HTMLElement[] = []
      for (let at = 0; at < items.length;) {
        const { exchangeId, key } = items[at]
        containerIds.add(key)
        let container = containers.get(key)
        if (!container) {
          container = document.createElement('section'); container.className = 'native-exchange'
          container.dataset.exchangeId = exchangeId; containers.set(key, container)
        }
        const children: HTMLElement[] = []
        while (items[at]?.exchangeId === exchangeId) children.push(items[at++].mount())
        reconcileChildren(container, children)
        nodes.push(container)
      }
      return nodes
    }
    const compact = !flat && options.presentation === 'compact'
    const { answer, segments } = compact ? planContent(rows, completed) : { answer: -1, segments: [] }
    const prefix = answer > 0 ? rows.slice(0, answer) : []
    const nested = prefix.some(row => row.kind === 'message' || row.kind === 'commentary' || row.kind === 'final')
    const fold = (key: string, parts: readonly ActivityRow[], whole: boolean, body: () => HTMLElement[]) => {
      activityIds.add(key)
      let activity = activities.get(key)
      if (!activity) {
        const reveal = opened.has(key) || key === 'whole' && opened.size > 0 ||
          parts.some(row => exposed.has(row.key) || focused && row.previous?.contains(focused) || keepVisible(row, options))
        activity = mountActivity(key, open => {
          if (open) opened.add(key)
          else { opened.delete(key); memory.capture(activity!.body) }
          redraw?.()
        })
        activities.set(key, activity)
        activity.expand(reveal)
      }
      const summary = describeRows(parts, whole ? options.toolContext?.elapsedMs : undefined)
      if (key === 'whole' && summary.issue) {
        summary.issue = { summary: summary.issue.summary, reveal() {
          const child = Array.from(activity!.body.querySelectorAll<HTMLButtonElement>('.native-activity-issue')).find(button => !button.hidden)
          child?.dispatchEvent(new Event('click'))
        } }
      }
      activity.update(summary)
      if (!activity.body.hidden) {
        if (key !== 'whole') for (const row of parts) nextExposed.add(row.key)
        reconcileChildren(activity.body, body())
        memory.restore(activity.body, activity.toggle)
      } else if (activity.body.firstChild) activity.body.replaceChildren()
      return activity.element
    }
    const stages = () => {
      const nodes: HTMLElement[] = []
      for (const segment of segments) {
        if (answer > 0 && segment.from >= answer) break
        const parts = rows.slice(segment.from, answer > 0 ? Math.min(segment.to, answer) : segment.to)
        const visible = parts.filter(row => row.kind !== 'hidden')
        if (segment.process && (visible.length > 1 || nested)) {
          nodes.push(fold(visible[0].key, parts, answer > 0 && !nested, () => show(parts)))
        } else nodes.push(...show(parts))
      }
      return nodes
    }
    const ordered = !compact ? show(rows) : nested ? [fold('whole', prefix, true, stages)] : stages()
    if (answer > 0) ordered.push(...show(rows.slice(answer)))
    reconcileChildren(element, ordered)
    for (const [key, activity] of activities) if (!activityIds.has(key)) {
      if (focused && activity.element.contains(focused)) {
        const parent = activities.get('whole')
        if (parent) (focused === activity.issue && !parent.issue.hidden ? parent.issue : parent.toggle).focus({ preventScroll: true })
      }
      activity.dispose(); activities.delete(key)
    }
    for (const [key, container] of containers) if (!containerIds.has(key)) { container.remove(); containers.delete(key) }
    exposed = nextExposed
    if (!nested) for (const key of opened) if (!activityIds.has(key)) opened.delete(key)
    redraw = refresh
  }
  return { update, dispose() {
    redraw = undefined
    for (const activity of activities.values()) activity.dispose()
    exposed.clear(); opened.clear(); activities.clear(); containers.clear(); element.replaceChildren()
  } }
}

/** Each loaded page owns its mounts. An exchange can straddle two page boundaries. */
function mountPage(element: HTMLElement, binding: ProtocolBinding, current: () => ProtocolTurnOptions, flat = false) {
  const mounted = new Map<string, { type: string; view: MountedNativeBlock }>()
  const states = new Map<string, HTMLElement>()
  const layout = mountPageLayout(element, flat)
  const groups = new Map<string, MountedToolGroup>()
  let details: ReturnType<typeof createHistoryFields> | undefined
  const render = (model: ProtocolViewSnapshot, page: PageRenderOptions = {}) => {
    const { hideLimit, completeTurn = !hideLimit, fields = [], measurements } = page
    const options = current()
    const focused = hasFocus(element) ? document.activeElement as HTMLElement : undefined
    const presentation = options.presentation ?? 'detail'
    const retained = new Set<string>(), stateIds = new Set<string>(), groupIds = new Set<string>()
    const rows: ActivityRow[] = []
    const byBlock = new Map<ProtocolViewBlock, HistoryField[]>()
    for (const field of fields) {
      const [row, col] = field.at
      const block = model.exchanges[row].blocks[col]
      const list = byBlock.get(block) ?? []
      list.push(field)
      byBlock.set(block, list)
    }
    const context = options.toolContext?.runId === model.runId ? options.toolContext : undefined
    for (const exchange of model.exchanges) {
      if (hideLimit && exchange.blocks.length === 1 && exchange.blocks[0].type === 'harness.display_limit') continue
      const exchangeId = exchange.id
      const occurrences = new Map<string, number>()
      const content = describeContent(exchange, model.status)
      let batch: { key: string; calls: ActivityCall[]; mounts: (() => MountedNativeBlock)[] } | undefined
      for (const [i, block] of exchange.blocks.entries()) {
        if (hideLimit && block.type === 'harness.display_limit') continue
        const requestKey = 'requestId' in block && 'name' in block ? JSON.stringify([block.requestId, block.name]) : undefined
        const toolOccurrence = requestKey ? occurrences.get(requestKey) ?? 0 : 0
        if (requestKey) occurrences.set(requestKey, toolOccurrence + 1)
        const deferred = byBlock.get(block)
        const key = JSON.stringify([exchange.id, block.id])
        const mountBlock = () => {
          const ctx: NativeBlockContext = { exchange, presentation, sessionId: model.sessionId, runId: model.runId, snapshotStatus: model.status, toolOccurrence,
            ...('arguments' in block && deferred?.length ? { partialArguments: true } : {}),
            ...(context ? { toolContext: context } : {}) }
          retained.add(key)
          let entry = mounted.get(key)
          if (!entry || entry.type !== block.type) {
            entry?.view.dispose()
            entry = { type: block.type, view: binding.mountBlock(block, ctx) }; mounted.set(key, entry)
            entry.view.element.dataset.exchangeId = exchange.id; entry.view.element.dataset.blockId = block.id
          }
          entry.view.update(block, ctx)
          if (deferred && options.history) {
            details ??= createHistoryFields(model, options.history, options.preserveScroll ?? (apply => apply()), options.viewport, measurements)
            details.bind(entry.view.element, block, deferred)
          }
          return entry.view
        }
        const source = content.blocks[i]
        const kind = source.kind === 'hidden' && deferred?.length ? 'protected' : source.kind
        if (presentation === 'compact' && kind === 'tools' && 'arguments' in block) {
          if (!batch) {
            batch = { key, calls: [], mounts: [] }
            const group = batch
            rows.push({ exchangeId, key, kind, previous: groups.get(key)?.element, calls: group.calls, mount() {
              groupIds.add(key)
              let shell = groups.get(key)
              if (!shell) { shell = mountToolGroup(key); groups.set(key, shell) }
              shell.update(group.mounts.map(create => create() as LocalToolBlock))
              return shell.element
            } })
          }
          batch.mounts.push(mountBlock)
          if (!flat) {
            const groupKey = batch.key
            const fact = block.requestId ? findProtocolToolFact(context, exchangeId, block.requestId, block.name, toolOccurrence) : undefined
            const summary = summarizeToolRequest({ ...block, arguments: '' }, fact, context?.readiness, context?.runStatus)
            batch.calls.push({ summary, reveal() {
              const tool = mounted.get(key)?.view.element, group = groups.get(groupKey)
              if (tool && group) revealTool(group.element, tool)
            } })
          }
        } else {
          batch = undefined
          rows.push({ exchangeId, key, kind, mount: () => mountBlock().element, previous: mounted.get(key)?.view.element,
            generating: kind === 'reasoning' && generationLabel(exchange.nativeState, model.status) === '生成中' })
        }
      }
      const label = flat && hideLimit ? '' : binding.stateText(exchange, presentation)
      if (label) {
        stateIds.add(exchange.id)
        let state = states.get(exchange.id)
        if (!state) { state = document.createElement('p'); state.className = 'native-exchange-state'; state.dataset.exchangeId = exchange.id; states.set(exchange.id, state) }
        state.textContent = label
        rows.push({ exchangeId, key: JSON.stringify([exchangeId]), mount: () => state, kind: 'protected' })
      }
    }
    const completed = completeTurn && model.status === 'committed' && context?.runStatus === 'completed'
    layout.update(rows, options, completed, focused, () => render(model, page))
    for (const key of groupIds) groups.get(key)!.prune()
    for (const [key, entry] of mounted) if (!retained.has(key)) { entry.view.dispose(); mounted.delete(key) }
    for (const [key, group] of groups) if (!groupIds.has(key)) { group.dispose(); groups.delete(key) }
    for (const [id, state] of states) if (!stateIds.has(id)) { state.remove(); states.delete(id) }
    details?.prune()
    // Moving a retained mount between shells can blur it in the browser.
    if (focused && containsElement(element, focused)) {
      let visible = true
      for (let ancestor: HTMLElement | null = focused; ancestor; ancestor = ancestor.parentElement) {
        if (ancestor.hidden || ancestor.inert) { visible = false; break }
      }
      if (visible) focused.focus({ preventScroll: true })
    }
  }
  return { element, render, dispose() {
    details?.dispose()
    details = undefined
    for (const { view } of mounted.values()) view.dispose()
    for (const group of groups.values()) group.dispose()
    mounted.clear(); groups.clear(); states.clear(); layout.dispose()
  } }
}

/** Shared ownership and ordering; each protocol supplies its own content factories. */
export function mountProtocolTurn(initial: ProtocolViewSnapshot, binding: ProtocolBinding, initialOptions: ProtocolTurnOptions = {}): MountedProtocolTurn {
  const element = document.createElement('article'), heading = document.createElement('p')
  element.className = 'protocol-turn'; element.dataset.runId = initial.runId; element.dataset.protocol = initial.protocolId
  heading.className = 'streaming-label'
  let options = initialOptions
  let latest: ProtocolViewSnapshot | undefined, displayed: ProtocolViewSnapshot | undefined
  let disposed = false, paused = false
  let history: ReturnType<typeof createHistoryBrowser> | undefined
  let overview: ReturnType<typeof mountOverview> | undefined
  let lookup: { key: string; job: AbortController; failed?: boolean } | undefined
  const mount = (body: HTMLElement, flat = false) => mountPage(body, binding, () => options, flat)
  const main = mount(document.createElement('div'))
  element.append(main.element)
  const clearOverview = () => {
    lookup?.job.abort()
    lookup = undefined
    overview?.dispose()
    overview = undefined
  }
  const useHistory = () => {
    if (!lookup || !displayed || disposed) return
    lookup.failed = true
    overview?.dispose()
    overview = undefined
    if (!main.element.parentElement) element.append(main.element)
    update(displayed, options)
  }
  const applyOverview = (raw: unknown, frame: ProtocolViewSnapshot) => {
    const data = decodeOverview(raw, frame)
    if (!data || data.segments.some(item => item.kind === 'process' && item.whole && options.toolContext?.runStatus !== 'completed')) return false
    const prior = overview?.element ?? main.element
    const open = new Set(Array.from(prior.querySelectorAll<HTMLElement>('.native-activity-toggle'))
      .filter(toggle => toggle.getAttribute('aria-expanded') === 'true').map(toggle => toggle.dataset.activityId))
    const focused = hasFocus(prior) ? document.activeElement as HTMLElement : undefined
    let container = focused
    while (container && !container.classList.contains('native-activity')) container = container.parentElement ?? undefined
    const focusId = container?.querySelector<HTMLElement>('.native-activity-toggle')?.dataset.activityId
    const whole = data.segments.some(item => item.kind === 'process' && item.whole)
    const preserve = options.preserveScroll ?? (apply => apply())
    let applied = false
    preserve(() => {
      overview ??= mountOverview(mount, () => options, useHistory)
      if (!overview.update(frame, data, open, focusId)) return
      applied = true
      if (main.element.parentElement) {
        main.dispose()
        main.element.remove()
        element.append(overview.element)
      }
      const buttons = Array.from(overview.element.querySelectorAll<HTMLButtonElement>('.native-activity-toggle'))
      for (const button of buttons) {
        const parent = whole && button === buttons[0]
        if (focused && !element.contains(focused) && (parent || focusId === button.dataset.activityId))
          button.focus({ preventScroll: true })
        if ((open.has(button.dataset.activityId) || parent && open.size) && button.getAttribute('aria-expanded') === 'false')
          button.dispatchEvent(new Event('click'))
      }
    })
    return applied
  }
  const update = (next: ProtocolViewSnapshot, current: ProtocolTurnOptions = initialOptions) => {
    if (disposed) return
    const reduced = binding.reduce(latest, next)
    if (!reduced) return
    const prior = latest
    latest = reduced
    options = current
    const clipped = reduced.exchanges.some(exchange => exchange.blocks.some(block => block.type === 'harness.display_limit'))
    const diagnostic = reduced.exchanges.some(exchange => exchange.nativeState?.diagnostic)
    // Pin only the displayed revision and the newest frame while a clipped live window moves.
    paused = Boolean(current.reading && (paused || prior?.status === 'provisional' && clipped) && !diagnostic &&
      !['cancelled', 'failed', 'interrupted'].includes(current.toolContext?.runStatus ?? ''))
    if (paused && (history || lookup)) return
    const frame = paused && displayed ? displayed : reduced
    // The head of a live history query is not immutable. Rebase at a new model call,
    // never stitch an older response directly to an unrelated, already clipped suffix.
    const moved = frame.status === 'provisional' && displayed?.exchanges.at(-1)?.id !== frame.exchanges.at(-1)?.id
    if (history && (!clipped || displayed?.status !== frame.status || moved && history.started ||
      frame.status === 'committed' && displayed !== frame)) {
      history.dispose()
      history = undefined
    }
    if ((options.presentation ?? 'detail') === 'detail') {
      heading.textContent = `${binding.name}${frame.status === 'provisional' ? ' · 临时输出' : ''}`
      if (!heading.parentElement) element.insertBefore(heading, element.firstChild)
    } else heading.remove()
    if (clipped && current.history && current.presentation === 'compact' &&
      current.toolContext?.runId === frame.runId) {
      // A streaming exchange can publish hundreds of frames. Re-read its saved prefix
      // only at the next exchange or on settlement, never for each text delta.
      const key = JSON.stringify([frame.status, frame.status === 'committed' ? frame.viewRevision : frame.exchanges.at(-1)?.id,
        current.toolContext.runStatus])
      if (lookup?.key !== key) {
        lookup?.job.abort()
        history?.dispose()
        history = undefined
        const job = new AbortController()
        lookup = { key, job }
        const finish = (raw: unknown) => {
          if (disposed || job.signal.aborted || !displayed || lookup?.job !== job) return
          if (applyOverview(raw, displayed)) return
          // Incomplete or over-budget summaries retain normal history navigation.
          useHistory()
        }
        void current.history(frame.runId, new URLSearchParams({ activity: '1' }), job.signal).then(finish, () => finish(undefined))
      }
      if (!lookup.failed && overview && displayed?.status === frame.status && !overview.update(frame)) {
        // The display budget evicted the last common exchange. Never pin an unrelated stale suffix.
        overview.dispose()
        overview = undefined
        element.append(main.element)
        if (!moved) lookup.failed = true
      }
      if (!lookup.failed) {
        if (!overview && !paused && frame.status === 'provisional') main.render(frame, { hideLimit: true })
        displayed = frame
        return
      }
    } else if (lookup) {
      clearOverview()
      if (!main.element.parentElement) element.append(main.element)
    }
    if (clipped && current.history && !history) {
      history = createHistoryBrowser(frame, current.history, main, mount, current.viewport,
        current.preserveScroll ?? (apply => apply()), current.isReading ?? (() => Boolean(options.reading)))
    }
    if (history) history.update(frame)
    else if (!paused) main.render(frame)
    displayed = frame
  }
  update(initial, initialOptions)
  return { element, update, get hasPending() { return paused && latest !== displayed }, follow() {
    if (paused && latest) {
      paused = false
      update(latest, { ...options, reading: false })
    }
  }, dispose() {
    if (disposed) return
    disposed = true
    clearOverview()
    history?.dispose()
    main.dispose()
    element.remove()
  } }
}
