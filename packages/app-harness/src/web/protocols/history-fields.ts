import type { HistoryField, ProtocolViewBlock, ProtocolViewSnapshot } from '../../core/view/types.js'
import type { HistoryReader } from '../session-client.js'
import { renderMarkdown } from '../markdown.js'

const segmentSize = 65_536
export type FieldMeasurements = Map<string, { offset: number; height: number }[]>

function segmentText(value: unknown, model: ProtocolViewSnapshot, field: HistoryField, offset: number): string {
  if (!value || typeof value !== 'object') throw new Error('invalid-segment')
  const result = value as Record<string, unknown>, text = result.text
  if (result.sessionId !== model.sessionId || result.runId !== model.runId || result.protocolId !== model.protocolId ||
    result.record !== field.record || result.block !== field.block || result.part !== field.part ||
    result.total !== field.total || result.offset !== offset || typeof text !== 'string' ||
    !text.length || text.length > segmentSize || offset + text.length > field.total ||
    (offset && /^[\uDC00-\uDFFF]/u.test(text)) ||
    (offset + text.length < field.total && (text.length < segmentSize - 1 || /[\uD800-\uDBFF]$/u.test(text)))) {
    throw new Error('invalid-segment')
  }
  return text
}

/** Each visible segment owns its text. Traversed segments retain just an offset and a measured spacer. */
export function createHistoryFields(model: ProtocolViewSnapshot, read: HistoryReader, preserve: (mutate: () => void) => void,
  viewport?: HTMLElement, measurements?: FieldMeasurements) {
  const watchers = new Map<Element, (entry: IntersectionObserverEntry) => void>()
  let observer: IntersectionObserver | undefined

  const mountField = (target: HTMLElement, field: HistoryField, block: ProtocolViewBlock) => {
    const markdown = target.classList.contains('native-text')
    const copy = target.classList.contains('native-tool-arguments') ? target.parentElement?.querySelector<HTMLButtonElement>('.tool-copy') : undefined
    // The largest answer preview already contains one complete, surrogate-safe segment.
    const part = 'content' in block ? block.content[field.at[2]] : 'text' in block ? block : undefined
    const prefix = part && !part.textOffset && part.text.length >= segmentSize - 1 && part.text.length <= segmentSize &&
      !/[\uD800-\uDBFF]$/u.test(part.text) ? part.text : undefined
    const preview = Array.from(target.childNodes)
    const key = [field.record, field.block, field.part, field.total].join(':')
    const slots = new Map<HTMLElement, { offset: number; cancel: () => void }>()
    let disposed = false, loaded = 0
    const syncCopy = () => { if (copy) copy.hidden = loaded !== field.total }
    syncCopy()

    const add = (offset: number, height?: number, expectedNext?: number): HTMLElement => {
      const slot = document.createElement(markdown ? 'div' : 'span')
      slot.className = 'native-history-segment'
      if (height) slot.style.height = height + 'px'
      else if (!offset) slot.append(...preview)
      // While the next segment is in flight, the last loaded character is not the bottom.
      // Give the reader room to cross the boundary without switching back to auto-follow.
      else if (observer && viewport) slot.style.minHeight = viewport.clientHeight + 'px'
      if (!offset) target.replaceChildren(slot)
      else target.append(slot)
      let request: AbortController | undefined, length = 0, nextOffset = expectedNext, failed = false
      const cancel = () => {
        request?.abort()
        request = undefined
      }
      slots.set(slot, { offset, cancel })
      const load = async () => {
        if (disposed || request || length) return
        const job = request = new AbortController()
        const { record, block, part, total } = field
        const query = new URLSearchParams({ record: String(record), block: String(block), part: String(part), offset: String(offset) })
        failed = false
        slot.setAttribute('aria-busy', 'true')
        try {
          const text = !offset && prefix ? await Promise.resolve(prefix) :
            segmentText(await read(model.runId, query, job.signal), model, field, offset)
          if (job.signal.aborted) return
          const next = offset + text.length
          if (nextOffset !== undefined && nextOffset !== next) throw new Error('inconsistent-segment')
          const body = markdown && text.length === total ? renderMarkdown(text) : document.createTextNode(text)
          preserve(() => {
            if (job.signal.aborted) return
            length = text.length
            loaded += length
            if (slot.style) { slot.style.height = ''; slot.style.minHeight = '' }
            slot.replaceChildren(body)
            // A surrogate pair can move the actual boundary back one UTF-16 unit.
            if (next < total && nextOffset === undefined) {
              nextOffset = next
              add(next)
            }
            syncCopy()
          })
        } catch (error) {
          if (job.signal.aborted) return
          failed = true
          const bar = document.createElement('span'), retry = document.createElement('button')
          bar.className = 'native-history'
          if (!(error instanceof Error && error.name === 'AbortError')) bar.textContent = '读取失败'
          retry.type = 'button'
          retry.textContent = '重新读取'
          retry.addEventListener('click', () => { if (failed && slot.contains(retry)) void load() })
          bar.append(retry)
          preserve(() => { slot.replaceChildren(bar) })
        } finally {
          if (request === job) {
            request = undefined
            slot.setAttribute('aria-busy', 'false')
          }
        }
      }
      if (typeof IntersectionObserver === 'undefined') {
        // Environments without geometry observers cannot infer demand beyond the initial window.
        if (slots.size <= 2) void load()
        else {
          const bar = document.createElement('span'), more = document.createElement('button')
          bar.className = 'native-history'
          more.type = 'button'
          more.textContent = '继续加载'
          more.addEventListener('click', () => { if (slot.contains(more)) void load() })
          bar.append(more)
          slot.append(bar)
        }
        return slot
      }
      observer ??= new IntersectionObserver(entries => {
        for (const entry of entries) watchers.get(entry.target)?.(entry)
      }, { root: viewport, rootMargin: '640px 0px' })
      watchers.set(slot, entry => {
        if (entry.isIntersecting) {
          if (!failed) void load()
          return
        }
        cancel()
        slot.setAttribute('aria-busy', 'false')
        if (length && entry.boundingClientRect.height) {
          slot.style.height = entry.boundingClientRect.height + 'px'
          slot.replaceChildren()
          loaded -= length
          length = 0
          syncCopy()
        }
      })
      observer.observe(slot)
      return slot
    }

    const previous = measurements?.get(key)
    measurements?.delete(key)
    const first = add(0, previous?.[0]?.height, previous?.[1]?.offset)
    if (previous) for (let i = 1; i < previous.length; i++) add(previous[i].offset, previous[i].height, previous[i + 1]?.offset)
    return {
      field,
      mounted: () => target.firstChild === first,
      measure(saved: FieldMeasurements) {
        const positions = []
        for (const [slot, { offset }] of slots) {
          const height = slot.style?.height ? Number.parseFloat(slot.style.height) : slot.getBoundingClientRect?.().height
          if (!height) break
          positions.push({ offset, height })
        }
        if (positions.length) saved.set(key, positions)
      },
      dispose() {
        disposed = true
        for (const [slot, { cancel }] of slots) {
          cancel()
          watchers.delete(slot)
          observer?.unobserve?.(slot)
        }
        if (target.firstChild === first) target.replaceChildren(...preview)
      },
    }
  }

  const bindBlock = (element: HTMLElement) => {
    const lifetime = new AbortController()
    const mounts = new Map<HTMLElement, ReturnType<typeof mountField>>()
    const toggle = element.querySelector<HTMLButtonElement>('.native-disclosure-toggle')
    const raw = element.querySelector<HTMLDetailsElement>('.native-tool-raw')
    let block: ProtocolViewBlock, fields: readonly HistoryField[] = []
    const sync = () => {
      const open = (!toggle || toggle.hidden || toggle.getAttribute('aria-expanded') !== 'false') &&
        (!raw || raw.open || typeof IntersectionObserver === 'undefined')
      const targets = open ? element.querySelectorAll<HTMLElement>('.native-field') : []
      const retained = new Set<HTMLElement>()
      for (const field of fields) {
        const target = targets[field.at[2]]
        if (!target) continue
        retained.add(target)
        const prior = mounts.get(target)
        if (prior?.mounted() && prior.field.record === field.record && prior.field.block === field.block &&
          prior.field.part === field.part && prior.field.total === field.total) continue
        prior?.dispose()
        mounts.set(target, mountField(target, field, block))
      }
      for (const [target, mount] of mounts) if (!retained.has(target)) { mount.dispose(); mounts.delete(target) }
    }
    toggle?.addEventListener('click', sync, { signal: lifetime.signal })
    raw?.addEventListener('toggle', sync, { signal: lifetime.signal })
    return {
      update(value: ProtocolViewBlock, next: readonly HistoryField[]) { block = value; fields = next; sync() },
      measure(saved: FieldMeasurements) { for (const mount of mounts.values()) mount.measure(saved) },
      dispose() {
        lifetime.abort()
        for (const mount of mounts.values()) mount.dispose()
      },
    }
  }

  const blocks = new Map<HTMLElement, ReturnType<typeof bindBlock>>(), retained = new Set<HTMLElement>()
  return {
    bind(element: HTMLElement, block: ProtocolViewBlock, fields: readonly HistoryField[]) {
      if (!fields.length) return
      // A preview that starts with whitespace may still have a readable continuation.
      if ('text' in block || 'summary' in block || 'content' in block) { element.hidden = false; element.inert = false }
      retained.add(element)
      let binding = blocks.get(element)
      if (!binding) { binding = bindBlock(element); blocks.set(element, binding) }
      binding.update(block, fields)
    },
    prune() {
      for (const [element, binding] of blocks) if (!retained.has(element)) { binding.dispose(); blocks.delete(element) }
      retained.clear()
    },
    dispose() {
      observer?.disconnect()
      // Read every remaining visible height before detaching any nodes on a cold page.
      if (observer && measurements) {
        measurements.clear()
        for (const binding of blocks.values()) binding.measure(measurements)
      }
      for (const binding of blocks.values()) binding.dispose()
      blocks.clear()
      retained.clear()
    },
  }
}
