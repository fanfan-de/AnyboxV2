import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readDefaultComputer, writeDefaultComputer } from '../packages/app-harness/dist/web/project-directory-client.js'
import { settingsServices, setupSettingsNavigation, setupWorkspaceService } from '../packages/app-harness/dist/web/settings-client.js'

const sections = ['unavailable', 'workstation', 'computer', 'general', 'connections', 'archive', 'models', 'prompts', 'skills', 'tools', 'units']
const dataKey = name => name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())

/** Only the DOM operations owned by the settings navigation, without mounting business views. */
function fixture(t, options = {}) {
  const document = { activeElement: undefined }
  class Element extends EventTarget {
    constructor(tag) { super(); this.tagName = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.hidden = false; this.disabled = false; this.open = false; this.value = ''; this.textContent = ''; this.className = ''; this.parentElement = null }
    append(...children) { for (const child of children) { child.remove(); child.parentElement = this; this.children.push(child) } }
    cloneNode() {
      const copy = new Element(this.tagName)
      copy.dataset = { ...this.dataset }; copy.append(...this.children.map(child => child.cloneNode()))
      return copy
    }
    replaceChildren(...children) { for (const child of this.children) child.parentElement = null; this.children = []; this.append(...children) }
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this); this.parentElement = null }
    setAttribute(name, value) { this.attributes[name] = value; if (name.startsWith('data-')) this.dataset[dataKey(name)] = value }
    removeAttribute(name) { delete this.attributes[name] }
    getAttribute(name) { return this.attributes[name] ?? null }
    querySelectorAll(selector) {
      const matches = element => selector.startsWith('#') ? element.id === selector.slice(1)
        : selector.startsWith('.') ? element.className.split(/\s+/).includes(selector.slice(1))
        : selector.startsWith('[data-') ? dataKey(selector.slice(1, -1)) in element.dataset
        : element.tagName === selector
      return this.children.flatMap(child => [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)])
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
    focus() { document.activeElement = this }
    scrollIntoView() { this.scrolled = true }
    showModal() { this.open = true }
    close() { this.open = false }
    click() { if (!this.disabled) this.dispatchEvent(new Event('click')) }
  }
  document.createElement = tag => new Element(tag)
  document.body = new Element('body'); document.activeElement = document.body
  const previousDocument = globalThis.document; globalThis.document = document
  const el = (tag, id, text) => { const node = document.createElement(tag); if (id) node.id = id; if (text) node.textContent = text; return node }
  const root = el('div'), dialog = el('dialog', 'agent--settings-dialog'), content = el('div', 'agent--settings-content')
  const menu = el('button', 'agent--settings-menu'), context = el('span', 'agent--settings-context')
  menu.append(context); dialog.append(menu)
  const localGroup = el('div', 'agent--local-service'), remoteGroup = el('div', 'agent--remote-services')
  remoteGroup.hidden = true
  const pages = el('div', 'agent--service-pages'), home = el('button')
  home.dataset.settingsModule = 'service'
  const label = el('span'); label.append(el('b'), el('small')); home.append(label); localGroup.append(home, pages)
  dialog.append(localGroup, remoteGroup, el('div', 'agent--settings-target'), el('span', 'agent--target-name'), el('span', 'agent--target-status'))
  const device = el('select', 'agent--workspace-service'), computer = el('select', 'agent--settings-computer')
  const hint = el('p', 'agent--service-hint'), status = el('p', 'agent--computer-status'), blocked = el('p', 'agent--settings-blocked')
  const makeDefault = el('button', 'agent--set-default-computer'), connect = el('button', 'agent--manage-connections')
  const buttons = new Map(), panels = new Map()
  for (const section of sections) {
    const button = el('button'); button.dataset.settingsSection = section; buttons.set(section, button)
    const group = ['archive', 'connections', 'computer'].includes(section) ? dialog : pages
    group.append(button)
    const panel = el('section'); panel.dataset.settingsPanel = section; panel.hidden = true
    panels.set(section, panel); content.append(panel)
  }
  panels.get('unavailable').append(hint, connect)
  panels.get('workstation').append(makeDefault, status, el('p', 'agent--computer-hint'), el('h3', 'agent--workstation-title'), el('button', 'agent--refresh-computer'))
  content.append(blocked); dialog.append(computer, content); root.append(device, dialog)
  let active = true, refreshes = 0
  const changes = [], details = [], managed = []
  const connections = [{ id: 'local', instanceId: t.name, name: 'A' }, { id: 'remote', instanceId: 'B-' + t.name, name: '开发服务器' }]
  const fixed = { services: settingsServices(connections, ['running', 'running'], { instanceId: t.name }), selectedId: 'remote',
    refreshComputers() {}, openLocalComputer() {}, connectionBusy: () => false, isActive: () => active, canManage: () => true,
    manage(connection) { managed.push(connection?.id) },
    showComputer(id) { details.push(id) }, refreshArchive: () => { refreshes++ }, ...options }
  const lifetime = new AbortController()
  setupWorkspaceService(device, fixed.services, fixed.selectedId, id => { changes.push(id); return options.accept !== false }, lifetime.signal)
  const view = setupSettingsNavigation(root, fixed)
  const remote = remoteGroup.querySelector('button')
  t.after(() => { lifetime.abort(); view.dispose(); if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument })
  return { document, view, dialog, content, menu, context, device, computer, status, hint, blocked, makeDefault, connect, buttons, panels,
    pages, home, remote, remoteGroup, changes, managed, details,
    setActive(value) { active = value }, get refreshes() { return refreshes },
    pick(id) { computer.value = id; computer.dispatchEvent(new Event('change')) },
    select(id) { device.value = id; device.dispatchEvent(new Event('change')) },
    visible() { return [...panels].filter(([, panel]) => !panel.hidden).map(([section]) => section) },
  }
}

const local = { environmentId: 'local:computer', state: 'approved', origin: 'local', connectionState: 'on-demand' }
const linux = { environmentId: 'ab12cd34-worker', state: 'approved', origin: 'remote', connectionState: 'connected', platform: 'linux' }
const inventory = (...others) => ({ defaultEnvironmentId: local.environmentId, environments: [local, ...others] })

test('a trusted local connection stays fixed while only direct remote connections create entries', () => {
  const a = { id: 'a', instanceId: '1', name: 'A', endpoint: 'http://remote' }
  const b = { id: 'b', instanceId: '2', name: '本机服务', endpoint: 'http://127.0.0.1' }
  const c = { id: 'c', instanceId: '3', name: 'A', endpoint: 'http://another' }
  const connections = [b, a, c]
  const disabled = settingsServices(connections, ['running', 'offline', 'stopped'], { instanceId: null, status: { state: 'disabled', ownedConnectionId: a.id } })
  assert.deepEqual(disabled.map(item => item.connection?.id), ['a', 'b', 'c'])
  assert.equal(disabled[0].state, 'offline')
  assert.match(disabled[0].hint, /启动/)
  assert.match(disabled[1].name, /127.0.0.1/)
  assert.match(disabled[2].name, /another/)
  const standalone = settingsServices([b], ['running'], { instanceId: null })
  assert.equal(standalone[0].connection, undefined)
  assert.equal(standalone[1].local, false)
  const live = settingsServices(connections, ['running', 'offline', 'running'], { instanceId: '3', status: { ownedConnectionId: 'a' } })
  assert.equal(live[0].connection.id, 'c')
})

test('managing local or remote services never selects a workspace and each keeps its page', t => {
  let reset = 0
  const f = fixture(t, { resetModelsView() { reset++ } })
  f.view.openHome()
  assert.deepEqual(f.visible(), ['general'])
  assert.equal(f.home.querySelector('small').hidden, true)
  assert.equal(f.remote.querySelector('small').hidden, false)
  assert.equal(f.device.value, 'remote')
  assert.equal(f.context.textContent, '这台电脑 · Agent 服务')
  for (const page of ['models', 'tools', 'general', 'workstation', 'units', 'prompts']) {
    f.buttons.get(page).click()
    assert.deepEqual(f.visible(), [page])
    assert.equal(f.buttons.get(page).getAttribute('aria-current'), 'page')
  }
  assert.equal(reset, 1)
  f.remote.click()
  assert.equal(f.pages.parentElement, f.remote.parentElement)
  assert.equal(f.context.textContent, '开发服务器 · Agent 服务')
  assert.deepEqual(f.visible(), ['general'])
  f.buttons.get('models').click()
  f.buttons.get('archive').click()
  assert.ok(f.pages.hidden)
  assert.equal(f.refreshes, 1)
  f.buttons.get('computer').click()
  assert.deepEqual(f.visible(), ['computer'])
  f.home.click()
  assert.deepEqual(f.visible(), ['prompts'])
  assert.deepEqual(f.managed, ['local','remote','local'])
  assert.deepEqual(f.changes, [])
  f.dialog.close(); f.view.openHome()
  assert.deepEqual(f.visible(), ['general'])
  f.select('local')
  assert.deepEqual(f.changes, ['local'])
})

test('Skill management follows the inspected service and keeps a draft on that service when switching is blocked', t => {
  const reads = []
  let dirty = false
  const f = fixture(t, {
    refreshSkills() { reads.push(f.managed.at(-1)) },
    canManage() { if (dirty) f.view.open('skills'); return !dirty },
  })
  f.view.openHome()
  f.buttons.get('skills').click()
  assert.deepEqual(reads, ['local'])
  f.remote.click()
  f.buttons.get('skills').click()
  assert.deepEqual(reads, ['local', 'remote'])
  dirty = true
  f.buttons.get('connections').click()
  f.home.click()
  assert.deepEqual(f.visible(), ['skills'])
  assert.equal(f.view.snapshot().connectionId, 'remote')
  assert.equal(f.blocked.hidden, false)
  assert.deepEqual(f.managed, ['local', 'remote'])
  dirty = false
  f.home.click()
  assert.deepEqual(f.visible(), ['skills'])
  assert.equal(reads.at(-1), 'local')
  assert.deepEqual(f.changes, [])
})

test('single local and empty clients omit remote navigation and workspace switching', t => {
  let localOpens = 0
  const f = fixture(t, { services: settingsServices([], [], { instanceId: null }), selectedId: undefined, openLocalComputer: () => { localOpens++ } })
  f.view.openHome()
  assert.ok(f.remoteGroup.hidden && f.device.hidden)
  assert.deepEqual(f.visible(), ['connections'])
  f.home.click()
  assert.deepEqual(f.visible(), ['unavailable'])
  assert.match(f.hint.textContent, /没有可识别/)
  f.connect.click()
  assert.deepEqual(f.visible(), ['connections'])
  assert.equal(localOpens, 0)
  f.buttons.get('computer').click()
  assert.equal(localOpens, 1)
  assert.deepEqual(f.visible(), ['computer'])
})

test('compact navigation separates browsing a service from choosing a category', t => {
  const f = fixture(t)
  f.view.openHome(); f.menu.click(); f.remote.click()
  assert.equal(f.menu.getAttribute('aria-expanded'), 'true')
  f.buttons.get('workstation').click()
  assert.equal(f.menu.getAttribute('aria-expanded'), 'false')
  assert.equal(f.document.activeElement, f.menu)
  assert.deepEqual(f.visible(), ['workstation'])
})

test('a stopped remote is still accessible but cannot issue settings calls', t => {
  const services = settingsServices([{id:'remote', instanceId:'B',name:'B'}], ['stopped'], { instanceId:null })
  const f = fixture(t, { services, initialState: { section: 'models', open: true, connectionId:'remote', instanceId:'B' } })
  f.view.restore(); f.view.setComputers(inventory(linux))
  assert.ok(f.device.hidden)
  assert.deepEqual(f.visible(), ['unavailable'])
  assert.deepEqual(f.managed, [undefined])
  assert.match(f.hint.textContent, /尚未启动/)
  assert.equal(f.computer.disabled, true)
  assert.equal(f.computer.value, '')
})

test('inspecting a computer never changes the new project default, including on close and refresh', t => {
  const f = fixture(t, { services: settingsServices([{ id: 'local', instanceId: t.name, name: 'A' }], ['running'], { instanceId: t.name }), selectedId: 'local' })
  f.view.open(); f.view.setComputers(inventory(linux, { ...linux, state: 'pending', environmentId: 'pending' }))
  assert.ok(f.device.hidden && f.remoteGroup.hidden)
  f.home.click(); assert.deepEqual(f.visible(), ['general'])
  assert.equal(f.computer.value, local.environmentId)
  assert.equal(f.computer.children.length, 2)
  assert.match(f.computer.children[0].textContent, /默认/)
  f.pick('pending'); assert.equal(f.computer.value, local.environmentId)
  f.pick(linux.environmentId)
  assert.deepEqual(f.visible(), ['workstation'])
  assert.equal(f.details.at(-1), linux.environmentId)
  assert.doesNotMatch(f.computer.children[1].textContent, /默认/)
  assert.deepEqual(f.changes, [])
  f.view.setComputers(inventory({ ...linux, connectionState: 'offline' }))
  assert.match(f.status.textContent, /离线/)
  assert.equal(readDefaultComputer(t.name), undefined)
  f.buttons.get('connections').click()
  assert.equal(f.details.at(-1), undefined)
  assert.equal(f.computer.value, local.environmentId, 'leaving the computer module restores the default without writing')
  f.pick(linux.environmentId)
  f.dialog.close(); f.view.open()
  assert.equal(f.computer.value, local.environmentId)
  f.buttons.get('workstation').click(); assert.equal(f.makeDefault.hidden, true)
  f.pick(linux.environmentId)
  assert.equal(f.makeDefault.hidden, false)
  f.makeDefault.click()
  assert.equal(readDefaultComputer(t.name), linux.environmentId)
  assert.match(f.computer.children[1].textContent, /默认/)
  assert.doesNotMatch(f.computer.children[0].textContent, /默认/)
  assert.equal(f.makeDefault.hidden, true)
  f.pick(local.environmentId); f.dialog.close(); f.view.open()
  assert.equal(f.computer.value, linux.environmentId)
})

test('revoked or unreadable computers clear the details and require explicit replacement', t => {
  writeDefaultComputer(t.name, linux.environmentId)
  const f = fixture(t)
  f.view.open(); f.view.setComputers(inventory(linux)); f.buttons.get('workstation').click()
  assert.equal(f.details.at(-1), linux.environmentId)
  f.view.setComputers(inventory({ ...linux, state: 'revoked' }))
  assert.equal(f.details.at(-1), undefined)
  assert.equal(f.computer.value, '')
  assert.equal(f.makeDefault.hidden, true)
  f.pick(local.environmentId)
  f.view.setComputers(undefined, '连接失败')
  assert.equal(f.computer.disabled, true)
  assert.match(f.status.textContent, /连接失败/)
  f.makeDefault.click()
  assert.equal(readDefaultComputer(t.name), linux.environmentId)
  f.view.setComputers(inventory())
  assert.equal(f.computer.value, local.environmentId)
  f.makeDefault.click()
  assert.equal(readDefaultComputer(t.name), local.environmentId)
})

test('changing the default on a remote does not change this computer or the workspace', t => {
  const f = fixture(t, { selectedId: 'local' })
  f.view.openHome(); f.remote.click(); f.buttons.get('workstation').click()
  f.view.setComputers(inventory(linux)); f.pick(linux.environmentId); f.makeDefault.click()
  assert.equal(readDefaultComputer('B-' + t.name), linux.environmentId)
  f.home.click(); f.view.setComputers(inventory(linux))
  assert.equal(f.computer.value, local.environmentId)
  assert.equal(readDefaultComputer(t.name), undefined)
  assert.equal(f.device.value, 'local')
})

test('rejected navigation restores the original form and the workspace selector', t => {
  let dirty = false
  const f = fixture(t, { accept:false, canManage() { if (dirty) f.view.open('prompts'); return !dirty } })
  f.view.openHome(); dirty = true; f.menu.click(); f.remote.click()
  assert.deepEqual(f.managed, ['local'])
  assert.equal(f.view.snapshot().section, 'prompts')
  assert.equal(f.blocked.hidden, false)
  assert.equal(f.menu.getAttribute('aria-expanded'), 'false')
  f.dialog.dispatchEvent(new Event('input')); assert.equal(f.blocked.hidden, true)
  f.select('local'); assert.equal(f.device.value, 'remote')
})

test('connection drafts can reveal their owner without starting the editor', t => {
  const f = fixture(t, { canManage() { f.view.open('connections'); return false } })
  f.view.openHome()
  assert.deepEqual(f.visible(), ['connections'])
  assert.equal(f.blocked.hidden, false)
  assert.match(f.blocked.textContent, /保存或放弃连接修改/)
  assert.deepEqual(f.managed, [])
})

test('restoration uses connection and instance together and restores navigation focus only when active', t => {
  const initialState = { section:'models', open:true, connectionId:'remote', instanceId:'B-' + t.name, focusNavigation:true }
  const f = fixture(t, { initialState })
  f.setActive(false); f.view.restore()
  assert.equal(f.dialog.open, false)
  f.setActive(true); f.view.restore()
  assert.deepEqual(f.view.snapshot(), initialState)
  assert.deepEqual(f.visible(), ['models'])
  assert.deepEqual(f.managed, ['remote'])
})

test('a removed service cannot restore its form into a replacement with the same connection name or ID', t => {
  const f = fixture(t, { initialState: { section:'models', open:true, connectionId:'remote', instanceId:'other' } })
  f.view.restore()
  assert.deepEqual(f.visible(), ['connections'])
  assert.deepEqual(f.managed, [])
})

test('disposed navigation ignores stale inventory, preferences, and category events', t => {
  const f = fixture(t)
  f.view.open(); f.view.setComputers(inventory(linux)); f.pick(linux.environmentId)
  f.view.dispose(); f.view.setComputers(inventory()); f.makeDefault.click()
  f.buttons.get('connections').click(); f.buttons.get('archive').click()
  assert.deepEqual(f.changes, []); assert.equal(f.refreshes, 0)
  assert.equal(readDefaultComputer(t.name), undefined)
  assert.equal(f.view.snapshot().section, 'workstation')
})

test('a pending connection mutation prevents starting a new hidden draft on an existing service or worker', t => {
  let busy = false
  const f = fixture(t, { connectionBusy: () => busy })
  f.view.openHome()
  f.buttons.get('connections').click()
  busy = true
  for (const button of [f.home, f.remote, f.buttons.get('computer')]) {
    button.click()
    assert.deepEqual(f.visible(), ['connections'])
    assert.equal(f.blocked.hidden, false)
  }
  busy = false
  f.buttons.get('computer').click()
  assert.deepEqual(f.visible(), ['computer'])
})
