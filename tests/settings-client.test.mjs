import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setupSettingsNavigation } from '../packages/app-harness/dist/web/settings-client.js'

const sections = ['environment', 'computer', 'general', 'connections', 'archive', 'models', 'prompts', 'tools', 'units']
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
    click() { this.dispatchEvent(new Event('click')) }
  }
  document.createElement = tag => new Element(tag)
  document.body = new Element('body'); document.activeElement = document.body
  const previousDocument = globalThis.document; globalThis.document = document
  const el = (tag, id, text) => { const node = document.createElement(tag); if (id) node.id = id; if (text) node.textContent = text; return node }
  const root = el('div'), dialog = el('dialog', 'agent--settings-dialog'), content = el('div', 'agent--settings-content')
  const navigation = el('nav'), service = el('span', 'agent--settings-service-name')
  navigation.append(service); dialog.append(navigation)
  const device = el('select', 'agent--settings-device'), computer = el('select', 'agent--settings-computer')
  const hint = el('p', 'agent--service-hint'), status = el('p', 'agent--computer-status')
  const manage = el('button'), connect = el('button')
  manage.dataset.openSettings = 'units'; connect.dataset.openSettings = 'connections'
  const buttons = new Map(), panels = new Map(), headings = new Map()
  for (const section of sections) {
    const button = el('button'); button.dataset.settingsSection = section; buttons.set(section, button); navigation.append(button)
    const panel = el('section'), heading = el('header'), title = el('h3', undefined, section), workflow = el('p', undefined, `${section} existing description`)
    panel.dataset.settingsPanel = section; panel.hidden = section !== 'environment'; heading.className = 'settings-panel-heading'
    heading.append(title)
    if (section !== 'models') heading.append(workflow)
    panel.append(heading); panels.set(section, panel); headings.set(section, heading); content.append(panel)
  }
  panels.get('environment').append(device, computer, hint, status, manage, connect)
  dialog.append(content); root.append(dialog)
  let active = true, refreshes = 0
  const changes = [], fixed = { devices: [{ id: 'local', name: '本机服务' }, { id: 'remote', name: '开发服务器' }], selectedId: 'local',
    activeInstanceId: 'harness-a', refreshComputers() {}, isActive: () => active, selectDevice: id => { changes.push(id); return true }, refreshArchive: () => { refreshes++ }, ...options }
  const view = setupSettingsNavigation(root, fixed)
  t.after(() => { view.dispose(); if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument })
  return { document, view, dialog, content, device, computer, status, hint, service, manage, connect, buttons, panels, headings, changes,
    setActive(value) { active = value }, get refreshes() { return refreshes },
    pick(id) { computer.value = id; computer.dispatchEvent(new Event('change')) },
    select(id) { device.value = id; device.dispatchEvent(new Event('change')) },
  }
}

const local = { environmentId: 'local:computer', state: 'approved', origin: 'local', connectionState: 'on-demand' }
const linux = { environmentId: 'ab12cd34-worker', state: 'approved', origin: 'remote', connectionState: 'connected', platform: 'linux' }
const inventory = (...others) => ({ defaultEnvironmentId: local.environmentId, environments: [local, ...others] })

test('one service selector stays on the landing page across all setting categories', t => {
  let refreshed = 0, reset = 0
  const f = fixture(t, { refreshComputers() { refreshed++ }, resetModelsView() { reset++ } })
  f.view.open()
  assert.equal(f.view.snapshot().section, 'environment')
  assert.equal(f.service.textContent, '本机服务')
  assert.deepEqual(f.device.children.map(item => item.textContent), ['本机服务', '开发服务器'])
  for (const section of sections.slice(1)) {
    f.buttons.get(section).click()
    assert.equal(f.panels.get(section).hidden, false)
    assert.equal(f.buttons.get(section).getAttribute('aria-current'), 'page')
    assert.equal(f.panels.get('environment').hidden, true)
    assert.equal(f.device.parentElement, f.panels.get('environment'))
  }
  assert.equal(reset, 1)
  assert.equal(f.refreshes, 1)
  f.dialog.close(); f.view.open()
  assert.equal(f.view.snapshot().section, 'environment')
  assert.equal(f.buttons.get('environment').scrolled, true)
  assert.equal(refreshed, 2)
  f.manage.click()
  assert.equal(f.view.snapshot().section, 'units')
  assert.equal(f.document.activeElement, f.buttons.get('units'))
})

test('client controls stay usable without a service, with no implicit computer choice', t => {
  const f = fixture(t, { devices: [], selectedId: undefined, activeInstanceId: undefined })
  f.view.open(); f.view.setComputers(inventory(linux))
  assert.equal(f.device.disabled, true)
  assert.equal(f.computer.disabled, true)
  assert.equal(f.computer.value, '')
  assert.equal(f.manage.disabled, true)
  assert.match(f.hint.textContent, /先添加/)
  f.connect.click(); assert.equal(f.view.snapshot().section, 'connections')
  f.buttons.get('computer').click(); assert.equal(f.view.snapshot().section, 'computer')
})

test('inactive selection never exposes another running service’s computers', t => {
  const f = fixture(t, { selectedId: 'remote', activeInstanceId: undefined })
  f.view.setComputers(undefined)
  assert.equal(f.device.disabled, false)
  assert.equal(f.device.value, 'remote')
  assert.equal(f.service.textContent, '开发服务器')
  assert.match(f.hint.textContent, /尚未启动/)
  assert.equal(f.computer.disabled, true)
  assert.equal(f.computer.value, '')
})

test('only approved computers are offered and an offline preference never falls back silently', t => {
  const f = fixture(t, { devices: [{ id: 'local', name: '本机服务' }] })
  assert.equal(f.device.disabled, true)
  f.view.setComputers(inventory(linux, { ...linux, state: 'pending', environmentId: 'pending' }))
  assert.equal(f.computer.value, local.environmentId)
  assert.equal(f.computer.children.length, 2)
  f.pick('pending'); assert.equal(f.computer.value, local.environmentId)
  f.pick(linux.environmentId)
  assert.deepEqual(f.changes, [])
  f.view.setComputers(inventory({ ...linux, connectionState: 'offline' }))
  assert.equal(f.computer.value, linux.environmentId)
  assert.match(f.status.textContent, /离线/)
  f.view.setComputers(inventory({ ...linux, state: 'revoked' }))
  assert.equal(f.computer.value, '')
  assert.equal(f.computer.disabled, false)
  assert.match(f.status.textContent, /重新选择/)
  f.view.setComputers(undefined, '连接失败')
  assert.equal(f.computer.disabled, true)
  assert.match(f.status.textContent, /连接失败/)
  f.view.setComputers(inventory(linux))
  assert.equal(f.computer.value, linux.environmentId)
  f.pick(local.environmentId)
  f.view.setComputers(inventory())
  assert.equal(f.computer.disabled, true)
  assert.equal(f.computer.value, local.environmentId)
})

test('rejected changes restore the fixed device and show feedback on the guard-revealed section', t => {
  let f
  const changes = []
  f = fixture(t, { selectDevice(id) { changes.push(id); f.view.selectSection('prompts'); return false } })
  f.view.open(); f.select('remote')
  assert.deepEqual(changes, ['remote']); assert.equal(f.device.value, 'local')
  assert.equal(f.view.snapshot().section, 'prompts')
  const status = f.headings.get('prompts').querySelector('.settings-device-status')
  assert.equal(status.hidden, false); assert.equal(status.getAttribute('role'), 'status')
  assert.match(status.textContent, /保存或放弃/)
  assert.equal(f.service.textContent, '本机服务')
  f.select('unknown'); f.select('local')
  assert.deepEqual(changes, ['remote'], 'unknown and unchanged targets do not reach the owner')
})

test('accepted changes delegate once without optimistically binding the old page to the new device', t => {
  const f = fixture(t)
  f.select('remote')
  assert.deepEqual(f.changes, ['remote'])
  assert.equal(f.device.value, 'local')
  assert.equal(f.service.textContent, '本机服务')
  f.view.open(); f.device.focus()
  assert.deepEqual(f.view.snapshot(), { section: 'environment', open: true, focusDevice: true })
})

test('restoration keeps the category and returns focus only when the application is active', t => {
  const f = fixture(t, { initialState: { section: 'environment', open: true, focusDevice: true },
    refreshComputers: () => assert.fail('restoring a fresh page should reuse its initial inventory request') })
  assert.equal(f.dialog.open, false, 'mounting alone does not steal modal focus')
  f.setActive(false); f.view.restore()
  assert.equal(f.dialog.open, false); assert.equal(f.document.activeElement, f.document.body)
  f.setActive(true); f.view.restore()
  assert.deepEqual(f.view.snapshot(), { section: 'environment', open: true, focusDevice: true })
  f.dialog.close(); f.view.restore()
  assert.equal(f.dialog.open, true)
})

test('disposed navigation ignores old device and category controls', t => {
  const f = fixture(t)
  f.view.setComputers(inventory()); f.view.dispose(); f.view.setComputers(inventory(linux)); f.select('remote'); f.buttons.get('archive').click(); f.view.open('prompts'); f.view.showBlocked()
  assert.deepEqual(f.changes, []); assert.equal(f.refreshes, 0); assert.equal(f.dialog.open, false)
  assert.equal(f.computer.disabled, true); assert.equal(f.view.snapshot().section, 'environment')
})

test('handling a blocked switch or moving to another category clears outdated switch feedback', t => {
  const f = fixture(t)
  f.view.open('prompts'); f.view.showBlocked()
  const status = f.headings.get('prompts').querySelector('.settings-device-status')
  assert.equal(status.hidden, false)
  f.dialog.dispatchEvent(new Event('input'))
  assert.equal(status.hidden, true, 'editing the draft clears the earlier warning')
  f.view.showBlocked(); f.buttons.get('archive').click()
  assert.equal(status.hidden, true, 'switch feedback does not follow the user into global categories')
  assert.equal(f.headings.get('archive').querySelectorAll('p').length, 1, 'the scope description is not duplicated')
})
