import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readDefaultComputer, writeDefaultComputer } from '../packages/app-harness/dist/web/project-directory-client.js'
import { setupSettingsNavigation } from '../packages/app-harness/dist/web/settings-client.js'

const sections = ['unavailable', 'workstation', 'computer', 'general', 'connections', 'archive', 'models', 'prompts', 'tools', 'units']
const dataKey = name => name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())

/** Only the DOM operations owned by the settings navigation, without mounting business views. */
function fixture(t, options = {}) {
  const document = { activeElement: undefined }
  class Element extends EventTarget {
    constructor(tag) { super(); this.tagName = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.hidden = false; this.disabled = false; this.open = false; this.value = ''; this.textContent = ''; this.className = ''; this.parentElement = null }
    append(...children) { for (const child of children) { child.remove(); child.parentElement = this; this.children.push(child) } }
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
  const modules = new Map(), groups = new Map()
  for (const name of ['client', 'service', 'workstation']) {
    const button = el('button'); button.dataset.settingsModule = name
    modules.set(name, button); dialog.append(button)
    const group = el('nav'); group.dataset.settingsGroup = name; group.hidden = true
    groups.set(name, group); dialog.append(group)
  }
  const device = el('select', 'agent--settings-device'), computer = el('select', 'agent--settings-computer')
  const hint = el('p', 'agent--service-hint'), status = el('p', 'agent--computer-status'), blocked = el('p', 'agent--settings-blocked')
  const makeDefault = el('button', 'agent--set-default-computer'), connect = el('button', 'agent--manage-connections')
  const buttons = new Map(), panels = new Map()
  for (const section of sections) {
    const button = el('button'); button.dataset.settingsSection = section; buttons.set(section, button)
    const owner = section === 'workstation' ? 'workstation' : ['connections', 'computer'].includes(section) ? 'client' : 'service'
    const group = section === 'archive' ? dialog : groups.get(owner)
    group.append(button)
    const panel = el('section'); panel.dataset.settingsPanel = section; panel.hidden = true
    panels.set(section, panel); content.append(panel)
  }
  panels.get('unavailable').append(hint, connect)
  panels.get('workstation').append(makeDefault, status, el('p', 'agent--computer-hint'), el('h3', 'agent--workstation-title'), el('button', 'agent--refresh-computer'))
  content.append(blocked); dialog.append(device, computer, content); root.append(dialog)
  let active = true, refreshes = 0
  const changes = [], details = []
  const fixed = { devices: [{ id: 'local', name: '本机服务' }, { id: 'remote', name: '开发服务器' }], selectedId: 'local',
    activeInstanceId: t.name, refreshComputers() {}, isActive: () => active, selectDevice: id => { changes.push(id); return true },
    showComputer(id) { details.push(id) }, refreshArchive: () => { refreshes++ }, ...options }
  const view = setupSettingsNavigation(root, fixed)
  t.after(() => { view.dispose(); if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument })
  return { document, view, dialog, content, menu, context, device, computer, status, hint, blocked, makeDefault, connect, buttons, panels, modules, groups, changes, details,
    setActive(value) { active = value }, get refreshes() { return refreshes },
    pick(id) { computer.value = id; computer.dispatchEvent(new Event('change')) },
    select(id) { device.value = id; device.dispatchEvent(new Event('change')) },
    visible() { return [...panels].filter(([, panel]) => !panel.hidden).map(([section]) => section) },
  }
}

const local = { environmentId: 'local:computer', state: 'approved', origin: 'local', connectionState: 'on-demand' }
const linux = { environmentId: 'ab12cd34-worker', state: 'approved', origin: 'remote', connectionState: 'connected', platform: 'linux' }
const inventory = (...others) => ({ defaultEnvironmentId: local.environmentId, environments: [local, ...others] })

test('settings reveal only the chosen module and keep archive independent of the active service', t => {
  let refreshed = 0, reset = 0
  const f = fixture(t, { refreshComputers() { refreshed++ }, resetModelsView() { reset++ } })
  f.view.open()
  assert.deepEqual(f.visible(), ['general'])
  assert.equal(f.groups.get('service').hidden, false)
  assert.equal(f.buttons.get('unavailable').hidden, true)
  assert.equal(f.context.textContent, '本机服务')
  for (const [owner, sections] of [['service', ['general', 'models', 'tools', 'prompts', 'units']], ['client', ['connections', 'computer']], ['workstation', ['workstation']]]) {
    f.modules.get(owner).click()
    for (const [key, module] of f.modules) assert.equal(module.getAttribute('aria-expanded'), String(key === owner))
    assert.deepEqual(f.visible(), [sections[0]])
    for (const [id, group] of f.groups) assert.equal(group.hidden, id !== owner)
    for (const section of sections) {
      f.buttons.get(section).click()
      assert.deepEqual(f.visible(), [section])
      assert.equal(f.buttons.get(section).getAttribute('aria-current'), 'page')
    }
  }
  assert.equal(reset, 1)
  f.buttons.get('archive').click()
  assert.deepEqual(f.visible(), ['archive'])
  assert.ok([...f.groups.values()].every(group => group.hidden))
  assert.equal(f.refreshes, 1)
  f.dialog.close(); f.view.open()
  assert.deepEqual(f.visible(), ['general'])
  assert.equal(refreshed, 2)
})

test('the sidebar remembers the page in each module for this dialog only', t => {
  const f = fixture(t)
  f.view.open()
  f.buttons.get('models').click()
  f.modules.get('client').click()
  f.buttons.get('computer').click()
  f.modules.get('service').click()
  assert.deepEqual(f.visible(), ['models'])
  f.modules.get('client').click()
  assert.deepEqual(f.visible(), ['computer'])
  assert.deepEqual(f.changes, [])
  f.dialog.close(); f.view.open()
  assert.deepEqual(f.visible(), ['general'])
  f.modules.get('client').click()
  assert.deepEqual(f.visible(), ['connections'])
})

test('compact navigation stays open while browsing groups and closes on page choice or a blocking form', t => {
  const f = fixture(t, { selectDevice() { f.view.open('prompts'); return false } })
  f.view.open()
  f.menu.click()
  f.modules.get('client').click()
  assert.equal(f.menu.getAttribute('aria-expanded'), 'true')
  assert.equal(f.context.textContent, '客户端')
  f.buttons.get('computer').click()
  assert.equal(f.menu.getAttribute('aria-expanded'), 'false')
  assert.equal(f.document.activeElement, f.menu)
  assert.deepEqual(f.visible(), ['computer'])
  f.menu.click(); f.select('remote')
  assert.equal(f.menu.getAttribute('aria-expanded'), 'false')
  assert.deepEqual(f.visible(), ['prompts'])
  assert.equal(f.blocked.hidden, false)
  assert.equal(f.device.value, 'local')
})

test('without a service, connection management and client tools stay accessible', t => {
  const f = fixture(t, { devices: [], selectedId: undefined, activeInstanceId: undefined })
  f.view.open(); f.view.setComputers(inventory(linux))
  assert.deepEqual(f.visible(), ['connections'])
  assert.equal(f.device.disabled, true)
  assert.equal(f.computer.disabled, true)
  assert.equal(f.modules.get('workstation').disabled, true)
  f.modules.get('service').click()
  assert.deepEqual(f.visible(), ['unavailable'])
  assert.equal(f.buttons.get('unavailable').hidden, false)
  for (const name of ['general', 'models', 'tools', 'prompts', 'units']) assert.equal(f.buttons.get(name).hidden, true)
  assert.match(f.hint.textContent, /添加/)
  f.connect.click()
  assert.deepEqual(f.visible(), ['connections'])
  assert.equal(f.document.activeElement, f.buttons.get('connections'))
  f.buttons.get('computer').click()
  assert.deepEqual(f.visible(), ['computer'])
})

test('a stopped service never exposes another service’s settings or computers', t => {
  const f = fixture(t, { selectedId: 'remote', activeInstanceId: undefined, initialState: { section: 'models', open: true, focusDevice: true } })
  f.view.restore(); f.view.setComputers(inventory(linux))
  assert.equal(f.device.value, 'remote')
  assert.deepEqual(f.visible(), ['unavailable'])
  assert.match(f.hint.textContent, /尚未启动/)
  assert.equal(f.computer.disabled, true)
  assert.equal(f.computer.value, '')
})

test('inspecting a computer never changes the new project default, including on close and refresh', t => {
  const f = fixture(t, { devices: [{ id: 'local', name: '本机服务' }] })
  f.view.open(); f.view.setComputers(inventory(linux, { ...linux, state: 'pending', environmentId: 'pending' }))
  assert.equal(f.device.disabled, true)
  f.modules.get('service').click(); assert.deepEqual(f.visible(), ['general'])
  assert.equal(f.computer.value, local.environmentId)
  assert.equal(f.computer.children.length, 2)
  f.pick('pending'); assert.equal(f.computer.value, local.environmentId)
  f.pick(linux.environmentId)
  assert.deepEqual(f.visible(), ['workstation'])
  assert.equal(f.details.at(-1), linux.environmentId)
  assert.deepEqual(f.changes, [])
  f.view.setComputers(inventory({ ...linux, connectionState: 'offline' }))
  assert.match(f.status.textContent, /离线/)
  assert.equal(readDefaultComputer(t.name), undefined)
  f.modules.get('client').click()
  assert.equal(f.details.at(-1), undefined)
  assert.equal(f.computer.value, local.environmentId, 'leaving the computer module restores the default without writing')
  f.pick(linux.environmentId)
  f.dialog.close(); f.view.open()
  assert.equal(f.computer.value, local.environmentId)
  f.modules.get('workstation').click(); assert.equal(f.makeDefault.hidden, true)
  f.pick(linux.environmentId)
  assert.equal(f.makeDefault.hidden, false)
  f.makeDefault.click()
  assert.equal(readDefaultComputer(t.name), linux.environmentId)
  assert.equal(f.makeDefault.hidden, true)
  f.pick(local.environmentId); f.dialog.close(); f.view.open()
  assert.equal(f.computer.value, linux.environmentId)
})

test('revoked or unreadable computers clear the details and require explicit replacement', t => {
  writeDefaultComputer(t.name, linux.environmentId)
  const f = fixture(t)
  f.view.open(); f.view.setComputers(inventory(linux)); f.modules.get('workstation').click()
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

test('a rejected service switch keeps the original service and reveals the blocking form', t => {
  const changes = []
  const f = fixture(t, { selectDevice(id) { changes.push(id); f.view.open('prompts'); return false } })
  f.view.open(); f.select('remote')
  assert.deepEqual(changes, ['remote']); assert.equal(f.device.value, 'local')
  assert.equal(f.view.snapshot().section, 'prompts')
  assert.equal(f.blocked.hidden, false)
  assert.equal(f.groups.get('service').hidden, false)
  f.dialog.dispatchEvent(new Event('input')); assert.equal(f.blocked.hidden, true)
  f.view.showBlocked(); f.modules.get('client').click(); assert.equal(f.blocked.hidden, true)
  f.select('unknown'); f.select('local')
  assert.deepEqual(changes, ['remote'])
})

test('a connection draft reveals the client group with a single actionable navigation notice', t => {
  const f = fixture(t, { selectDevice() { f.buttons.get('connections').click(); return false } })
  f.view.open('models'); f.select('remote')
  assert.deepEqual(f.visible(), ['connections'])
  assert.equal(f.groups.get('client').hidden, false)
  assert.equal(f.device.value, 'local')
  assert.equal(f.blocked.hidden, false)
  assert.match(f.blocked.textContent, /保存或放弃连接修改/)
})

test('service changes from the computer view restore service settings only after guarded replacement', t => {
  let snapshot
  const f = fixture(t, { selectDevice() { snapshot = f.view.snapshot(); return true } })
  f.view.open(); f.modules.get('workstation').click(); f.device.focus(); f.select('remote')
  assert.deepEqual(snapshot, { section: 'general', open: true, focusDevice: true })
  assert.equal(f.device.value, 'local')
  assert.deepEqual(f.visible(), ['workstation'])
})

test('restoration keeps the service category and returns focus only in the active application', t => {
  const f = fixture(t, { initialState: { section: 'models', open: true, focusDevice: true },
    refreshComputers: () => assert.fail('restoring a fresh page should reuse its initial inventory request') })
  f.setActive(false); f.view.restore()
  assert.equal(f.dialog.open, false); assert.equal(f.document.activeElement, f.document.body)
  f.setActive(true); f.view.restore()
  assert.deepEqual(f.view.snapshot(), { section: 'models', open: true, focusDevice: true })
  assert.deepEqual(f.visible(), ['models'])
})

test('disposed navigation ignores stale inventory, preferences, and category events', t => {
  const f = fixture(t)
  f.view.open(); f.view.setComputers(inventory(linux)); f.pick(linux.environmentId)
  f.view.dispose(); f.view.setComputers(inventory()); f.makeDefault.click(); f.select('remote')
  f.modules.get('client').click(); f.buttons.get('archive').click()
  assert.deepEqual(f.changes, []); assert.equal(f.refreshes, 0)
  assert.equal(readDefaultComputer(t.name), undefined)
  assert.equal(f.view.snapshot().section, 'workstation')
})
