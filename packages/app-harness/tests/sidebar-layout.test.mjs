import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clampSidebarWidth, createSidebarStateStore, defaultSidebarState, fitSidebars, restoreSidebarState } from '../dist/web/sidebar-layout.js'
import { setupSidebarLayout } from '../dist/web/sidebar-client.js'

test('three-column fitting shrinks right before left and never changes desired widths', () => {
  assert.deepEqual(fitSidebars(1440, defaultSidebarState), {
    leftWidth: 240, rightWidth: 600, leftDocked: true, rightDocked: true, leftDrawer: false, rightDrawer: false, centerWidth: 598,
  })
  const desired = { ...defaultSidebarState, leftWidth: 360, rightWidth: 1500 }
  assert.equal(fitSidebars(1920, desired).rightWidth, 1238)
  assert.equal(fitSidebars(1920, desired).centerWidth, 320)
  assert.equal(fitSidebars(1200, desired).rightWidth, 518)
  assert.equal(fitSidebars(1200, desired).leftWidth, 360)
  assert.equal(fitSidebars(1000, desired).rightWidth, 320)
  assert.equal(fitSidebars(1000, desired).leftWidth, 358)
  assert.equal(fitSidebars(842, desired).centerWidth, 320)
  assert.equal(fitSidebars(841, desired).rightDrawer, true)
  assert.equal(desired.leftWidth, 360); assert.equal(desired.rightWidth, 1500)
})

test('collapsed sidebars reserve no space, while narrow containers use drawers', () => {
  const closed = { ...defaultSidebarState, leftExpanded: false, rightExpanded: false }
  assert.equal(fitSidebars(1024, closed).centerWidth, 1024)
  assert.equal(fitSidebars(800, { ...closed, rightExpanded: true }).rightDocked, true)
  for (const width of [760, 390, 0]) {
    const fit = fitSidebars(width, defaultSidebarState)
    assert.equal(fit.leftDrawer, true); assert.equal(fit.rightDrawer, true)
    assert.equal(fit.leftDocked, false); assert.equal(fit.rightDocked, false)
    assert.equal(fit.centerWidth, width)
  }
})

test('sidebar recovery and shared writes preserve independent session descriptors', () => {
  const records = new Map([['workspace', '{"version":1,"root":{"kind":"pane"}}'], ['workspace.sidebars.v1', '{broken']])
  const storage = { getItem: key => records.get(key) ?? null, setItem: (key, value) => records.set(key, value) }
  const store = createSidebarStateStore('workspace.sidebars.v1', { storage })
  assert.deepEqual(store.read(), defaultSidebarState)
  const session = { expanded: ['src'], tabs: [{ kind: 'current', path: 'src/a.ts' }] }
  store.update(state => ({ ...state, perSession: { ...state.perSession, 'device:session': session } }))
  store.update(state => ({ ...state, leftWidth: 300, rightWidth: 1100, rightExpanded: false }))
  assert.deepEqual(store.read().perSession['device:session'], session)
  assert.equal(store.read().rightWidth, 1100)
  assert.deepEqual(createSidebarStateStore('workspace.sidebars.v1', { storage }).read(), store.read())
  assert.equal(records.get('workspace'), '{"version":1,"root":{"kind":"pane"}}')
  assert.deepEqual(restoreSidebarState({ version: 99 }), defaultSidebarState)
  assert.equal(restoreSidebarState({ version: 1, leftWidth: 20, rightWidth: 1000 }).leftWidth, 200)
  assert.equal(clampSidebarWidth('right', NaN), 600)
})

test('disabled persistence retains in-memory preferences and notifies subscribers', () => {
  const failures = []
  const store = createSidebarStateStore('denied', { storage: { getItem() { throw Error('denied') }, setItem() { throw Error('denied') } }, onStorageError: error => failures.push(error.message) })
  const values = [], unsubscribe = store.subscribe(state => values.push(state.leftWidth))
  store.update(state => ({ ...state, leftWidth: 320 }))
  unsubscribe(); store.update(state => ({ ...state, leftWidth: 240 }))
  assert.deepEqual(values, [240, 320])
  assert.equal(store.read().leftWidth, 240)
  assert.deepEqual(failures, ['denied', 'denied'])
})

// This DOM fixture tests layout ownership without installing a browser dependency.
function domFixture(initialWidth) {
  const old = { HTMLElement: globalThis.HTMLElement, Node: globalThis.Node, ResizeObserver: globalThis.ResizeObserver }
  class Element extends EventTarget {
    constructor(id, parent = null) {
      super(); this.id = id; this.parentElement = parent; this.hidden = false; this.inert = false; this.tabIndex = 0
      this.dataset = {}; this.attributes = new Map(); this.targets = []; this.width = initialWidth
      this.style = { gridTemplateColumns: '', setProperty() {} }
    }
    querySelector(selector) { return this.elements?.get(selector.slice(1)) ?? null }
    append(element) { element.parentElement = this }
    querySelectorAll() { return this.targets }
    closest(selector) {
      if (selector === '.workspace') return this.parentElement
      if (selector === '[inert]') return this.inert ? this : this.parentElement?.closest(selector) ?? null
      return null
    }
    contains(element) { return this === element || this.targets.includes(element) }
    getBoundingClientRect() { return { width: this.width } }
    getClientRects() { return this.hidden ? [] : [{}] }
    matches(selector) { return selector === ':disabled' && !!this.disabled }
    setAttribute(key, value) { this.attributes.set(key, value) }
    removeAttribute(key) { this.attributes.delete(key) }
    getAttribute(key) { return this.attributes.get(key) }
    focus() { document.activeElement = this }
    setPointerCapture(id) { this.capture = id }
    releasePointerCapture() { this.capture = undefined }
    get isConnected() { return true }
  }
  globalThis.HTMLElement = Element; globalThis.Node = Element
  const document = new EventTarget(), root = new Element('root'), shell = new Element('workspace')
  root.ownerDocument = document; root.elements = new Map()
  for (const id of ['workspace-sidebar', 'file-sidebar', 'session-workspace', 'workspace-notices', 'sidebar-backdrop', 'toggle-sidebar', 'toggle-files',
    'sidebar-toggle-label', 'left-sidebar-separator', 'right-sidebar-separator', 'close-sidebar', 'close-files']) {
    root.elements.set(`agent--${id}`, new Element(`agent--${id}`, shell))
  }
  const element = id => root.elements.get(`agent--${id}`)
  element('workspace-sidebar').targets = [element('close-sidebar')]
  element('file-sidebar').targets = [element('close-files')]
  let observer
  globalThis.ResizeObserver = class { constructor(callback) { observer = this; this.callback = callback } observe() {} disconnect() { this.disconnected = true } }
  const store = createSidebarStateStore('test', { storage: { getItem: () => null, setItem() {} } })
  const layout = setupSidebarLayout(root, { storageKey: 'test', stateStore: store })
  const dispatch = (target, type, values = {}) => {
    const event = new Event(type, { cancelable: true }); for (const [key, value] of Object.entries(values)) Object.defineProperty(event, key, { value })
    target.dispatchEvent(event); return event
  }
  return {
    layout, store, element, shell, document, dispatch, observer: () => observer,
    width(value) { shell.width = value; observer.callback() },
    restore() { layout.dispose(); Object.assign(globalThis, old) },
  }
}

test('container drawers are exclusive, release inert and focus, and close on app deactivation', () => {
  const f = domFixture(390)
  try {
    assert.equal(f.layout.rightVisible(), false)
    assert.equal(f.element('toggle-files').getAttribute('aria-label'), '展开右侧栏')
    f.element('toggle-sidebar').focus(); f.dispatch(f.element('toggle-sidebar'), 'click')
    assert.equal(f.element('workspace-sidebar').hidden, false)
    assert.equal(f.element('session-workspace').inert, true)
    assert.equal(f.element('workspace-notices').parentElement, f.element('workspace-sidebar'))
    assert.equal(f.document.activeElement, f.element('close-sidebar'))
    f.layout.openRight()
    assert.equal(f.element('workspace-sidebar').hidden, true)
    assert.equal(f.layout.rightVisible(), true)
    assert.equal(f.element('toggle-files').getAttribute('aria-label'), '收起右侧栏')
    assert.equal(f.element('sidebar-backdrop').getAttribute('aria-label'), '收起右侧栏')
    assert.equal(f.element('workspace-notices').parentElement, f.element('file-sidebar'))
    f.dispatch(f.document, 'keydown', { key: 'Escape' })
    assert.equal(f.layout.rightVisible(), false); assert.equal(f.element('session-workspace').inert, false)
    assert.equal(f.element('workspace-notices').parentElement, f.element('session-workspace'))
    f.layout.openRight(); f.layout.setActive(false); f.layout.setActive(true)
    assert.equal(f.layout.rightVisible(), false)
    assert.equal(f.store.read().rightExpanded, true, 'closing a temporary drawer preserves desktop preference')
    f.width(1440)
    assert.equal(f.layout.rightVisible(), true)
    assert.equal(f.element('workspace-sidebar').hidden, false)
  } finally { f.restore() }
})

test('keyboard and pointer resizing persist preferences; zero-size and hidden-app observations do not rewrite layout', () => {
  const f = domFixture(1440)
  try {
    f.dispatch(f.element('left-sidebar-separator'), 'keydown', { key: 'ArrowRight' })
    assert.equal(f.store.read().leftWidth, 250)
    f.dispatch(f.element('right-sidebar-separator'), 'keydown', { key: 'ArrowLeft' })
    assert.equal(f.store.read().rightWidth, 610)
    f.dispatch(f.element('left-sidebar-separator'), 'pointerdown', { button: 0, pointerId: 1, clientX: 250 })
    f.dispatch(f.element('left-sidebar-separator'), 'pointermove', { pointerId: 1, clientX: 305 })
    f.dispatch(f.element('left-sidebar-separator'), 'pointerup', { pointerId: 1 })
    assert.equal(f.store.read().leftWidth, 305)
    f.dispatch(f.element('left-sidebar-separator'), 'pointerdown', { button: 0, pointerId: 2, clientX: 305 })
    f.document.hidden = true; f.dispatch(f.document, 'visibilitychange')
    assert.equal(f.element('left-sidebar-separator').capture, undefined)
    f.dispatch(f.element('left-sidebar-separator'), 'pointermove', { pointerId: 2, clientX: 330 })
    assert.equal(f.store.read().leftWidth, 305)
    const columns = f.shell.style.gridTemplateColumns
    f.width(0)
    assert.equal(f.shell.style.gridTemplateColumns, columns)
    f.layout.setActive(false); f.width(390)
    assert.equal(f.shell.style.gridTemplateColumns, columns)
    f.layout.setActive(true)
    assert.equal(f.shell.style.gridTemplateColumns, '0px 0px minmax(0, 1fr) 0px 0px')
    assert.equal(f.store.read().leftWidth, 305); assert.equal(f.store.read().rightWidth, 610)
    f.layout.dispose(); assert.equal(f.observer().disconnected, true)
  } finally { f.restore() }
})

test('right drag uses all space above the center minimum and window resizing preserves the chosen width', () => {
  const f = domFixture(1680)
  try {
    const right = f.element('right-sidebar-separator')
    assert.equal(right.getAttribute('aria-valuemax'), '1118')
    f.dispatch(right, 'pointerdown', { button: 0, pointerId: 1, clientX: 1079 })
    f.dispatch(right, 'pointermove', { pointerId: 1, clientX: 700 })
    assert.equal(f.store.read().rightWidth, 979)
    f.dispatch(right, 'pointermove', { pointerId: 1, clientX: 100 })
    f.dispatch(right, 'pointerup', { pointerId: 1 })
    assert.equal(f.store.read().rightWidth, 1118)
    assert.equal(f.shell.style.gridTemplateColumns, '240px 1px minmax(0, 1fr) 1px 1118px')

    f.width(1280)
    assert.equal(right.getAttribute('aria-valuemax'), '718')
    assert.equal(right.getAttribute('aria-valuenow'), '718')
    assert.equal(f.store.read().rightWidth, 1118)
    f.width(1920)
    assert.equal(right.getAttribute('aria-valuenow'), '1118')
    assert.equal(f.shell.style.gridTemplateColumns, '240px 1px minmax(0, 1fr) 1px 1118px')
  } finally { f.restore() }
})

test('right separator keys follow the effective width and account for the left sidebar and its divider', () => {
  const f = domFixture(1440)
  try {
    const right = f.element('right-sidebar-separator')
    f.dispatch(f.element('left-sidebar-separator'), 'keydown', { key: 'End' })
    assert.equal(f.store.read().leftWidth, 360)
    assert.equal(right.getAttribute('aria-valuemax'), '758')
    f.dispatch(right, 'keydown', { key: 'End' })
    assert.equal(f.store.read().rightWidth, 758)
    f.dispatch(f.element('toggle-sidebar'), 'click')
    assert.equal(right.getAttribute('aria-valuemax'), '1119')
    f.dispatch(right, 'keydown', { key: 'End' })
    assert.equal(f.store.read().rightWidth, 1119)
    f.dispatch(f.element('toggle-sidebar'), 'click')
    assert.equal(right.getAttribute('aria-valuenow'), '758')
    f.dispatch(right, 'keydown', { key: 'ArrowRight' })
    assert.equal(f.store.read().rightWidth, 748)
    f.dispatch(right, 'keydown', { key: 'Home' })
    assert.equal(f.store.read().rightWidth, 320)
  } finally { f.restore() }
})

test('project collapse survives a page reload and shared sidebar writes with independent device identities', () => {
  const records = new Map()
  const storage = { getItem: key => records.get(key) ?? null, setItem: (key, value) => records.set(key, value) }
  const key = 'workspace.sidebars.v1'
  const local = 'h:11111111-1111-1111-1111-111111111111:same-project'
  const remote = 'h:22222222-2222-2222-2222-222222222222:same-project'
  const store = createSidebarStateStore(key, { storage })
  store.update(state => ({ ...state, collapsedProjects: [local, remote] }))
  store.update(state => ({ ...state, leftWidth: 300, rightExpanded: false }))
  const session = { treeExpanded: ['src'], tabs: [{ kind: 'current', path: 'src/a.ts' }] }
  store.update(state => ({ ...state, perSession: { ...state.perSession, 'device:session': session } }))

  const reloaded = createSidebarStateStore(key, { storage })
  assert.deepEqual(reloaded.read().collapsedProjects, [local, remote])
  assert.equal(reloaded.read().leftWidth, 300)
  assert.equal(reloaded.read().rightExpanded, false)
  assert.deepEqual(reloaded.read().perSession['device:session'], session)
  reloaded.update(state => ({ ...state, collapsedProjects: state.collapsedProjects.filter(id => id !== local) }))
  assert.deepEqual(createSidebarStateStore(key, { storage }).read().collapsedProjects, [remote],
    'expanding a local project does not change the same project ID on another device')
})

test('old and damaged project-collapse fields recover without discarding other sidebar preferences', () => {
  const saved = { version: 1, leftWidth: 280, rightWidth: 520, leftExpanded: false, rightExpanded: true,
    perSession: { session: { treeExpanded: ['src'] } } }
  for (const value of [saved, ...[null, 'project-a', {}, [null, 1, '', 'x'.repeat(513)]].map(collapsedProjects => ({ ...saved, collapsedProjects }))]) {
    const restored = restoreSidebarState(value)
    assert.deepEqual(restored.collapsedProjects, [])
    assert.equal(restored.leftWidth, 280)
    assert.equal(restored.rightWidth, 520)
    assert.equal(restored.leftExpanded, false)
    assert.equal(restored.rightExpanded, true)
    assert.deepEqual(restored.perSession, saved.perSession)
  }
  const longest = 'x'.repeat(512)
  const collapsedProjects = ['project-a', null, 'project-a', '', 1, longest, 'x'.repeat(513), 'project-b']
  assert.deepEqual(restoreSidebarState({ ...saved, collapsedProjects }).collapsedProjects, ['project-a', longest, 'project-b'])
  assert.equal(collapsedProjects.length, 8, 'recovery does not mutate the saved input')
})

test('project-collapse preferences remain usable when browser storage fails', () => {
  const failures = [], updates = []
  const store = createSidebarStateStore('denied', {
    storage: { getItem() { throw Error('denied') }, setItem() { throw Error('denied') } },
    onStorageError: error => failures.push(error.message),
  })
  const unsubscribe = store.subscribe(state => updates.push(state.collapsedProjects))
  store.update(state => ({ ...state, collapsedProjects: ['project-a'] }))
  store.update(state => ({ ...state, leftWidth: 320 }))
  store.update(state => ({ ...state, perSession: { session: { tabs: [] } } }))
  unsubscribe()
  assert.deepEqual(store.read().collapsedProjects, ['project-a'])
  assert.equal(store.read().leftWidth, 320)
  assert.deepEqual(store.read().perSession, { session: { tabs: [] } })
  assert.deepEqual(updates, [[], ['project-a'], ['project-a'], ['project-a']])
  assert.deepEqual(failures, ['denied', 'denied', 'denied'])
})
