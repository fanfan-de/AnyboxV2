import { decodeProtocolView } from '../../core/view/decode.js'
import type { ActivityPosition, ActivityRange, ProtocolViewBlock, ProtocolViewSnapshot, HistoryPage, HistoryField, HistoryCursor } from '../../core/view/types.js'
import type { FieldMeasurements } from './history-fields.js'
import type { HistoryReader } from '../session-client.js'

const integer = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
function fieldText(block: ProtocolViewBlock, index: number): string | undefined {
  if ('summary' in block) return block.summary[index]?.text
  if ('content' in block) return block.content[index]?.text
  if (index) return
  if ('arguments' in block) return block.arguments
  if ('text' in block) return block.text
  if ('query' in block) return block.query
}
function sameRun(value: Record<string, unknown> | ProtocolViewSnapshot, model: ProtocolViewSnapshot) {
  return value.sessionId === model.sessionId && value.runId === model.runId && value.protocolId === model.protocolId
}
export function decodeHistoryPage(value: unknown, model: ProtocolViewSnapshot): HistoryPage | undefined {
  if (!object(value) || !Array.isArray(value.fields) || value.fields.length > 128) return
  const snapshot = decodeProtocolView(value.snapshot)
  if (!snapshot || !sameRun(snapshot, model) || snapshot.exchanges.length > 8 ||
    model.status === 'committed' && snapshot.status !== 'committed') return
  const fields: HistoryField[] = []
  for (const field of value.fields) {
    if (!object(field) || !integer(field.record) || !field.record || !integer(field.block) || !integer(field.part) ||
      !integer(field.total) || !Array.isArray(field.at) || field.at.length !== 3 || !field.at.every(integer)) return
    const [row, col, part] = field.at
    const block = snapshot.exchanges[row]?.blocks[col]
    const text = block && fieldText(block, part)
    if (text === undefined || text.length >= field.total) return
    fields.push({ at: [row, col, part], record: field.record, block: field.block, part: field.part, total: field.total })
  }
  const metadata = value.referencesOmitted === true ? { referencesOmitted: true as const } : {}
  const cursor = value.older
  if (cursor === undefined) return { snapshot, fields, ...metadata }
  if (!object(cursor) || !integer(cursor.before) || cursor.before === 0 ||
    (cursor.end !== undefined || cursor.sub !== undefined) && (!integer(cursor.end) || !integer(cursor.sub))) return
  const older = { before: cursor.before, ...(integer(cursor.end) && integer(cursor.sub) ? { end: cursor.end, sub: cursor.sub } : {}) }
  return { snapshot, fields, older, ...metadata }
}

const pageQuery = (cursor?: HistoryCursor) => {
  const query = new URLSearchParams({ history: '1' })
  if (cursor) {
    query.set('before', String(cursor.before))
    if (cursor.end !== undefined && cursor.sub !== undefined) {
      query.set('end', String(cursor.end))
      query.set('sub', String(cursor.sub))
    }
  }
  return query
}

export interface PageRenderOptions {
  readonly hideLimit?: boolean
  /** Only the newest page without a predecessor can contain an entire clipped turn. */
  readonly completeTurn?: boolean
  readonly fields?: readonly HistoryField[]
  readonly measurements?: FieldMeasurements
}

export interface HistoryBody {
  readonly element: HTMLElement
  render(snapshot: ProtocolViewSnapshot, options?: PageRenderOptions): void
  dispose(): void
}

interface Slot {
  readonly element: HTMLElement
  readonly notice: HTMLElement
  readonly cursor?: HistoryCursor
  readonly measurements: FieldMeasurements
  /** A direct issue jump splits an undiscovered interval at this exclusive lower bound. */
  after?: ActivityPosition
  /** An indexed entry point must still end at the same block on a cold reload. */
  end?: ActivityPosition
  older?: HistoryCursor
  body?: HistoryBody
  page?: HistoryPage
  request?: AbortController
  expanded?: Set<string>
  observed: boolean
  failed: boolean
  discovered: boolean
}

// A split record moves from later blocks/parts to earlier ones before advancing the record cursor.
function precedes(next: HistoryCursor, cursor: HistoryCursor) {
  if (next.before !== cursor.before) return next.before < cursor.before
  if (cursor.end === undefined) return false
  return next.end === undefined || next.end < cursor.end || next.end === cursor.end && next.sub! < cursor.sub!
}

const atBlock = (position: ActivityPosition): HistoryCursor =>
  ({ before: position.record, end: position.block, sub: position.sub })

// before alone is exclusive. A block cursor includes the indicated block, even if
// the first parts of that block are on a different page.
function covers(cursor: HistoryCursor, position: ActivityPosition) {
  return cursor.before > position.record || cursor.before === position.record &&
    cursor.end !== undefined && cursor.end >= position.block
}
function endsAt(cursor: HistoryCursor, position: ActivityPosition) {
  return cursor.before === position.record && cursor.end === position.block && cursor.sub === position.sub
}

/** The server reads backwards from the inclusive end. Stop at the first block
 * without losing a continuation inside that block. Original field coordinates
 * are immutable; only their locations in the returned page change. */
function activityPage(page: HistoryPage, first: ActivityPosition, exclusive: boolean): HistoryPage {
  const { snapshot, older } = page
  if (older && covers(older, first)) {
    if (!exclusive || !endsAt(older, first)) return page
    return { ...page, older: undefined }
  }
  let row = snapshot.exchanges.findIndex(exchange => exchange.id === first.exchangeId)
  if (row < 0) throw new Error('Missing activity start')
  let col = snapshot.exchanges[row].blocks.findIndex(block => block.id === first.blockId)
  if (col < 0) throw new Error('Missing activity block')
  if (exclusive) {
    col++
    if (col === snapshot.exchanges[row].blocks.length) { row++; col = 0 }
  }
  const exchanges = snapshot.exchanges.slice(row)
  if (col) exchanges[0] = { ...exchanges[0], blocks: exchanges[0].blocks.slice(col) }
  const fields: HistoryField[] = []
  for (const field of page.fields) {
    const [r, c, part] = field.at
    if (r < row || r === row && c < col) continue
    fields.push({ ...field, at: [r - row, r === row ? c - col : c, part] })
  }
  return { ...page, snapshot: { ...snapshot, exchanges }, fields, older: undefined }
}

/** A response may already be in both the durable page and the tail of a replacement frame. */
function withLiveTail(page: HistoryPage, frame: ProtocolViewSnapshot): ProtocolViewSnapshot {
  if (frame.status === 'committed') return page.snapshot
  const saved = page.snapshot.exchanges
  const ids = new Set(saved.map(exchange => exchange.id))
  // History reads can race ahead of the frame being read. Keep only the unmatched live suffix.
  let boundary = frame.exchanges.length - 1
  while (boundary >= 0 && !ids.has(frame.exchanges[boundary].id)) boundary--
  const tail = frame.exchanges.slice(boundary + 1).filter(exchange => exchange.id !== 'display-limit')
  return { ...frame, exchanges: [...saved, ...tail] }
}

export function disclosureId(button: HTMLElement) {
  if (button.dataset.activityId) return 'activity:' + button.dataset.activityId
  const block = button.parentElement?.dataset
  return block?.toolGroupId ? 'group:' + block.toolGroupId : JSON.stringify([block?.exchangeId, block?.blockId])
}

/** Each page is also its own scroll target. A cold page keeps only its cursor, measured height and folds. */
export function createHistoryBrowser(initial: ProtocolViewSnapshot, read: HistoryReader, main: HistoryBody,
  mount: (element: HTMLElement) => HistoryBody, viewport: HTMLElement | undefined,
  preserve: (mutate: () => void, prepend?: HTMLElement) => void, reading: () => boolean, range?: ActivityRange) {
  const parent = main.element.parentElement!
  const active = !range && initial.status === 'provisional'
  const slots = new Map<Element, Slot>()
  const lifetime = new AbortController()
  let frame = initial
  let observer: IntersectionObserver | undefined
  let lastAttempt: string | undefined
  const waiting = new Set<Slot>()
  let jump: { slot: Slot; target: ActivityPosition; ready: (element: HTMLElement) => void } | undefined
  let focused: { slot: Slot; height: number } | undefined
  const insert = (before: HTMLElement, cursor?: HistoryCursor): Slot => {
    const element = cursor ? document.createElement('div') : main.element
    const notice = document.createElement('div')
    notice.className = 'native-history'
    notice.setAttribute('role', 'status')
    element.className = 'native-history-page'
    parent.insertBefore(notice, before)
    if (cursor) parent.insertBefore(element, before)
    const slot: Slot = { element, notice, cursor, measurements: new Map(), body: cursor ? undefined : main, observed: false, failed: false, discovered: false }
    const target = !cursor && active ? notice : element
    if (target === notice) notice.classList.add('native-history-edge')
    slots.set(target, slot)
    observer?.observe(target)
    return slot
  }
  const newest = insert(main.element)
  newest.end = range?.last
  const upper = (slot: Slot) => slot.cursor ?? (slot.end && atBlock(slot.end))
  const finishJump = (slot: Slot) => {
    if (!jump || jump.slot !== slot || !slot.page) return
    const { target, ready } = jump
    jump = undefined
    const element = Array.from(slot.element.querySelectorAll<HTMLElement>('.protocol-block'))
      .find(element => element.dataset.exchangeId === target.exchangeId && element.dataset.blockId === target.blockId)
    if (element) ready(element)
  }
  const paint = (slot: Slot) => {
    const page = slot.page
    if (!page) return
    // A clipped request can be the only durable record. Keep its original notice.
    if (!page.snapshot.exchanges.length) return range ? undefined : main.render(frame)
    slot.body ??= slot === newest ? main : mount(slot.element)
    slot.body.render(!range && slot === newest ? withLiveTail(page, frame) : page.snapshot,
      { hideLimit: true, completeTurn: !range && slot === newest && !page.older, fields: page.fields, measurements: slot.measurements })
    if (slot.expanded) {
      for (const button of slot.element.querySelectorAll<HTMLButtonElement>('.native-disclosure-toggle')) {
        if (button.getAttribute('aria-expanded') === 'false' && slot.expanded.has(disclosureId(button))) {
          // Restore the control locally, without dispatching a user navigation to the transcript.
          button.dispatchEvent(new Event('click'))
        }
      }
      slot.expanded = undefined
    }
  }
  const release = (slot: Slot, height: number) => {
    if (jump?.slot === slot && slot.request) return
    slot.request?.abort()
    slot.request = undefined
    // An empty terminal page has no history body to evict or fetch again.
    if (!slot.page?.snapshot.exchanges.length || !slot.body) {
      if (!slot.failed) slot.notice.replaceChildren()
      return
    }
    if (slot.element.contains(document.activeElement)) {
      focused = { slot, height }
      return
    }
    const open = Array.from(slot.element.querySelectorAll<HTMLElement>('.native-disclosure-toggle'))
      .filter(button => !button.hidden && button.getAttribute('aria-expanded') === 'true')
    if (open.length) slot.expanded = new Set(open.map(disclosureId))
    slot.body.dispose()
    if (height) slot.element.style.height = height + 'px'
    slot.body = undefined
    slot.page = undefined
    slot.notice.replaceChildren()
  }
  parent.addEventListener('focusout', () => {
    if (!focused) return
    const { slot, height } = focused
    focused = undefined
    queueMicrotask(() => {
      if (!lifetime.signal.aborted && !slot.observed) release(slot, height)
    })
  }, { signal: lifetime.signal })
  const load = async (slot: Slot) => {
    if (slot.page || slot.request || slot.failed || lifetime.signal.aborted) return
    const job = slot.request = new AbortController()
    const notice = slot.notice
    const timer = setTimeout(() => {
      if (!job.signal.aborted) preserve(() => { notice.textContent = '正在加载更早的内容…' })
    }, 160)
    try {
      const cursor = upper(slot)
      const raw = await read(initial.runId, pageQuery(cursor), job.signal)
      if (job.signal.aborted) return
      let page = decodeHistoryPage(raw, initial)
      if (!page || page.older && cursor && !precedes(page.older, cursor)) throw new Error('Invalid history page')
      if (!page.snapshot.exchanges.length) {
        // A cursor, omitted references or a previously loaded page prove that records exist.
        if (cursor || page.older || page.referencesOmitted || slot.discovered) throw new Error('Empty history page')
        if (active) {
          // The first model call may still be streaming. Its prefix is not durable yet.
          if (notice.textContent) preserve(() => notice.replaceChildren())
          return
        }
      }
      if (range) {
        const end = slot.end
        const exchange = page.snapshot.exchanges.at(-1)
        if (end && (exchange?.id !== end.exchangeId || exchange.blocks.at(-1)?.id !== end.blockId)) throw new Error('Invalid activity end')
        page = activityPage(page, slot.after ?? range.first, Boolean(slot.after))
      }
      const prepend = slot.cursor && !slot.discovered ? slot.element : undefined
      preserve(() => {
        if (job.signal.aborted) return
        slot.page = page
        slot.older = page.older
        if (slot.element.style.height) slot.element.style.height = ''
        notice.textContent = page.referencesOmitted ? '部分来源或引用未显示' : ''
        paint(slot)
        if (!slot.discovered && page.older) {
          const older = insert(notice, page.older)
          older.after = slot.after
          // Hosts without visibility observation can still read a bounded pair of pages.
          if (!observer) {
            if (slot === newest) void load(older)
            else {
              const more = document.createElement('button')
              more.type = 'button'
              more.textContent = '继续加载'
              more.addEventListener('click', () => { more.remove(); void load(older) }, { once: true })
              older.notice.append(more)
            }
          }
        }
        slot.discovered = true
      }, prepend)
      finishJump(slot)
    } catch (error) {
      if (job.signal.aborted) return
      slot.failed = true
      const retry = document.createElement('button')
      retry.type = 'button'
      retry.textContent = '重新读取'
      retry.addEventListener('click', () => {
        if (lifetime.signal.aborted) return
        slot.failed = false
        notice.replaceChildren()
        void load(slot)
      }, { once: true })
      preserve(() => {
        notice.textContent = error instanceof Error && error.name === 'AbortError' ? '' : '读取失败'
        notice.append(retry)
      })
    } finally {
      clearTimeout(timer)
      if (slot.request === job) slot.request = undefined
    }
  }
  const requestSaved = () => {
    if (!newest.observed || newest.page || newest.request || newest.failed) return
    if (active) {
      if (!reading() && viewport && viewport.scrollHeight > viewport.clientHeight + 2) return
      const key = frame.exchanges.at(-1)?.id ?? ''
      if (key === lastAttempt) return
      lastAttempt = key
    }
    void load(newest)
  }
  // Approaching this turn from above should not displace the previous answer.
  // An issue jump can leave a gap between two independently readable ranges.
  const approach = () => {
    if (!viewport) return
    for (const target of waiting) {
      if (reading() && target.element.getBoundingClientRect().top > viewport.getBoundingClientRect().top + viewport.clientHeight / 2) continue
      waiting.delete(target)
      void load(target)
    }
    if (!waiting.size) viewport.removeEventListener('scroll', approach)
  }
  if (typeof IntersectionObserver !== 'undefined') {
    observer = new IntersectionObserver(entries => {
      if (lifetime.signal.aborted) return
      for (const entry of entries) {
        const slot = slots.get(entry.target)
        if (!slot) continue
        slot.observed = entry.isIntersecting
        if (entry.isIntersecting) {
          if (focused?.slot === slot) focused = undefined
          if (slot === newest) requestSaved()
          else if (slot.discovered || !viewport) void load(slot)
          else {
            waiting.add(slot)
            viewport.addEventListener('scroll', approach, { passive: true, signal: lifetime.signal })
            approach()
          }
        } else if (slot !== newest || !active) {
          if (waiting.delete(slot) && !waiting.size) viewport?.removeEventListener('scroll', approach)
          release(slot, entry.boundingClientRect.height)
        }
      }
    }, { root: viewport, rootMargin: '480px 0px' })
    observer.observe(active ? newest.notice : newest.element)
    if (active && viewport) {
      viewport.addEventListener('scroll', requestSaved, { passive: true, signal: lifetime.signal })
      viewport.addEventListener('click', requestSaved, { signal: lifetime.signal })
    }
  } else newest.observed = true
  return {
    get started() { return lastAttempt !== undefined },
    update(next: ProtocolViewSnapshot) {
      frame = next
      if (range) {
        for (const slot of slots.values()) if (slot.page) paint(slot)
      } else if (newest.page) paint(newest)
      else if (newest.body) main.render(frame, { hideLimit: true })
      requestSaved()
    },
    reveal(target: ActivityPosition, ready: (element: HTMLElement) => void) {
      if (!range || lifetime.signal.aborted || !covers(atBlock(target), range.first) || !covers(atBlock(range.last), target)) return
      for (const current of slots.values()) {
        const cursor = upper(current)!
        if (!covers(cursor, target) || current.after && covers(atBlock(current.after), target) || current.older && covers(current.older, target)) continue
        let slot = current
        // Read the target directly. The newer interval keeps its own mounts and
        // stops before the target when the user scrolls through the gap.
        if (!slot.discovered && !endsAt(cursor, target)) {
          slot = insert(current.notice, atBlock(target))
          slot.end = target
          slot.after = current.after
          current.after = target
        }
        jump = { slot, target, ready }
        if (slot.page) finishJump(slot)
        else { slot.failed = false; void load(slot) }
        return
      }
    },
    dispose() {
      lifetime.abort()
      waiting.clear()
      jump = undefined
      observer?.disconnect()
      for (const slot of slots.values()) {
        slot.request?.abort()
        slot.notice.remove()
        if (slot === newest) {
          slot.element.className = ''
          slot.element.style.height = ''
        } else {
          slot.body?.dispose()
          slot.element.remove()
        }
      }
      slots.clear()
    },
  }
}

/** A disclosure owns only its history pages. No frame tail or final answer can
 * enter the bounded range, including when an active Run commits mid-read. */
export function createActivityHistory(container: HTMLElement, frame: ProtocolViewSnapshot, range: ActivityRange,
  read: HistoryReader, mount: (element: HTMLElement) => HistoryBody, viewport: HTMLElement | undefined,
  preserve: (mutate: () => void, prepend?: HTMLElement) => void) {
  const main = mount(document.createElement('div'))
  container.append(main.element)
  const browser = createHistoryBrowser(frame, read, main, mount, viewport, preserve,
    () => Boolean(viewport && viewport.scrollHeight > viewport.clientHeight + 2), range)
  const refresh = () => browser.update(frame)
  refresh()
  return {
    refresh, reveal: browser.reveal,
    dispose() { browser.dispose(); main.dispose(); main.element.remove() },
  }
}
