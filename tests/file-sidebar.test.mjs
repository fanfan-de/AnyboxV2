import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clampFileTreeWidth, createFileSidebar, restoreFileSidebarSessionState } from '../packages/app-harness/dist/web/file-sidebar.js'
import { createFileView } from '../packages/app-harness/dist/web/file-view.js'
import { sameFileReference } from '../packages/app-harness/dist/web/session-client.js'
import { deferred } from './helpers/controlled-models.mjs'
import { messageFor as apiMessageFor } from '../packages/app-harness/dist/web/client-errors.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const ref = sessionId => ({ sessionId, projectId: `p-${sessionId}` })
const file = { snapshotId: 'snapshot', projectId: 'p-a', path: 'src/a.ts', actualRange: { start: 1, end: 2 }, byteLength: 8,
  sha256: 'a'.repeat(64), createdAt: '2026-10-02T00:00:00.000Z' }
const preview = (selection, text = '<script>plain text</script>') => ({ path: selection.path, text, totalLines: 2, sourceByteLength: 8, byteLength: 8, actualRange: selection.range ?? { start: 1, end: 2 }, canReference: true })

// This fixture implements only the DOM operations used by the sidebar, including event bubbling.
function documentFixture() {
  const document = { activeElement: undefined }
  const popovers = new Set()
  function toggle(node, open) {
    if (open === popovers.has(node)) return
    const newState = open ? 'open' : 'closed'
    node.dispatch('beforetoggle', { newState, bubbles: false })
    if (open) {
      for (const active of popovers) if (!active.contains(node)) active.hidePopover()
      popovers.add(node)
    } else popovers.delete(node)
    queueMicrotask(() => { if (open === popovers.has(node)) node.dispatch('toggle', { newState, bubbles: false }) })
  }
  const match = (node, selector) => selector === ':popover-open' ? popovers.has(node)
    : selector.startsWith('#') ? node.id === selector.slice(1)
    : selector.startsWith('.') ? node.className.split(/\s+/).includes(selector.slice(1))
    : selector.startsWith('[data-') ? selector.slice(6, -1).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()) in node.dataset
    : node.tagName === selector.toLowerCase()
  const createElement = tagName => {
    let ownText = ''
    const node = {
      ownerDocument: document, tagName, className: '', dataset: {}, children: [], parentElement: undefined,
      attributes: {}, listeners: new Map(), style: { values: {}, setProperty(name, value) { this.values[name] = value } }, scrollTop: 0, scrollLeft: 0, value: '', hidden: false, disabled: false,
      width: 600, getBoundingClientRect() { return { width: this.width, height: 40, left: 0, right: this.width, top: 0, bottom: 40 } },
      setPointerCapture(id) { this.pointerId = id }, releasePointerCapture() { delete this.pointerId },
      classList: { add(name) { this.toggle(name, true) }, toggle(name, force) { const values = new Set(node.className.split(/\s+/).filter(Boolean)); if (force ?? !values.has(name)) values.add(name); else values.delete(name); node.className = [...values].join(' ') }, contains(name) { return node.className.split(/\s+/).includes(name) } },
      setAttribute(name, value) { this.attributes[name] = value }, getAttribute(name) { return this.attributes[name] },
      removeAttribute(name) { delete this.attributes[name]; if (name === 'popover') this.hidePopover() },
      append(...children) { for (const child of children) { child.remove(); child.parentElement = this; this.children.push(child) } },
      prepend(child) { child.remove(); child.parentElement = this; this.children.unshift(child) },
      insertBefore(child, target) { child.remove(); const index = this.children.indexOf(target); child.parentElement = this; if (index < 0) this.children.push(child); else this.children.splice(index, 0, child) },
      replaceChildren(...children) { for (const child of this.children) child.parentElement = undefined; this.children = []; ownText = ''; this.append(...children) },
      remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this); this.parentElement = undefined },
      contains(child) { return child === this || this.children.some(node => node.contains(child)) },
      matches(selector) { return match(this, selector) },
      closest(selector) { return match(this, selector) ? this : this.parentElement?.closest(selector) },
      querySelectorAll(selector) { return this.children.flatMap(child => [...(match(child, selector) ? [child] : []), ...child.querySelectorAll(selector)]) },
      querySelector(selector) { return this.querySelectorAll(selector)[0] },
      addEventListener(type, callback, options) { const list = this.listeners.get(type) ?? []; list.push({ callback, signal: options?.signal }); this.listeners.set(type, list) },
      dispatch(type, extra = {}) {
        const event = { type, target: this, preventDefault() { this.defaultPrevented = true }, stopPropagation() { this.stopped = true }, ...extra }
        const path = []
        for (let current = this; current; current = current.parentElement) path.push(current)
        for (const current of path) {
          for (const listener of current.listeners.get(type) ?? []) if (!listener.signal?.aborted) listener.callback(event)
          if (event.stopped || event.bubbles === false) break
        }
        return event
      },
      showPopover() { toggle(this, true) }, hidePopover() { toggle(this, false) },
      click() {
        if (this.disabled || this.dispatch('click').defaultPrevented) return
        const target = this.popoverTargetElement
        if (target) toggle(target, !popovers.has(target))
      },
      focus() { document.activeElement = this },
    }
    Object.defineProperty(node, 'textContent', { get: () => ownText + node.children.map(child => child.textContent).join(''), set(value) { ownText = String(value); for (const child of node.children) child.parentElement = undefined; node.children = [] } })
    return node
  }
  document.createTextNode = text => { const node = createElement('#text'); node.textContent = text; return node }
  document.createElement = createElement
  return { document, container: createElement('div') }
}
function fixture({ read, treeApi, session = {}, projectLabel, messageFor = error => error.message } = {}) {
  const dom = documentFixture(), changed = [], requests = [], applied = [], treeRequests = []
  const toolbar = dom.document.createElement('div'), content = dom.document.createElement('div')
  dom.container.append(toolbar, content)
  const state = { session: { id: 'a', projectId: 'p-a', historyMode: 'native-local-v1', ...session }, position: { viewNodeId: null }, draft: '', files: [], loading: false, busy: false }
  const controller = {
    snapshot: () => state,
    previewFile(selection, signal) { requests.push({ selection, signal }); return read ? read(selection, signal) : Promise.resolve(preview(selection)) },
    readFile(id, signal) { requests.push({ id, signal }); return read ? read(id, signal) : Promise.resolve({ file, text: 'immutable bytes' }) },
    applyFileReference(input) {
      applied.push(input)
      if (input.parentNodeId !== state.position.viewNodeId || (input.expectedItem && !sameFileReference(state.files.find(item => item.id === input.item.id), input.expectedItem))) return false
      const previous = state.files.some(item => item.id === input.item.id)
      state.files = previous ? state.files.map(item => item.id === input.item.id ? input.item : item) : [...state.files, input.item]
      return true
    },
  }
  const sidebar = createFileSidebar(content, { toolbar, api: async (url, body, signal) => {
    treeRequests.push({ url, body, signal })
    if (treeApi) return treeApi(url, body, signal)
    if (url.endsWith('/open')) return { cursorId: 'tree', page: 0, path: body.path, entries: [], nextPage: null }
  }, projectLabel, messageFor, changed: (sessionId, value) => changed.push({ sessionId, value: JSON.parse(JSON.stringify(value)) }) })
  sidebar.setSession(ref('a'), controller)
  return { ...dom, toolbar, content, sidebar, controller, state, changed, requests, applied, treeRequests,
    open: (kind, item, extra = {}) => sidebar.open({ ref: ref('a'), parentNodeId: state.position.viewNodeId, kind, item, ...extra }) }
}

test('persistent descriptors separate snapshot purposes, normalize selection and contain no preview text', () => {
  const raw = { tabs: ['history', 'draft'].map(kind => ({ id: 'ignored', kind, parentNodeId: null, item: { id: kind, file, selection: { kind: 'snapshot', snapshotId: file.snapshotId } }, scrollTop: 4, scrollLeft: 2, text: 'must not persist' })), activeTabId: 'missing', treeExpanded: ['src', 'src', '../unsafe'], treeScroll: NaN }
  const state = restoreFileSidebarSessionState(raw)
  assert.equal(state.tabs.length, 2); assert.notEqual(state.tabs[0].id, state.tabs[1].id)
  assert.deepEqual(state.treeExpanded, ['src']); assert.equal(state.treeScroll, 0)
  assert.equal(state.treeWidth, 220)
  assert.equal(restoreFileSidebarSessionState({ treeWidth: Infinity }).treeWidth, 220)
  assert.equal(restoreFileSidebarSessionState({ treeWidth: 900 }).treeWidth, 360)
  assert.equal(JSON.stringify(state).includes('must not persist'), false)
  assert.equal(restoreFileSidebarSessionState({ tabs: [{ kind: 'current', parentNodeId: 7 }] }).tabs.length, 0)
})

test('composer history and draft previews never capture an unrelated active mention', async t => {
  const previousDocument = globalThis.document, dom = documentFixture(), requests = []
  globalThis.document = dom.document
  t.mock.method(globalThis, 'setTimeout', callback => { queueMicrotask(callback); return 0 })
  const compose = dom.document.createElement('form'), input = dom.document.createElement('textarea'), actions = dom.document.createElement('div')
  actions.className = 'actions'; compose.append(input, actions); dom.container.append(compose)
  const original = { id: 'draft', file, selection: { kind: 'snapshot', snapshotId: file.snapshotId } }
  const state = { session: { id: 'a', historyMode: 'native-local-v1' }, position: { viewNodeId: null }, files: [original], loading: false, busy: false }
  const controller = { snapshot: () => state, searchFiles: async () => ({ paths: ['src/a.ts'], incomplete: false }), fileMessage: error => error.message, setFiles() {} }
  const view = createFileView(compose, input, controller, ref('a'), request => requests.push(request))
  try {
    view.render(state)
    const mention = () => { input.value = '@src'; input.selectionStart = 4; input.dispatch('input') }
    mention(); compose.append(view.snapshotButton(file)); compose.children.at(-1).click()
    assert.equal(requests.at(-1).kind, 'history'); assert.equal(requests.at(-1).mention, undefined)
    mention(); compose.querySelector('.draft-file').querySelector('button').click()
    assert.equal(requests.at(-1).kind, 'draft'); assert.equal(requests.at(-1).mention, undefined)
    mention(); await tick()
    view.keydown({ key: 'Enter', isComposing: false, preventDefault() {} })
    assert.equal(requests.at(-1).kind, 'current')
    assert.deepEqual(requests.at(-1).mention, { start: 0, end: 4, text: '@src' })
    assert.equal(requests.at(-1).sourceOnly, true)
    compose.querySelector('.attach-files').click(); await tick()
    view.keydown({ key: 'Enter', isComposing: false, preventDefault() {} })
    assert.equal(requests.at(-1).mention, undefined)
    assert.equal(requests.at(-1).sourceOnly, true, 'the file picker also opens in source mode without a typed mention')
  } finally {
    view.dispose()
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

test('the file toolbar sits outside the reader and refreshing its directory does not replace the preview', async t => {
  const f = fixture({ projectLabel: () => '设备 A · 工作区' })
  t.after(() => f.sidebar.dispose())
  f.open('current', { id: 'ts', selection: { kind: 'project-file', path: 'src/a.ts' } })
  await tick()
  assert.ok(f.toolbar.querySelector('.file-preview-toolbar'))
  assert.ok(f.toolbar.querySelector('.file-picker-trigger'))
  assert.ok(f.content.querySelector('.file-preview-body'))
  assert.match(f.toolbar.querySelector('.file-picker-trigger').title, /设备 A · 工作区.*src\/a\.ts/)
  const refresh = f.content.querySelector('.file-tree-filter').querySelector('button')
  assert.equal(refresh.getAttribute('aria-label'), '刷新项目文件树')
  refresh.click(); await tick()
  assert.equal(f.treeRequests.filter(request => request.url.endsWith('/open')).length, 2)
  assert.equal(f.requests.length, 1)
  assert.equal(f.content.querySelector('.file-preview-text').textContent, '<script>plain text</script>')
})

test('the file picker moves focus without changing previews, supports Escape and restores focus on selection', async t => {
  const f = fixture()
  t.after(() => f.sidebar.dispose())
  for (const path of ['src/index.ts', 'tests/index.ts']) {
    f.open('current', { id: path, selection: { kind: 'project-file', path } })
    await tick()
  }
  const trigger = f.toolbar.querySelector('.file-picker-trigger'), tabs = f.toolbar.querySelector('.file-tabs')
  const selected = f.sidebar.snapshot().activeTabId
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  trigger.dispatch('keydown', { key: 'ArrowDown' }); await tick()
  assert.equal(trigger.getAttribute('aria-expanded'), 'true')
  assert.ok(tabs.matches(':popover-open'))
  const [first, second] = tabs.querySelectorAll('.file-tab')
  assert.match(first.getAttribute('aria-label'), /src\/index\.ts/)
  assert.match(second.getAttribute('aria-label'), /tests\/index\.ts/)
  assert.equal(f.document.activeElement, second)
  second.dispatch('keydown', { key: 'ArrowUp' })
  assert.equal(f.document.activeElement, first)
  assert.equal(f.sidebar.snapshot().activeTabId, selected)
  first.dispatch('keydown', { key: 'Escape' })
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  assert.equal(f.document.activeElement, trigger)
  assert.equal(f.requests.length, 2)
  trigger.click(); await tick()
  trigger.focus()
  const escape = trigger.dispatch('keydown', { key: 'Escape' })
  assert.ok(escape.stopped, 'Escape on the trigger closes the menu before the outer drawer')
  assert.equal(tabs.matches(':popover-open'), false)
  trigger.click(); await tick()
  tabs.querySelector('.file-tab').click(); await tick()
  assert.equal(tabs.matches(':popover-open'), false)
  assert.equal(f.document.activeElement, trigger)
  assert.equal(f.sidebar.snapshot().activeTabId, f.sidebar.snapshot().tabs[0].id)
  assert.match(trigger.title, /src\/index\.ts/)
})

test('toolbar popovers are transient when the panel hides or changes sessions', async t => {
  const f = fixture()
  t.after(() => f.sidebar.dispose())
  f.open('current', { id: 'ts', selection: { kind: 'project-file', path: 'src/a.ts' } })
  await tick()
  const trigger = f.toolbar.querySelector('.file-more-trigger'), menu = f.toolbar.querySelector('.file-more-popover')
  trigger.click(); await tick()
  assert.ok(menu.matches(':popover-open'))
  assert.ok(menu.querySelector('.file-preview-range'))
  f.sidebar.setVisible(false)
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  f.sidebar.setVisible(true); await tick()
  assert.equal(menu.matches(':popover-open'), false)
  assert.equal(f.sidebar.snapshot().tabs.length, 1)
  const picker = f.toolbar.querySelector('.file-picker-trigger')
  picker.click(); await tick()
  assert.equal(picker.getAttribute('aria-expanded'), 'true')
  f.sidebar.setSession(ref('b'), { ...f.controller })
  assert.equal(picker.getAttribute('aria-expanded'), 'false')
  assert.equal(f.toolbar.querySelectorAll('.file-tab').length, 0)
})

test('same current file deduplicates, snapshot purposes stay separate, and closing the active tab returns focus', async () => {
  const f = fixture()
  try {
    f.open('current', { id: 'first', selection: { kind: 'project-file', path: 'src/a.ts' } })
    f.open('current', { id: 'second', selection: { kind: 'project-file', path: 'src/a.ts' } })
    const original = { id: 'draft', file, selection: { kind: 'snapshot', snapshotId: file.snapshotId } }
    f.state.files = [original]; f.open('history', original); f.open('draft', original)
    await tick(); assert.equal(f.sidebar.snapshot().tabs.length, 3)
    assert.match(f.toolbar.querySelector('.file-picker-trigger').textContent, /已固定快照/)
    f.toolbar.querySelector('.file-picker-trigger').click(); await tick()
    const tabs = f.toolbar.querySelectorAll('.file-tab')
    f.toolbar.querySelectorAll('.file-tab-close').at(-1).click()
    await tick()
    assert.equal(f.sidebar.snapshot().tabs.length, 2)
    assert.match(f.toolbar.querySelector('.file-picker-trigger').textContent, /发送时快照/)
    assert.equal(f.document.activeElement.getAttribute('aria-selected'), 'true')
    assert.equal(f.container.querySelector('.file-preview-text').textContent, 'immutable bytes')
    assert.equal(tabs.length, 3)
    f.toolbar.querySelector('.file-tab-close').click()
    f.toolbar.querySelector('.file-tab-close').click()
    assert.equal(f.toolbar.querySelector('.file-tabs').matches(':popover-open'), false)
    assert.equal(f.document.activeElement, f.toolbar.querySelector('.file-pathbar-actions').children.at(-1))
    assert.equal(f.content.querySelector('.file-preview-empty').hidden, false)
  } finally { await f.sidebar.dispose() }
})

test('tree and draft current-file previews deduplicate by path and replace the captured reference target', async () => {
  const f = fixture(), path = 'src/a.ts'
  try {
    f.open('current', { id: 'tree', selection: { kind: 'project-file', path } }); await tick()
    f.state.position = { viewNodeId: 'draft-parent' }
    const original = { id: 'chip', selection: { kind: 'project-file', path, range: { start: 1, end: 2 } } }
    f.state.files = [original]; f.open('draft', original); await tick()
    let tabs = f.sidebar.snapshot().tabs
    assert.equal(tabs.length, 1); assert.equal(tabs[0].kind, 'draft')
    assert.equal(tabs[0].parentNodeId, 'draft-parent'); assert.equal(tabs[0].item.id, 'chip')
    f.container.querySelector('.file-preview-actions').children.at(-1).click()
    assert.equal(f.applied.at(-1).parentNodeId, 'draft-parent')
    assert.equal(f.applied.at(-1).item.id, 'chip'); assert.deepEqual(f.applied.at(-1).expectedItem, original)
    f.state.position = { viewNodeId: 'tree-parent' }
    f.open('current', { id: 'new-tree', selection: { kind: 'project-file', path } }); await tick()
    tabs = f.sidebar.snapshot().tabs
    assert.equal(tabs.length, 1); assert.equal(tabs[0].kind, 'current')
    assert.equal(tabs[0].parentNodeId, 'tree-parent'); assert.equal(tabs[0].item.id, 'new-tree')
    f.container.querySelector('.file-preview-actions').children.at(-1).click()
    assert.equal(f.applied.at(-1).parentNodeId, 'tree-parent'); assert.equal(f.applied.at(-1).expectedItem, undefined)
    f.sidebar.setSession(undefined, undefined)
    assert.equal(f.container.querySelector('.file-tree-status').textContent, '选择一个会话以浏览项目文件')
  } finally { await f.sidebar.dispose() }
})

test('clearing a range previews and references the whole file, and current-file actions target the parent at click', async () => {
  const f = fixture()
  try {
    f.open('current', { id: 'range', selection: { kind: 'project-file', path: 'src/a.ts', range: { start: 1, end: 2 } } })
    await tick()
    const more = f.toolbar.querySelector('.file-more-trigger')
    more.click(); await tick()
    const range = f.toolbar.querySelector('.file-preview-range'), [start, end] = range.querySelectorAll('input')
    start.value = '1'; start.dispatch('input'); end.value = '1'; end.dispatch('input'); range.querySelector('button').click()
    await tick()
    assert.equal(more.getAttribute('aria-expanded'), 'false')
    assert.equal(f.document.activeElement, more)
    assert.equal(f.container.querySelector('.file-tab').querySelector('span').textContent, 'src/a.ts')
    assert.equal(f.toolbar.querySelector('.file-tab-context').textContent, 'L1–1')
    assert.match(f.container.querySelector('.file-tab').title, /L1–1/)
    assert.match(f.container.querySelector('.file-tab').getAttribute('aria-label'), /src\/a.ts · L1–1/)
    assert.match(f.container.querySelector('.file-tab-close').getAttribute('aria-label'), /L1–1/)
    assert.equal(f.container.querySelector('.file-preview-heading').title, 'src/a.ts · L1–1')
    assert.deepEqual(f.toolbar.querySelectorAll('.file-preview-breadcrumb').map(crumb => crumb.textContent), ['项目', 'a.ts'])
    assert.match(f.toolbar.querySelector('.file-picker-trigger').title, /src\/a\.ts · L1–1/)
    assert.match(f.container.querySelector('.file-preview-text').getAttribute('aria-label'), /L1–1/)
    assert.deepEqual(f.sidebar.snapshot().tabs[0].item.selection.range, { start: 1, end: 2 }, 'display ranges do not rewrite the original chip guard')
    more.click(); await tick()
    start.value = ''; start.dispatch('input'); end.value = ''; end.dispatch('input'); range.querySelector('button').click()
    await tick()
    assert.deepEqual(f.requests.at(-1).selection, { kind: 'project-file', path: 'src/a.ts' })
    assert.equal(f.container.querySelector('.file-tab').textContent, 'src/a.ts')
    assert.equal(f.toolbar.querySelector('.file-tab-context').hidden, true)
    assert.equal(f.container.querySelector('.file-preview-heading').title, 'src/a.ts · 整文件')
    assert.match(f.container.querySelector('.file-tab-close').getAttribute('aria-label'), /整文件/)
    f.state.position = { viewNodeId: 'next-parent' }; f.sidebar.refresh()
    more.click(); await tick()
    f.container.querySelector('.file-preview-actions').children.at(-1).click()
    assert.equal(f.applied.at(-1).parentNodeId, 'next-parent')
    assert.deepEqual(f.applied.at(-1).item.selection, { kind: 'project-file', path: 'src/a.ts' })
    assert.equal(f.container.querySelector('.file-preview-text').textContent, '<script>plain text</script>')
  } finally { await f.sidebar.dispose() }
})

test('tree filtering keeps loaded ancestors and pagination without new reads, and clears on session switch', async () => {
  const f = fixture({ treeApi(url, body) {
    if (url.endsWith('/open')) return { cursorId: `cursor-${body.path || 'root'}`, page: 0, path: body.path,
      entries: body.path ? [{ name: 'a.ts', path: 'src/a.ts', kind: 'file' }, { name: 'b.ts', path: 'src/b.ts', kind: 'file' }]
        : [{ name: 'src', path: 'src', kind: 'directory' }, { name: 'README.md', path: 'README.md', kind: 'file' }], nextPage: 1 }
    return {}
  } })
  try {
    await tick()
    const entry = path => f.container.querySelectorAll('.file-tree-entry').find(button => button.dataset.treePath === path)
    entry('src').click(); await tick()
    assert.equal(entry('src').getAttribute('aria-selected'), 'true')
    entry('src/a.ts').click(); await tick()
    assert.equal(entry('src/a.ts').getAttribute('aria-selected'), 'true')
    const filter = f.container.querySelector('.file-tree-filter').querySelector('input'), count = f.treeRequests.length
    filter.focus(); filter.value = 'A.TS'; filter.dispatch('input'); await tick()
    assert.deepEqual(f.container.querySelectorAll('.file-tree-entry').map(button => button.dataset.treePath), ['src', 'src/a.ts'])
    assert.equal(f.document.activeElement, filter)
    assert.equal(f.treeRequests.length, count, 'filtering never scans another directory')
    assert.equal(f.container.querySelectorAll('.file-tree-more').length, 2)
    filter.value = 'not-loaded'; filter.dispatch('input')
    assert.deepEqual(f.container.querySelectorAll('.file-tree-entry').map(button => button.dataset.treePath), ['src'])
    assert.equal(f.container.querySelectorAll('.file-tree-more').length, 2, 'expanded-directory and root pagination remain available')
    assert.match(f.container.querySelector('.file-tree-status').textContent, /没有匹配项/)
    filter.dispatch('keydown', { key: 'Escape', stopPropagation() {} })
    assert.equal(filter.value, '')
    assert.equal(f.container.querySelectorAll('.file-tree-entry').length, 4)
    entry('src').click(); await tick()
    assert.deepEqual(f.sidebar.snapshot().treeExpanded, [])
    const closedReadCount = f.treeRequests.length
    filter.value = 'a.ts'; filter.dispatch('input'); await tick()
    assert.deepEqual(f.container.querySelectorAll('.file-tree-entry').map(button => button.dataset.treePath), ['src', 'src/a.ts'])
    assert.equal(entry('src').getAttribute('aria-expanded'), 'true')
    assert.deepEqual(f.sidebar.snapshot().treeExpanded, [], 'filter expansion does not overwrite saved branches')
    assert.equal(f.treeRequests.length, closedReadCount, 'filtering a collapsed cached branch owns no new cursor')
    assert.equal(f.container.querySelectorAll('.file-tree-more').length, 1, 'released cached branches expose no stale continuation')
    filter.value = ''; filter.dispatch('input'); entry('src').click(); await tick()
    f.open('history', { id: 'historical', file, selection: { kind: 'snapshot', snapshotId: file.snapshotId } }); await tick()
    assert.equal(entry('src/a.ts').getAttribute('aria-selected'), 'false', 'history is never presented as the current project file')
    filter.value = 'README'; filter.dispatch('input')
    f.sidebar.setSession(ref('b'), { ...f.controller, snapshot: () => ({ ...f.state, session: { ...f.state.session, id: 'b', projectId: 'p-b' } }) })
    await tick()
    assert.equal(filter.value, '')
    assert.equal(f.container.querySelector('.file-preview-empty').hidden, false)
    assert.equal(f.treeRequests.some(request => request.url.startsWith('/sessions/b/')), true)
  } finally { await f.sidebar.dispose() }
})

test('directory split fitting preserves session widths, supports keyboard and pointer, and stops when hidden', async () => {
  const previousObserver = globalThis.ResizeObserver, observers = []
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback; observers.push(this) }
    observe(target) { this.target = target }
    disconnect() { this.disconnected = true }
  }
  const f = fixture({ projectLabel: current => `设备 · ${current.projectId}`, treeApi(url, body) {
    if (url.endsWith('/open')) return { cursorId: 'root', page: 0, path: body.path, nextPage: null,
      entries: [{ name: 'next.ts', path: 'next.ts', kind: 'file' }] }
    return {}
  } })
  try {
    const split = f.container.querySelector('.file-sidebar-split'), separator = f.container.querySelector('.file-tree-separator')
    const collapse = f.toolbar.querySelector('.file-pathbar-actions').children.at(-1)
    assert.equal(f.toolbar.querySelector('.file-preview-heading').textContent, '设备 · p-a', 'scope is visible before a file opens')
    assert.equal(clampFileTreeWidth(360, 500), 219)
    separator.dispatch('keydown', { key: 'ArrowLeft' })
    assert.equal(f.sidebar.snapshot().treeWidth, 230)
    separator.dispatch('keydown', { key: 'End' })
    assert.equal(f.sidebar.snapshot().treeWidth, 319, 'reader keeps 280px and a 1px divider inside the 600px split')
    const saved = f.sidebar.snapshot()
    split.width = 500; observers[0].callback()
    assert.equal(split.style.values['--file-tree-width'], '219px')
    assert.equal(f.sidebar.snapshot().treeWidth, 319, 'automatic fitting preserves the preference')
    split.width = 600; observers[0].callback(); separator.dispatch('dblclick')
    assert.equal(f.sidebar.snapshot().treeWidth, 220)
    separator.dispatch('pointerdown', { button: 0, pointerId: 7, clientX: 350 })
    separator.dispatch('pointermove', { pointerId: 7, clientX: 330 })
    assert.equal(f.sidebar.snapshot().treeWidth, 240)
    assert.equal(split.classList.contains('is-resizing'), true)
    f.sidebar.setVisible(false)
    assert.equal(split.classList.contains('is-resizing'), false)
    assert.equal(separator.pointerId, undefined)
    separator.dispatch('pointermove', { pointerId: 7, clientX: 200 })
    assert.equal(f.sidebar.snapshot().treeWidth, 240)
    f.sidebar.setVisible(true); split.width = 390; separator.focus(); observers[0].callback()
    assert.equal(separator.hidden, true); assert.equal(f.document.activeElement, collapse)
    separator.dispatch('keydown', { key: 'Home' })
    assert.equal(f.sidebar.snapshot().treeWidth, 240, 'narrow layout ignores inner resizing')
    const tree = f.content.querySelector('.file-tree-section')
    assert.equal(tree.hidden, false, 'with no file open the narrow panel starts in the directory')
    f.open('current', { id: 'first', selection: { kind: 'project-file', path: 'first.ts' } })
    await tick()
    assert.equal(tree.hidden, true)
    assert.equal(collapse.getAttribute('aria-expanded'), 'false')
    assert.equal(f.sidebar.snapshot().treeCollapsed, false, 'narrow reading mode keeps the wide directory preference')
    collapse.click(); await tick()
    assert.equal(tree.hidden, false)
    assert.equal(collapse.getAttribute('aria-expanded'), 'true')
    tree.querySelector('input').dispatch('keydown', { key: 'Escape' })
    assert.equal(tree.hidden, true)
    assert.equal(f.document.activeElement, collapse)
    collapse.click(); await tick()
    tree.querySelector('.file-tree-entry').click(); await tick()
    assert.equal(tree.hidden, true)
    assert.equal(f.requests.at(-1).selection.path, 'next.ts')
    split.width = 600; observers[0].callback()
    assert.equal(tree.hidden, false)
    assert.equal(separator.hidden, false)
    assert.equal(f.sidebar.snapshot().treeWidth, 240)
    collapse.click()
    assert.equal(tree.hidden, true)
    assert.equal(separator.hidden, true)
    assert.equal(split.classList.contains('tree-collapsed'), true)
    collapse.click(); assert.equal(separator.hidden, false)
    f.sidebar.setSession(ref('b'), { ...f.controller })
    assert.equal(f.sidebar.snapshot().treeWidth, 220)
    assert.equal(f.toolbar.querySelector('.file-preview-heading').textContent, '设备 · p-b')
    f.sidebar.setSession(ref('a'), f.controller, saved)
    assert.equal(f.sidebar.snapshot().treeWidth, 319)
    await f.sidebar.dispose(); assert.equal(observers[0].disconnected, true)
  } finally {
    await f.sidebar.dispose()
    if (previousObserver === undefined) delete globalThis.ResizeObserver; else globalThis.ResizeObserver = previousObserver
  }
})

test('explicit expansion can read while filtering and an empty reread replaces cached rows', async () => {
  let children = [{ name: 'a.ts', path: 'src/a.ts', kind: 'file' }]
  const f = fixture({ treeApi(url, body) {
    if (url.endsWith('/open')) return { cursorId: `tree-${body.path || 'root'}`, page: 0, path: body.path,
      entries: body.path ? children : [{ name: 'src', path: 'src', kind: 'directory' }], nextPage: null }
    return {}
  } })
  try {
    await tick()
    const entry = path => f.container.querySelectorAll('.file-tree-entry').find(button => button.dataset.treePath === path)
    const filter = f.container.querySelector('.file-tree-filter').querySelector('input')
    filter.value = 'src'; filter.dispatch('input')
    assert.equal(f.treeRequests.filter(request => request.url.endsWith('/open')).length, 1)
    entry('src').click(); await tick()
    assert.equal(f.treeRequests.filter(request => request.url.endsWith('/open')).length, 2)
    assert.ok(entry('src/a.ts'), 'an explicit filtered expansion reads through the existing tree client')
    filter.value = ''; filter.dispatch('input'); entry('src').click(); await tick()
    children = []; entry('src').click(); await tick(); entry('src').click(); await tick()
    filter.value = 'a.ts'; filter.dispatch('input')
    assert.equal(entry('src/a.ts'), undefined, 'a successful empty refresh cannot resurrect older rows')
    assert.match(f.container.querySelector('.file-tree-status').textContent, /没有匹配项/)
  } finally { await f.sidebar.dispose() }
})

test('a bounded remote tree reports incomplete browsing and directs the user to search or a file path', async () => {
  const f = fixture({ messageFor: apiMessageFor, treeApi(url) {
    if (url.endsWith('/open')) throw Object.assign(new Error('file-tree-truncated'), { status: 413, code: 'file-tree-truncated' })
    return {}
  } })
  try {
    await tick()
    const text = f.container.querySelector('.file-tree-status').textContent
    assert.match(text, /未完整列出/)
    assert.match(text, /文件搜索.*文件路径/)
    assert.equal(f.container.querySelector('.file-tree-more'), undefined)
    assert.equal(f.container.querySelector('.file-tree-retry').textContent, '重试')
    assert.equal(text.includes('此目录为空'), false)
  } finally { await f.sidebar.dispose() }
})

test('only an explicit draft update replaces its snapshot and keeps the captured chip identity', async () => {
  const f = fixture(), original = { id: 'original', file, selection: { kind: 'snapshot', snapshotId: file.snapshotId } }
  f.state.files = [original]
  try {
    f.open('draft', original); await tick()
    const actions = f.container.querySelector('.file-preview-actions')
    assert.equal(actions.children[0].textContent, '更新为当前文件')
    actions.children[0].click(); await tick()
    assert.equal(f.applied.length, 1); assert.equal(f.applied[0].item.id, original.id)
    assert.deepEqual(f.applied[0].expectedItem, original)
    assert.deepEqual(f.state.files[0].selection, { kind: 'project-file', path: file.path })
    f.open('history', original); await tick()
    assert.equal(actions.children[0].textContent, '查看当前文件')
    actions.children[0].click(); await tick()
    assert.equal(f.applied.length, 1, 'viewing current bytes from history cannot rewrite the draft or history')
    assert.ok(f.sidebar.snapshot().tabs.some(tab => tab.kind === 'history' && tab.item.selection.kind === 'snapshot'))
  } finally { await f.sidebar.dispose() }
})

const readonlySessions = [
  ['legacy', { historyMode: 'dialogue-v1' }],
  ['archived', { archivedAt: '2026-10-02T00:00:00.000Z' }],
]
for (const [kind, session] of readonlySessions) test(`${kind} conversations browse and preview project files while all draft reference writes stay blocked`, async () => {
  const f = fixture({ session, treeApi(url, body) {
    if (url.endsWith('/close')) return {}
    if (url.endsWith('/open')) return { cursorId: `tree-${body.path || 'root'}`, page: 0, path: body.path, nextPage: null,
      entries: body.path === '' ? [{ name: 'src', path: 'src', kind: 'directory' }] : [{ name: 'a.ts', path: 'src/a.ts', kind: 'file' }] }
    throw Error(`unexpected ${url}`)
  } })
  const original = { id: 'original', file, selection: { kind: 'snapshot', snapshotId: file.snapshotId } }
  f.state.files = [original]
  try {
    await tick()
    f.container.querySelectorAll('.file-tree-entry').find(button => button.dataset.treePath === 'src').click()
    await tick()
    f.container.querySelectorAll('.file-tree-entry').find(button => button.dataset.treePath === 'src/a.ts').click()
    await tick()
    assert.ok(f.treeRequests.some(request => request.url.endsWith('/open') && request.body.path === 'src'))
    assert.deepEqual(f.requests.at(-1).selection, { kind: 'project-file', path: 'src/a.ts' })
    assert.equal(f.container.querySelector('.file-preview-text').textContent, '<script>plain text</script>')
    const range = f.container.querySelector('.file-preview-range'), [start, end] = range.querySelectorAll('input')
    start.value = '1'; start.dispatch('input'); end.value = '1'; end.dispatch('input'); range.querySelector('button').click()
    await tick()
    assert.deepEqual(f.requests.at(-1).selection.range, { start: 1, end: 1 }, 'read-only views can inspect a narrower range')
    const actions = f.container.querySelector('.file-preview-actions')
    assert.equal(actions.children.at(-1).disabled, true)
    actions.children.at(-1).click()
    f.open('draft', original); await tick()
    assert.equal(f.container.querySelector('.file-preview-text').textContent, 'immutable bytes')
    assert.equal(actions.children[0].textContent, '更新为当前文件')
    assert.equal(actions.children[0].disabled, true)
    actions.children[0].click(); actions.children.at(-1).click()
    f.open('history', original); await tick()
    assert.equal(actions.children[0].textContent, '查看当前文件')
    assert.equal(actions.children[0].disabled, false, 'opening current bytes from history is still a read')
    actions.children[0].click(); await tick()
    assert.equal(f.container.querySelector('.file-preview-text').textContent, '<script>plain text</script>')
    assert.ok(f.sidebar.snapshot().tabs.some(tab => tab.kind === 'history' && tab.item.selection.kind === 'snapshot'))
    assert.equal(actions.children.at(-1).disabled, true)
    assert.equal(f.applied.length, 0)
    assert.deepEqual(f.state.files, [original])
  } finally { await f.sidebar.dispose() }
})

test('read-only transitions invalidate old @ confirmation while keeping draft and historical previews accessible', async t => {
  const previousDocument = globalThis.document
  t.mock.method(globalThis, 'setTimeout', callback => { queueMicrotask(callback); return 0 })
  try {
    for (const [kind, session] of readonlySessions) await t.test(kind, async () => {
      const dom = documentFixture(), opened = [], writes = [], searches = []
      globalThis.document = dom.document
      const compose = dom.document.createElement('form'), input = dom.document.createElement('textarea'), actions = dom.document.createElement('div')
      actions.className = 'actions'; compose.append(input, actions); dom.container.append(compose)
      const original = { id: 'original', file, selection: { kind: 'snapshot', snapshotId: file.snapshotId } }
      const state = { session: { id: 'a', historyMode: 'native-local-v1' }, position: { viewNodeId: null }, files: [original], loading: false, busy: false }
      const controller = { snapshot: () => state, searchFiles: async query => { searches.push(query); return { paths: ['src/a.ts'], incomplete: false } },
        fileMessage: error => error.message, setFiles: value => writes.push(value) }
      const view = createFileView(compose, input, controller, ref('a'), request => opened.push(request))
      try {
        view.render(state); input.value = '@src'; input.selectionStart = 4; input.dispatch('input'); await tick()
        const oldCandidate = compose.querySelectorAll('button').find(button => button.getAttribute('role') === 'option')
        assert.ok(oldCandidate)
        state.session = { ...state.session, ...session }; view.render(state)
        assert.equal(compose.querySelector('.attach-files').disabled, true)
        oldCandidate.click()
        assert.equal(view.keydown({ key: 'Enter', isComposing: false, preventDefault() {} }), false)
        input.value = '@readonly'; input.selectionStart = 9; input.dispatch('input'); await tick()
        assert.equal(searches.length, 1)
        assert.equal(opened.length, 0, 'an old candidate cannot confirm after the conversation becomes read-only')
        const chip = compose.querySelector('.draft-file')
        assert.equal(chip.querySelectorAll('button').at(-1).disabled, true)
        chip.querySelectorAll('button').at(-1).click()
        chip.querySelector('button').click()
        assert.equal(opened.at(-1).kind, 'draft'); assert.equal(opened.at(-1).mention, undefined)
        view.snapshotButton(file).click()
        assert.equal(opened.at(-1).kind, 'history'); assert.equal(opened.at(-1).mention, undefined)
        assert.equal(input.value, '@readonly')
        assert.deepEqual(state.files, [original]); assert.deepEqual(writes, [])
      } finally { view.dispose() }
    })
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

test('late preview responses cannot replace another tab or session and disposal joins actual read exit', async () => {
  const jobs = [], f = fixture({ read(selection) { const job = deferred(); jobs.push({ selection, job }); return job.promise } })
  const open = path => f.open('current', { id: path, selection: { kind: 'project-file', path } })
  open('a.ts'); open('b.ts'); assert.equal(f.requests[0].signal.aborted, true)
  jobs[1].job.resolve(preview(jobs[1].selection, 'b bytes')); await tick()
  assert.equal(f.container.querySelector('.file-preview-text').textContent, 'b bytes')
  f.sidebar.setSession(ref('b'), { ...f.controller, snapshot: () => ({ ...f.state, session: { ...f.state.session, id: 'b', projectId: 'p-b' } }) })
  assert.equal(f.container.querySelector('.file-preview-text').textContent, '')
  let exited = false; const disposal = f.sidebar.dispose().then(() => { exited = true })
  await tick(); assert.equal(exited, false)
  jobs[0].job.resolve(preview(jobs[0].selection, 'late a bytes')); await disposal
  assert.equal(exited, true)
  assert.equal(f.changed.some(row => row.sessionId === 'b' && row.value.tabs.length), false)
  assert.equal(f.treeRequests.some(row => row.url.endsWith('/cancel')), false)
})

test('a hidden sidebar retains descriptions and joins a late directory cursor before disposal', async () => {
  const opened = deferred(), closed = deferred()
  const f = fixture({ treeApi(url) { if (url.endsWith('/open')) return opened.promise; if (url.endsWith('/close')) return closed.promise } })
  await tick()
  f.sidebar.setVisible(false)
  assert.equal(f.treeRequests[0].signal.aborted, true)
  let exited = false; const disposal = f.sidebar.dispose().then(() => { exited = true })
  opened.resolve({ cursorId: 'late-tree', path: '', page: 0, entries: [], nextPage: 1 }); await tick()
  assert.equal(exited, false)
  assert.deepEqual(f.treeRequests.at(-1).body, { cursorId: 'late-tree' })
  closed.resolve({}); await disposal
})

const htmlItem = (path = 'demo/上海.html') => ({ id: 'html', selection: { kind: 'project-file', path } })
const htmlResult = (source = '<canvas></canvas>') => ({ previewId: crypto.randomUUID(), source })
function htmlFixture(read) {
  const pages = []
  const f = fixture({ treeApi(url, body, signal) {
    if (url.endsWith('/html')) { pages.push({ url, body, signal }); return read ? read(pages.length) : htmlResult() }
    if (url.endsWith('/open')) return { cursorId: 'root', path: '', page: 0, nextPage: null, entries: [{ name: 'test.HTM', path: 'test.HTM', kind: 'file' }] }
    return {}
  } })
  const find = selector => f.container.querySelector(selector)
  const [page, source] = find('.file-preview-modes').children
  const [, reload, expand, apply] = find('.file-preview-actions').children
  return { ...f, pages, page, source, reload, expand, apply, find, frame: () => find('iframe') }
}

test('HTML previews keep the query off disk reads, run only in a sandbox and display full source without enabling oversized references', async () => {
  const content = '<!doctype html>' + '中'.repeat(70_000) + '<script>test()</script>'
  const f = htmlFixture(() => htmlResult(content))
  try {
    f.open('current', htmlItem(), { query: '?psy=1#demo' }); await tick()
    assert.equal(f.pages[0].url, '/sessions/a/project-files/html')
    assert.deepEqual(f.pages[0].body, { path: 'demo/上海.html' })
    assert.equal(f.requests.length, 0)
    const frame = f.frame()
    assert.equal(frame.getAttribute('sandbox'), 'allow-scripts')
    assert.equal(frame.referrerPolicy, 'no-referrer')
    assert.ok(frame.src.endsWith('/' + encodeURIComponent('上海.html') + '?psy=1#demo'))
    assert.equal(f.find('.file-preview-range').hidden, true)
    assert.equal(f.find('.file-preview-text').hidden, true)
    assert.equal(f.page.getAttribute('aria-pressed'), 'true')
    f.sidebar.refresh(); f.sidebar.refresh(); f.find('.file-picker-trigger').click(); f.find('.file-tab').click()
    assert.equal(f.frame(), frame, 'ordinary session repaint must preserve WebGL state')
    const pathbar = f.toolbar.querySelector('.file-pathbar'), body = f.find('.file-preview-body')
    f.find('.file-more-trigger').click(); await tick()
    f.expand.click(); await tick()
    assert.equal(body.classList.contains('file-preview-expanded'), true)
    assert.equal(body.contains(pathbar), true)
    assert.equal(f.find('.file-more-popover').matches(':popover-open'), false)
    assert.equal(f.expand.textContent, '退出全屏')
    f.find('.file-more-trigger').click(); await tick()
    assert.equal(f.document.activeElement, f.reload)
    f.reload.dispatch('keydown', { key: 'Escape' })
    assert.equal(f.find('.file-more-popover').matches(':popover-open'), false)
    assert.ok(body.matches(':popover-open'), 'the first Escape only dismisses the nested menu')
    body.dispatch('keydown', { key: 'Escape' })
    assert.equal(f.expand.textContent, '全屏')
    assert.equal(f.toolbar.contains(pathbar), true)
    assert.equal(f.frame(), frame)
    f.source.click()
    assert.equal(f.frame(), undefined)
    assert.equal(f.pages[0].signal.aborted, true)
    assert.equal(f.find('.file-preview-text').textContent, content)
    assert.equal(f.find('.file-preview-text').hidden, false)
    assert.equal(f.apply.disabled, true)
    assert.equal(f.source.getAttribute('aria-pressed'), 'true')
    const range = f.find('.file-preview-range'), [start, end] = range.querySelectorAll('input')
    start.value = '1'; start.dispatch('input'); end.value = '1'; end.dispatch('input'); range.querySelector('button').click()
    await tick(); f.apply.click()
    assert.deepEqual(f.applied[0].item.selection, { kind: 'project-file', path: 'demo/上海.html', range: { start: 1, end: 1 } })
    assert.doesNotMatch(JSON.stringify([f.changed, f.sidebar.snapshot()]), /\?psy=|sandbox-assets|<script>/)
  } finally { await f.sidebar.dispose() }
})

test('the file tree opens HTML, reload replaces the frame and tabs, visibility and disposal release it', async () => {
  const f = htmlFixture()
  try {
    await tick(); f.find('.file-tree-entry').click(); await tick()
    const first = f.frame()
    assert.ok(first.src.endsWith('/test.HTM'))
    f.reload.click(); assert.equal(f.frame(), undefined); await tick()
    assert.notEqual(f.frame().src, first.src)
    f.source.click(); assert.equal(f.frame(), undefined)
    f.page.click(); await tick(); assert.ok(f.frame())
    f.open('current', htmlItem('index.ts')); await tick(); assert.equal(f.frame(), undefined)
    f.find('.file-picker-trigger').click(); f.find('.file-tab').click(); await tick(); assert.ok(f.frame())
    f.expand.click(); f.sidebar.setVisible(false); assert.equal(f.frame(), undefined)
    assert.equal(f.expand.textContent, '全屏')
    f.sidebar.setVisible(true); await tick(); assert.ok(f.frame())
    f.find('.file-picker-trigger').click(); f.find('.file-tab-close').click(); await tick(); assert.equal(f.frame(), undefined)
    f.open('current', htmlItem()); await tick(); assert.ok(f.frame())
  } finally { await f.sidebar.dispose() }
  assert.ok(f.pages.every(page => page.signal.aborted))
})

test('narrow preview mode switches transfer focus to the remaining visible action', async t => {
  const f = htmlFixture()
  t.after(() => f.sidebar.dispose())
  f.find('.file-sidebar-split').width = 320
  f.open('current', htmlItem()); await tick()
  f.source.focus(); f.source.click()
  assert.equal(f.document.activeElement, f.page)
  f.page.click(); await tick()
  assert.equal(f.document.activeElement, f.source)
})

test('restored HTML descriptors, references, line ranges and historical snapshots never execute scripts automatically', async () => {
  const f = htmlFixture()
  try {
    f.open('current', htmlItem(), { query: '?psy=1' }); await tick()
    const saved = f.sidebar.snapshot()
    f.sidebar.setSession(undefined, undefined)
    f.sidebar.setSession(ref('a'), f.controller, saved); await tick()
    assert.equal(f.frame(), undefined)
    assert.equal(f.source.getAttribute('aria-pressed'), 'true')
    f.open('draft', htmlItem())
    f.open('current', htmlItem(), { mention: { start: 0, end: 2, text: '@x' } })
    f.open('current', htmlItem(), { sourceOnly: true })
    f.open('current', { id: 'text', selection: { ...htmlItem().selection, range: { start: 1, end: 1 } } })
    f.open('history', { id: 'old', selection: { kind: 'snapshot', snapshotId: file.snapshotId }, file: { ...file, path: 'test.html' } })
    await tick()
    assert.equal(f.find('.file-preview-modes').hidden, true)
    assert.equal(f.find('.file-preview-text').textContent, 'immutable bytes')
    f.find('.file-preview-actions').children[0].click(); await tick()
    assert.equal(f.find('.file-preview-text').textContent, '<script>plain text</script>')
    assert.equal(f.pages.length, 1)
    assert.equal(f.frame(), undefined)
  } finally { await f.sidebar.dispose() }
})

test('failed HTML opens allow text fallback and stale HTML responses cannot mount a frame', async () => {
  const delayed = deferred()
  const f = htmlFixture(count => { if (count === 1) throw new Error('没有可用的预览'); return delayed.promise })
  f.open('current', htmlItem()); await tick()
  assert.match(f.find('.file-preview-detail').textContent, /没有可用的预览/)
  f.source.click(); await tick()
  assert.equal(f.find('.file-preview-text').textContent, '<script>plain text</script>')
  f.page.click()
  f.open('current', htmlItem('file.ts')); await tick()
  assert.equal(f.pages[1].signal.aborted, true)
  let done = false
  const exit = f.sidebar.dispose().then(() => { done = true })
  await tick(); assert.equal(done, false)
  delayed.resolve(htmlResult()); await exit
  assert.equal(f.frame(), undefined)
})

function documentResult(contentType, value) {
  const bytes = Buffer.from(value)
  return { contentType, byteLength: bytes.byteLength, base64: bytes.toString('base64') }
}
function documentFixtureForFile(read, decode) {
  const reads = []
  const f = fixture({ treeApi(url, body, signal) {
    if (url.endsWith('/open')) return { cursorId: 'tree', page: 0, path: body.path, entries: [], nextPage: null }
    if (url.endsWith('/close')) return {}
    assert.ok(url.startsWith('/sessions/a/project-files/document?path='))
    assert.equal(body, undefined)
    const path = new URL(url, 'http://local').searchParams.get('path')
    reads.push({ path, signal })
    return read(path)
  } })
  const create = f.document.createElement
  f.document.createElement = tag => {
    const node = create(tag)
    if (tag === 'img') Object.assign(node, { naturalWidth: 800, naturalHeight: 400, decode: decode ?? (async () => {}) })
    return Object.assign(node, { clientWidth: 400, clientHeight: 300 })
  }
  const find = selector => f.container.querySelector(selector)
  const [page, source] = find('.file-preview-modes').children
  const [, reload, expand, apply] = find('.file-preview-actions').children
  return { ...f, reads, page, source, reload, expand, apply, find, openPath: (path, extra) => f.open('current', { id: path, selection: { kind: 'project-file', path } }, extra) }
}

test('Markdown uses the full inert document and resolves explicit links relative to its directory without prefetching', async t => {
  const md = '\uFEFF# 标题\r\n\r\n**强调** [数据](./子目录/a.json) ![图](plot.svg) [越界](../denied.md)\n\n<script>unsafe()</script>\n\n' + '末'.repeat(24_000)
  const f = documentFixtureForFile(path => path.endsWith('.json') ? documentResult('application/json', '{"value":1}') : documentResult('text/markdown', md))
  t.after(() => f.sidebar.dispose())
  f.openPath('项目 文档/说明.MARKDOWN'); await tick()
  const view = f.find('.file-document-preview')
  assert.equal(view.querySelector('h1').textContent, '标题')
  assert.equal(view.querySelector('strong').textContent, '强调')
  assert.match(view.textContent, /<script>unsafe\(\)<\/script>/)
  for (const tag of ['img', 'script', 'iframe']) assert.equal(view.querySelector(tag), undefined)
  assert.deepEqual(view.querySelectorAll('[data-project-file]').map(node => node.dataset.projectFile), ['项目 文档/子目录/a.json', '项目 文档/plot.svg'])
  assert.equal(f.reads.length, 1)
  assert.equal(f.apply.disabled, true)
  f.source.click()
  assert.equal(f.find('.file-preview-text').textContent, md)
  assert.match(f.find('.file-preview-detail').textContent, /缩小行范围/)
  f.page.click()
  assert.equal(f.reads.length, 1, 'switching modes preserves the exact version')
  f.find('.file-document-preview').querySelector('[data-project-file]').click(); await tick()
  assert.equal(f.reads[1].path, '项目 文档/子目录/a.json')
  assert.equal(f.find('.file-json-number').textContent, '1')
  assert.doesNotMatch(JSON.stringify(f.sidebar.snapshot()), /末|unsafe|base64/)
})

test('JSON toggles preserve original tokens and panel repaints preserve disclosure state, with source fallback on parse failure', async t => {
  const source = '{ "large": 9007199254740993, "parts": [false,null] }\n'
  let value = source
  const f = documentFixtureForFile(() => documentResult('application/json', value))
  t.after(() => f.sidebar.dispose())
  f.openPath('a.json'); await tick()
  assert.equal(f.page.textContent, '格式化')
  const details = f.find('details')
  details.open = false; f.sidebar.refresh()
  assert.equal(f.find('details'), details); assert.equal(details.open, false)
  f.source.click()
  assert.equal(f.find('.file-preview-text').textContent, source)
  f.page.click(); assert.equal(f.find('.file-json-number').textContent, '9007199254740993')
  f.apply.click()
  assert.deepEqual(f.applied[0].item.selection, { kind: 'project-file', path: 'a.json' })
  value = '{"invalid":}'; f.reload.click(); await tick()
  assert.equal(f.find('details'), undefined)
  assert.match(f.find('.file-preview-detail').textContent, /JSON 格式无效/)
  assert.equal(f.source.getAttribute('aria-pressed'), 'true')
  assert.equal(f.find('.file-preview-text').textContent, value)
  f.page.click()
  assert.equal(f.find('.file-preview-text').textContent, value)
  assert.equal(f.reads.length, 2)
})

test('SVG is decoded only in image mode, keeps its literal source and releases the decoder on mode or tab changes', async t => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" onload="x()"><script>x()</script><image href="https://invalid.example/"/></svg>'
  const f = documentFixtureForFile(path => path.endsWith('svg') ? documentResult('image/svg+xml', svg) : documentResult('image/png', [1, 2]))
  t.after(() => f.sidebar.dispose())
  f.openPath('a.svg'); await tick()
  const viewport = f.find('.file-image-viewport'), img = viewport.querySelector('img')
  assert.equal(img.src, 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'))
  for (const tag of ['iframe', 'svg', 'object', 'embed', 'script']) assert.equal(f.find(tag), undefined)
  assert.equal(img.style.width, '400px'); assert.equal(img.style.height, '200px')
  const [minus, actual, plus, fit] = f.find('.file-media-tools').children
  plus.click(); assert.equal(img.style.width, '500px')
  f.sidebar.refresh(); assert.equal(f.find('.file-image-viewport'), viewport)
  minus.click(); assert.equal(img.style.width, '400px')
  actual.click(); assert.equal(img.style.width, '800px')
  viewport.clientHeight = 120; fit.click(); assert.equal(img.style.width, '240px')
  const removed = t.mock.method(img, 'removeAttribute')
  f.source.click()
  assert.deepEqual(removed.mock.calls[0].arguments, ['src'])
  assert.equal(f.find('.file-image-viewport'), undefined)
  assert.equal(f.find('.file-preview-text').textContent, svg)
  f.page.click(); assert.equal(f.reads.length, 1)
  f.openPath('demo.png'); await tick()
  assert.equal(f.find('.file-preview-modes').hidden, true)
  assert.equal(f.find('.file-preview-range').hidden, true)
  assert.equal(f.apply.hidden, true); assert.equal(f.apply.disabled, true)
  f.expand.click(); f.sidebar.setVisible(false)
  assert.equal(f.find('.file-document-preview'), undefined)
  assert.equal(f.expand.textContent, '全屏')
  assert.doesNotMatch(JSON.stringify(f.changed), /base64|onload/)
})

test('incomplete, invalid or mislabelled responses cannot become rendered content', async t => {
  let response
  const f = documentFixtureForFile(() => response, async () => { throw new Error('bad image') })
  t.after(() => f.sidebar.dispose())
  for (response of [documentResult('text/html', '<script>'), { contentType: 'image/png', base64: '???=', byteLength: 2 },
    { ...documentResult('image/png', [1, 2]), byteLength: 3 }, { ...documentResult('image/png', [1]), byteLength: 10_485_761 }]) {
    f.openPath('a.png'); await tick()
    assert.equal(f.find('.file-document-preview'), undefined)
    assert.equal(f.find('.file-preview-detail').textContent, 'file-unavailable')
  }
  response = documentResult('image/png', [0]); f.openPath('a.png'); await tick()
  assert.match(f.find('.file-media-status').textContent, /无法解码/)
  response = documentResult('text/markdown', [255]); f.openPath('a.md'); await tick()
  assert.equal(f.find('.file-preview-detail').textContent, 'file-unsupported')
  f.source.click(); await tick()
  assert.equal(f.requests[0].selection.path, 'a.md')
})

test('draft, history, source-only searches and explicit line ranges keep the text reference read path', async t => {
  const f = documentFixtureForFile(() => { throw new Error('Unexpected whole document') })
  t.after(() => f.sidebar.dispose())
  const item = { id: 'a', selection: { kind: 'project-file', path: 'a.md' } }
  f.openPath('a.md', { sourceOnly: true }); await tick()
  assert.equal(f.source.getAttribute('aria-pressed'), 'true')
  f.open('current', { ...item, selection: { ...item.selection, range: { start: 1, end: 1 } } }); await tick()
  assert.equal(f.find('.file-preview-modes').hidden, true)
  f.open('draft', item); await tick()
  f.open('history', { id: 'fixed', file: { ...file, path: 'a.json' }, selection: { kind: 'snapshot', snapshotId: file.snapshotId } }); await tick()
  assert.equal(f.find('.file-preview-text').textContent, 'immutable bytes')
  assert.equal(f.find('.file-preview-modes').hidden, true)
  assert.equal(f.reads.length, 0)
})

test('sidebar aborts discarded reads, ignores their late results and joins pending image decode on disposal', async () => {
  const late = deferred(), decode = deferred()
  const f = documentFixtureForFile(path => path.endsWith('.md') ? late.promise : documentResult('image/png', [1]), () => decode.promise)
  f.openPath('old.md'); f.openPath('new.png'); await tick()
  assert.equal(f.reads[0].signal.aborted, true)
  assert.ok(f.find('.file-image-viewport'))
  let done = false
  const exit = f.sidebar.dispose().then(() => { done = true })
  late.resolve(documentResult('text/markdown', '# stale')); await tick()
  assert.equal(done, false)
  decode.reject(new Error('discarded'))
  await exit
  assert.equal(f.toolbar.children.length, 0)
  assert.equal(f.content.children.length, 0)
})

test('switching display modes during a complete read does not replace it with a bounded prefix or duplicate it', async t => {
  const held = deferred()
  const f = documentFixtureForFile(() => held.promise)
  t.after(() => f.sidebar.dispose())
  f.openPath('pending.json'); f.source.click(); f.page.click(); f.source.click()
  assert.equal(f.reads.length, 1); assert.equal(f.requests.length, 0)
  const source = JSON.stringify({ large: 'abc'.repeat(32_000) })
  held.resolve(documentResult('application/json', source)); await tick()
  assert.equal(f.find('.file-document-preview'), undefined)
  assert.equal(f.find('.file-preview-text').textContent, source)
  assert.equal(f.apply.disabled, true)
  f.page.click()
  assert.ok(f.find('.file-json-preview'))
  assert.equal(f.reads.length, 1)
})
