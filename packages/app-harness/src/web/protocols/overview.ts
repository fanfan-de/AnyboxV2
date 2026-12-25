import type { ActivityOverview, ActivityRequest, ActivitySegment, ActivitySpan, HistoryPage, ProtocolViewExchange, ProtocolViewSnapshot } from '../../core/view/types.js'
import { describeContent, stageSegmentLimit } from '../../core/view/content.js'
import { findProtocolToolFact, summarizeToolRequest } from '../tool-call-view.js'
import { createActivityHistory, disclosureId, type HistoryBody } from './history.js'
import { describeActivity, mountActivity, revealTool, tallyCalls, type ActivityCall } from './activity.js'
import type { ProtocolTurnOptions } from './view.js'
import { decodeOverview, decodeStages } from './activity-decode.js'

type Mount = (element: HTMLElement, flat: boolean) => HistoryBody
type Current = () => ProtocolTurnOptions

/** Join only a proven live suffix. A delayed frame must never duplicate a saved response. */
function liveSuffix(overview: ActivityOverview, frame: ProtocolViewSnapshot) {
  if (frame.status === 'committed') return []
  const at = frame.exchanges.findIndex(exchange => exchange.id === overview.latestExchangeId)
  return at < 0 ? undefined : frame.exchanges.slice(at + 1)
}

function revealBlock(block: HTMLElement) {
  let group = block
  while (group.parentElement && !group.classList.contains('native-tool-group')) group = group.parentElement
  revealTool(group, block)
}

/** Retain disclosure identities across a pager replacement, never its field contents or requests. */
export function disclosureMemory() {
  const opened = new Set<string>()
  let focus: string | undefined
  const controls = (node: HTMLElement) => node.querySelectorAll<HTMLElement>('.native-disclosure-toggle')
  return {
    stages: new Map<string, number>(),
    capture(node: HTMLElement) {
      for (const button of controls(node)) {
        if (button.hidden || button.dataset.activityId) continue
        const key = disclosureId(button)
        if (button.getAttribute('aria-expanded') === 'true') opened.add(key)
        else opened.delete(key)
        if (document.activeElement === button) focus = key
      }
    },
    restore(node: HTMLElement, header: HTMLElement) {
      for (const button of controls(node)) {
        const key = disclosureId(button)
        if (button.hidden || button.dataset.activityId) continue
        if (opened.delete(key) && button.getAttribute('aria-expanded') === 'false') button.dispatchEvent(new Event('click'))
        if (key === focus) {
          if (document.activeElement === header) button.focus({ preventScroll: true })
          focus = undefined
        }
      }
    },
  }
}

function processView(span: ActivitySpan, frame: ProtocolViewSnapshot, mount: Mount, current: Current, memory: Memory, ordinal: number) {
  const saved = document.createElement('div')
  let history: ReturnType<typeof createActivityHistory> | undefined, live: HistoryBody | undefined
  let suffix: ProtocolViewSnapshot | undefined
  function updateLive() {
    if (history && suffix) {
      if (!live) { live = mount(document.createElement('div'), true); activity.body.append(live.element) }
      live.render(suffix)
      memory.restore(live.element, activity.toggle)
    } else if (live) {
      memory.capture(live.element)
      live.dispose()
      live.element.remove()
      live = undefined
    }
  }
  const key = spanKey(span)
  const detail = (element: HTMLElement): HistoryBody => {
    const page = mount(element, true)
    return { ...page, render(model, options) {
      page.render(model, options)
      memory.restore(element, activity.toggle)
    }, dispose() {
      memory.capture(element)
      page.dispose()
    } }
  }
  const activity = mountActivity(key, open => {
    const options = current()
    if (open) {
      memory.stages.set(key, ordinal)
      history = createActivityHistory(saved, frame, span, options.history!, detail,
        options.viewport, options.preserveScroll ?? (apply => apply()))
    } else {
      memory.stages.delete(key)
      history?.dispose()
      history = undefined
    }
    updateLive()
  })
  activity.body.append(saved)
  let lastContext: ProtocolTurnOptions['toolContext']
  let totals: ReturnType<typeof tallyCalls> | undefined
  return {
    span, element: activity.element,
    open(target?: ActivityRequest) {
      activity.expand(true)
      if (target) history?.reveal(target, revealBlock)
    },
    refresh(next: ProtocolViewSnapshot, prefix: readonly ProtocolViewExchange[]) {
      const context = current().toolContext
      if (!totals || lastContext !== context) {
        lastContext = context
        totals = tallyCalls(span.calls.map(call => ({ summary: callSummary(call, context), reveal: () => history?.reveal(call, revealBlock) })))
        history?.refresh()
      }
      let thoughts = span.reasoning, thinking = false
      const extra: ActivityCall[] = []
      for (const exchange of prefix) {
        const content = describeContent(exchange, 'provisional')
        for (const [index, block] of content.blocks.entries()) {
          if (block.kind === 'reasoning') {
            thoughts++
            thinking = true
          } else if (block.kind === 'tools') {
            thinking = false
            const tool = exchange.blocks[index]
            if (!('arguments' in tool)) continue
            const fact = tool.requestId ? findProtocolToolFact(context, exchange.id, tool.requestId, tool.name) : undefined
            extra.push({ summary: summarizeToolRequest(tool, fact, context?.readiness, context?.runStatus), reveal() {
              if (!live) return
              const target = Array.from(live.element.querySelectorAll<HTMLElement>('.protocol-block')).find(el =>
                el.dataset.exchangeId === exchange.id && el.dataset.blockId === tool.id)
              if (target) revealBlock(target)
            } })
          }
        }
      }
      suffix = prefix.length ? { ...next, exchanges: prefix } : undefined
      updateLive()
      activity.update(describeActivity(extra, thoughts, thinking, span.whole ? context?.elapsedMs : undefined, totals))
    },
    dispose() { history?.dispose(); history = undefined; updateLive(); activity.dispose() },
  }
}

function visibleContent(page: HistoryPage, mount: Mount) {
  const element = document.createElement('div'), body = mount(document.createElement('div'), true)
  if (page.referencesOmitted) {
    const notice = document.createElement('div')
    notice.className = 'native-history'; notice.textContent = '部分来源或引用未显示'
    element.append(notice)
  }
  element.append(body.element)
  return { element, dispose: body.dispose, refresh() { body.render(page.snapshot, { fields: page.fields }) } }
}

type Memory = ReturnType<typeof disclosureMemory>
type Child = ReturnType<typeof processView> | ReturnType<typeof visibleContent>
const spanKey = (span: ActivitySpan) => JSON.stringify([span.first.exchangeId, span.first.blockId])

function navigation(label: string, action: () => void, signal: AbortSignal) {
  const button = document.createElement('button')
  button.type = 'button'; button.className = 'native-stage-page'; button.textContent = label
  button.addEventListener('click', action, { signal })
  return button
}

/** Only a whole turn with intermediate text needs this window. Keep at most one stage page alive. */
function stagedView(parent: ActivitySpan, frame: ProtocolViewSnapshot, mount: Mount, current: Current, memory: Memory,
  priorFocus?: string) {
  const children: Child[] = []
  let job: AbortController | undefined, fallback: ReturnType<typeof createActivityHistory> | undefined
  const anchor = priorFocus && memory.stages.has(priorFocus) ? memory.stages.get(priorFocus) : Array.from(memory.stages.values()).at(-1)
  let offset = anchor && anchor >= stageSegmentLimit ? anchor : 0, pending = false
  const clear = () => {
    job?.abort()
    job = undefined
    fallback?.dispose()
    fallback = undefined
    for (const child of children.splice(0)) child.dispose()
    outer.body.replaceChildren()
  }
  const outer = mountActivity('whole', open => {
    if (!open) { pending = false; clear(); return }
    // Let an issue click choose its page before starting the default read.
    pending = true
    queueMicrotask(() => { if (pending) void load({ offset }) })
  })
  const load = async (cursor: { offset?: number; before?: number; call?: number }) => {
    pending = false
    const options = current(), preserve = options.preserveScroll ?? (apply => apply())
    const query = new URLSearchParams({ activity: '1', stages: '1' })
    for (const [name, n] of Object.entries(cursor)) if (n !== 0 || name !== 'offset') query.set(name, String(n))
    job?.abort()
    const controller = job = new AbortController(), { signal } = controller
    outer.body.setAttribute('aria-busy', 'true')
    let page: ReturnType<typeof decodeStages>
    try {
      const raw = await options.history!(frame.runId, query, signal)
      if (signal.aborted) return
      page = decodeStages(raw, frame, parent)
    } catch { if (signal.aborted) return }
    const target = cursor.call === undefined ? undefined : parent.calls[cursor.call]
    const selected = target && page?.segments.findIndex(item => item.kind === 'process' && item.calls.includes(target))
    preserve(() => {
      if (signal.aborted) return
      const moveFocus = outer.body.contains(document.activeElement)
      outer.body.setAttribute('aria-busy', 'false')
      for (const child of children.splice(0)) child.dispose()
      outer.body.replaceChildren()
      if (!page || cursor.offset !== undefined && page.offset !== cursor.offset ||
        cursor.before !== undefined && page.offset + page.segments.length !== cursor.before || selected === -1) {
        const notice = document.createElement('div')
        notice.className = 'native-history'; notice.textContent = '阶段摘要暂不可用，已切换为明细。'
        outer.body.append(notice)
        fallback = createActivityHistory(outer.body, frame, parent, options.history!, el => mount(el, true), options.viewport, preserve)
        if (target) fallback.reveal(target, revealBlock)
        return
      }
      offset = page.offset
      const end = offset + page.segments.length
      if (offset) outer.body.append(navigation('查看上一页阶段', () => void load({ before: offset }), signal))
      for (const [i, segment] of page.segments.entries()) {
        const child = segment.kind === 'process' ? processView(segment, frame, mount, current, memory, offset + i) : visibleContent(segment.page, mount)
        children.push(child)
        outer.body.append(child.element)
        child.refresh(frame, [])
        if (segment.kind === 'process' && 'open' in child) {
          if (selected === i && target) child.open(target)
          else if (!target && memory.stages.has(spanKey(segment))) {
            child.open()
            if (priorFocus === spanKey(segment) && document.activeElement === outer.toggle)
              child.element.querySelector<HTMLElement>('.native-activity-toggle')?.focus({ preventScroll: true })
          }
        }
      }
      if (end < page.total) outer.body.append(navigation('查看下一页阶段', () => void load({ offset: end }), signal))
      if (moveFocus && !target) outer.toggle.focus({ preventScroll: true })
    })
  }
  return {
    element: outer.element,
    refresh() {
      const context = current().toolContext
      const calls = parent.calls.map((call, index) => ({
        summary: callSummary(call, context),
        reveal() {
          if (fallback) { fallback.reveal(call, revealBlock); return }
          const selected = children.find(child => 'span' in child && child.span.calls.includes(call))
          if (selected && 'open' in selected) selected.open(call)
          else void load({ call: index })
        },
      }))
      outer.update(describeActivity(calls, parent.reasoning, false, context?.elapsedMs))
      for (const child of children) child.refresh(frame, [])
      fallback?.refresh()
    },
    dispose() { pending = false; clear(); outer.dispose() },
  }
}

function callSummary(call: ActivityRequest, context: ProtocolTurnOptions['toolContext']) {
  const fact = call.requestId ? findProtocolToolFact(context, call.exchangeId, call.requestId, call.name, call.occurrence) : undefined
  return summarizeToolRequest({ ...call, id: call.blockId, arguments: '' }, fact, context?.readiness, context?.runStatus)
}

// Immutable saved prefixes can keep their actual controls, measurements and focus when a new exchange starts.
function sameSegment(left: ActivitySegment, right: ActivitySegment) {
  if (left.kind === 'process' && right.kind === 'process') return left.whole === right.whole &&
    left.first.record === right.first.record && left.first.block === right.first.block && left.last.record === right.last.record && left.last.block === right.last.block
  if (left.kind !== 'content' || right.kind !== 'content') return false
  const a = left.page.snapshot.exchanges[0], b = right.page.snapshot.exchanges[0]
  return a.id === b.id && a.blocks[0]?.id === b.blocks[0]?.id && a.blocks.at(-1)?.id === b.blocks.at(-1)?.id
}

/** The Turn owns headers. Each expanded interval has an independent, disposable history browser. */
export function mountOverview(mount: Mount, current: Current, useHistory: () => void) {
  const element = document.createElement('div'), memory = disclosureMemory()
  const views: (Child | ReturnType<typeof stagedView>)[] = []
  const older = document.createElement('div')
  const earlier: Child[] = []
  let previousJob: AbortController | undefined
  const clearEarlier = () => {
    previousJob?.abort()
    for (const child of earlier.splice(0)) child.dispose()
    older.replaceChildren()
  }
  function offerEarlier(before: number, frame: ProtocolViewSnapshot, data: ActivityOverview) {
    const { signal } = previousJob = new AbortController()
    const button = navigation('查看更早的执行阶段', async () => {
      if (button.disabled) return
      button.disabled = true
      const options = current()
      try {
        const raw = await options.history!(frame.runId, new URLSearchParams({ activity: '1', before: String(before) }), signal)
        if (signal.aborted) return
        const page = decodeOverview(raw, frame)
        if (!page || page.revision !== data.revision || page.latestExchangeId !== data.latestExchangeId ||
          (page.older ?? 0) + page.segments.length !== before || page.segments.some(item => item.kind === 'process' && item.whole))
          throw new Error('Stale stage window')
        const preserve = options.preserveScroll ?? (apply => apply())
        preserve(() => {
          for (const [i, item] of page.segments.entries()) {
            const child = item.kind === 'process' ? processView(item, frame, mount, current, memory, (page.older ?? 0) + i) : visibleContent(item.page, mount)
            earlier.push(child)
            older.insertBefore(child.element, button)
            child.refresh(frame, [])
          }
          button.remove()
          if (page.older) offerEarlier(page.older, frame, data)
        }, older)
      } catch {
        if (!signal.aborted) useHistory()
      }
    }, signal)
    older.insertBefore(button, older.firstChild)
  }
  const tail = mount(document.createElement('div'), false)
  element.append(older, tail.element)
  let previous: ProtocolTurnOptions['toolContext'], overview: ActivityOverview | undefined
  return {
    element,
    update(next: ProtocolViewSnapshot, data = overview, open?: ReadonlySet<string | undefined>, focusId?: string) {
      if (!data) return false
      const suffix = liveSuffix(data, next)
      if (!suffix) return false
      const replaced = data !== overview
      if (replaced) {
        clearEarlier()
        if (data.older) offerEarlier(data.older, next, data)
        for (const key of open ?? []) if (key && key !== 'whole' && !memory.stages.has(key)) memory.stages.set(key, 0)
        let keep = 0
        while (overview?.status === data.status && keep < views.length && keep < data.segments.length &&
          sameSegment(overview.segments[keep], data.segments[keep])) keep++
        for (const old of views.splice(keep)) { old.dispose(); old.element.remove() }
        for (const item of data.segments.slice(keep)) {
          const view = item.kind === 'content' ? visibleContent(item.page, mount) :
            item.staged ? stagedView(item, next, mount, current, memory, focusId) : processView(item, next, mount, current, memory, (data.older ?? 0) + views.length)
          views.push(view)
          element.insertBefore(view.element, tail.element)
        }
        overview = data
      }
      const prefix: ProtocolViewExchange[] = [], rest = [...suffix]
      if (data.segments.at(-1)?.kind === 'process') {
        while (rest.length) {
          const exchange = rest[0], { blocks, boundary } = describeContent(exchange, 'provisional')
          const cut = blocks.findIndex(block => !['hidden', 'reasoning', 'tools'].includes(block.kind))
          if (boundary || cut === 0) break
          if (cut > 0) {
            prefix.push({ id: exchange.id, blocks: exchange.blocks.slice(0, cut) })
            rest[0] = { ...exchange, blocks: exchange.blocks.slice(cut) }
            break
          }
          prefix.push(rest.shift()!)
        }
      }
      const context = current().toolContext
      for (const [i, view] of views.entries()) {
        const last = i === views.length - 1
        if (replaced || previous !== context || last && data.segments[i].kind === 'process')
          view.refresh(next, last ? prefix : [])
      }
      if (previous !== context) for (const child of earlier) child.refresh(next, [])
      previous = context
      tail.render({ ...next, exchanges: rest }, { completeTurn: false })
      return true
    },
    dispose() { clearEarlier(); for (const view of views) view.dispose(); tail.dispose(); element.remove() },
  }
}
