import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setupConnections } from '../packages/app-harness/dist/web/connections-view.js'
import { setupConnections as setupPersonalConnections } from '../packages/app-personal-agent/dist/web/connections-view.js'

class Element extends EventTarget {
  constructor(tagName) { super(); this.tagName = tagName }
  hidden = false
  disabled = false
  value = ''
  textContent = ''
  children = []
  nodes = new Map()
  dataset = {}
  append(...children) { this.children.push(...children) }
  replaceChildren(...children) { this.children = children }
  get isConnected() { return document.panel?.querySelectorAll(this.tagName).includes(this) }
  setAttribute(name, value) { this[name] = value }
  getAttribute(name) { return this[name] ?? null }
  focus() { document.activeElement = this }
  reportValidity() { return !this.required || !!this.value }
  querySelector(selector) { return this.nodes.get(selector) }
  querySelectorAll(selector) {
    const matches = node => selector === 'button:enabled, input:enabled'
      ? ['button', 'input'].includes(node.tagName) && !node.disabled
      : node.tagName === selector
    return this.children.flatMap(child => typeof child === 'string' ? [] : [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)])
  }
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')) }
}
function visibleText(node) {
  if (typeof node === 'string') return node
  return node.hidden ? '' : node.textContent + node.children.map(visibleText).join('')
}
function buttonWithText(row, label) {
  const button = row.querySelectorAll('button').find(node => visibleText(node) === label)
  assert.ok(button, `missing button ${label}`)
  return button
}
const flush = () => new Promise(resolve => setImmediate(resolve))
function viewFixture(t, connections = [], options = {}) {
  const appId = options.appId ?? 'agent'
  const apiBase = appId === 'agent' ? '/api/client/v1' : '/api/client/v1/apps/personal-agent'
  const setup = appId === 'agent' ? setupConnections : setupPersonalConnections
  const root = new Element(), panel = new Element(), form = new Element(), dialog = new Element()
  const fields = new Map(['name', 'endpoint', 'token'].map(name => [name, new Element()]))
  form.elements = { namedItem: name => fields.get(name) }
  form.reset = () => { for (const field of fields.values()) field.value = '' }
  for (const name of ['list', 'status', 'local', 'local-status', 'local-retry', 'new', 'heading', 'tokens', 'computer', 'attachments', 'cancel', 'hint', 'description']) panel.nodes.set(`[data-${name}]`, new Element())
  panel.nodes.set('[data-form]', form)
  const list = panel.querySelector('[data-list]')
  panel.append(list, form)
  root.nodes.set(`#${appId}--settings-dialog`, dialog); root.nodes.set(`#${appId}--connections-settings`, panel)
  const connectionSection = new Element(), openSettings = new Element()
  root.nodes.set('[data-settings-section="connections"]', connectionSection); root.nodes.set(`#${appId}--open-settings`, openSettings)
  let selectedSection
  connectionSection.addEventListener('click', () => { selectedSection = 'connections' })
  openSettings.addEventListener('click', () => { dialog.open = true })
  let state = { enabled: true, state: 'pending', instanceId: 'local', connectionId: null }, reads = 0, changes = 0, retries = 0
  const changedConnections = [], clearedSelections = [], targetRequests = [], removals = [], saves = [], values = new Map()
  let targetChanges = 0
  const previousDocument = globalThis.document, previousFetch = globalThis.fetch, previousStorage = globalThis.sessionStorage
  globalThis.document = { panel, createElement: tag => new Element(tag) }
  globalThis.sessionStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) }
  globalThis.fetch = async (url, request) => {
    if (url === `${apiBase}/local/retry`) { assert.equal(request.method, 'POST'); retries++; return Response.json(state) }
    if (url.endsWith('/delete')) {
      removals.push({ url, method: request.method, body: JSON.parse(request.body) })
      return Response.json({}, { status: options.removeStatus ?? 200 })
    }
    if (url === `${apiBase}/connections`) {
      assert.equal(request.method, 'POST')
      saves.push(JSON.parse(request.body))
      return Response.json(options.saved)
    }
    if (url.endsWith('/check')) { assert.equal(request.method, 'POST'); return Response.json({}, { status: options.checkStatus ?? 200 }) }
    assert.equal(url, `${apiBase}/local`); reads++
    return Response.json({ status: state })
  }
  const api = { connections, forConnection: id => async (path, body) => {
    targetRequests.push({ id, path, body })
    const state = options.products?.[id]
    if (path === '/instance') return { capabilities: state ? ['products.v2'] : [] }
    if (path === '/products/agent') return { state }
    if (path === '/products/agent/open') return { state: 'running' }
    if (path === '/products/agent/stop') return { state: 'disabled' }
    if (path === '/access/tokens') return body ? options.issue() : []
    return {}
  } }
  const services = connections.map(connection => ({ connection, state: options.mounted?.[connection.id] ?? 'running' }))
  const view = setup(root, api, options.selectedId, () => 'error', options.canLeave ?? (() => true), (connection, cleared) => {
    changes++; changedConnections.push(connection); clearedSelections.push(cleared)
  }, apiBase, () => { targetChanges++ }, services)
  t.after(async () => { await view.dispose(); globalThis.document = previousDocument; globalThis.fetch = previousFetch; if (previousStorage === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = previousStorage })
  return { view, fields, panel, form, dialog, changedConnections, clearedSelections, targetRequests, removals, saves, values, get targetChanges() { return targetChanges },
    row(name) { const row = list.children.find(node => visibleText(node).includes(name)); assert.ok(row, `missing row ${name}`); return row },
    close() { dialog.open = false; selectedSection = undefined; dialog.dispatchEvent(new Event('close')) },
    setState(value) { state = value }, get selectedSection() { return selectedSection }, get reads() { return reads }, get changes() { return changes }, get retries() { return retries } }
}

for (const appId of ['agent', 'personal-agent']) test(`${appId} connection settings do not expose a second local Computer manager`, async t => {
  const f = viewFixture(t, [], { appId })
  f.setState(undefined)
  await flush()
  f.view.open()
  assert.match(f.panel.innerHTML, appId === 'agent' ? /Agent 服务连接/ : /管理连接/)
  assert.doesNotMatch(f.panel.innerHTML, /管理本机 Computer worker|\bdata-computer\b|\bdata-attachments\b/)
})

test('pending-to-ready bootstrap keeps observing while unsaved input prevents rebuilding, then refreshes safely', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = viewFixture(t)
  await flush(); f.view.setActive(true); await flush()
  f.fields.get('name').value = 'unsaved connection'
  f.setState({ enabled: true, state: 'ready', instanceId: 'local', connectionId: 'saved', connectionRevision: 1 })
  t.mock.timers.tick(500); await flush()
  assert.equal(f.changes, 0)
  f.fields.get('name').value = ''
  t.mock.timers.tick(5000); await flush()
  assert.equal(f.changes, 1)
  const reads = f.reads
  f.view.setActive(false); t.mock.timers.tick(10000); await flush()
  assert.equal(f.reads, reads)
})

test('an explicitly restarted local worker refreshes a changed ready revision without issuing a pairing request', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = viewFixture(t, [{ id: 'saved', name: 'Local', endpoint: 'http://127.0.0.1:12345', instanceId: 'local', revision: 1 }])
  f.setState({ enabled: true, state: 'ready', instanceId: 'local', connectionId: 'saved', connectionRevision: 1 })
  await flush(); f.view.setActive(true); await flush()
  assert.equal(f.changes, 0)
  f.setState({ enabled: true, state: 'ready', instanceId: 'local', connectionId: 'saved', connectionRevision: 2 })
  t.mock.timers.tick(5000); await flush()
  assert.equal(f.changes, 1)
  assert.ok(f.reads >= 2)
})

test('ordinary Web mode does not start desktop status timers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = viewFixture(t)
  f.setState(undefined); await flush(); f.view.setActive(true); await flush()
  const reads = f.reads
  t.mock.timers.tick(20000); await flush()
  assert.equal(f.reads, reads); assert.equal(f.changes, 0)
})

test('a stopped local service offers an explicit start; observation and unsaved forms never start it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = viewFixture(t)
  f.setState({ enabled: true, state: 'disabled', instanceId: null, connectionId: null })
  await flush(); f.view.setActive(true); await flush()
  const button = f.panel.nodes.get('[data-local-retry]')
  assert.equal(button.hidden, false); assert.equal(button.textContent, '启动本机服务')
  assert.equal(f.panel.nodes.get('[data-local]').hidden, false)
  t.mock.timers.tick(5000); await flush(); assert.equal(f.retries, 0)
  f.fields.get('name').value = 'unsaved'
  button.dispatchEvent(new Event('click')); await flush(); assert.equal(f.retries, 0)
  f.fields.get('name').value = ''
  f.setState({ enabled: true, state: 'ready', instanceId: 'local', connectionId: 'saved', connectionRevision: 1 })
  button.dispatchEvent(new Event('click')); await flush()
  assert.equal(f.retries, 1); assert.equal(f.panel.nodes.get('[data-local]').hidden, true)
})

test('a deployment unable to start its stopped local service only shows its status', async t => {
  const f = viewFixture(t)
  f.setState({ enabled: true, state: 'disabled', instanceId: null, connectionId: null, canStart: false })
  await flush(); f.view.setActive(true); await flush()
  const button = f.panel.nodes.get('[data-local-retry]')
  assert.equal(button.hidden, true)
  assert.equal(f.panel.nodes.get('[data-local]').hidden, false)
  button.click(); await flush()
  assert.equal(f.retries, 0)
})

const devices = [
  { id: 'local', name: 'Local', endpoint: 'http://127.0.0.1:12345', instanceId: 'local-instance', revision: 1 },
  { id: 'remote', name: 'Remote', endpoint: 'https://remote.example', instanceId: 'remote-instance', revision: 1 },
]

test('first-time setup exposes the connection form and requires an access token', t => {
  const f = viewFixture(t)
  assert.equal(f.form.hidden, false)
  assert.equal(f.fields.get('token').required, true)
})

test('the selected service is distinct from Agent state and legacy connectivity', async t => {
  const legacy = { ...devices[0], id: 'legacy', name: 'Legacy', endpoint: 'https://legacy.example', instanceId: 'legacy-instance' }
  const f = viewFixture(t, [...devices, legacy], { selectedId: 'remote', products: { local: 'running', remote: 'disabled' } })
  f.setState(undefined); await flush()
  const row = name => visibleText(f.row(name))
  assert.match(row('Remote'), /工作区使用中/)
  assert.match(row('Remote'), /尚未启动/)
  assert.match(row('Local'), /运行中/)
  assert.doesNotMatch(row('Local'), /工作区使用中/)
  assert.match(row('Legacy'), /已连接/)
  assert.doesNotMatch(row('Legacy'), /工作区使用中|运行中|启动 Agent|停止 Agent/)
})

test('a cleared workspace selection stays empty until the first row is explicitly chosen', async t => {
  const f = viewFixture(t, [devices[0]])
  f.setState(undefined); await flush()
  assert.doesNotMatch(visibleText(f.row('Local')), /工作区使用中/)
  assert.equal(f.view.selectConnection('local'), true)
  assert.deepEqual(f.changedConnections, [devices[0]])
  assert.equal(f.values.get('anybox.client.selected'), 'local')
})

for (const editing of [false, true]) test(`${editing ? 'editing' : 'adding'} a connection refreshes the list without changing the workspace`, async t => {
  const remote = devices[1]
  const f = viewFixture(t, editing ? devices : [devices[0]], { selectedId: 'local', saved: { ...remote, name: 'Other', revision: 2 } })
  f.setState(undefined); await flush()
  f.values.set('anybox.client.selected', 'local')
  if (editing) buttonWithText(f.row('Remote'), '编辑').click()
  else f.panel.querySelector('[data-new]').click()
  f.fields.get('name').value = 'Other'
  f.fields.get('endpoint').value = remote.endpoint
  if (!editing) f.fields.get('token').value = 'example'
  assert.equal(f.view.isBusy(), false)
  assert.equal(f.view.canLeave(), false)
  f.form.dispatchEvent(new Event('submit'))
  assert.equal(f.view.isBusy(), true)
  await flush()
  assert.equal(f.view.isBusy(), false)
  assert.deepEqual(f.saves, [{ name: 'Other', endpoint: remote.endpoint, ...(editing ? { id: remote.id, expectedRevision: 1 } : { token: 'example' }) }])
  assert.equal(f.fields.get('token').value, '')
  assert.deepEqual(f.changedConnections, [undefined])
  assert.deepEqual(f.clearedSelections, [undefined])
  assert.equal(f.values.get('anybox.client.selected'), 'local')
})

test('rechecking, starting and stopping a different service refreshes availability without selecting it', async t => {
  const products = { remote: 'disabled' }
  const f = viewFixture(t, devices, { selectedId: 'local', products, mounted: { remote: 'stopped' } })
  f.setState(undefined); await flush()
  const remote = f.row('Remote')
  buttonWithText(remote, '检查连接').click(); await flush()
  assert.equal(f.targetChanges, 0)
  buttonWithText(remote, '启动 Agent').click(); await flush()
  assert.equal(f.targetChanges, 1)
  products.remote = 'running'
  buttonWithText(remote, '检查连接').click(); await flush()
  assert.equal(f.targetChanges, 2)
  buttonWithText(remote, '停止 Agent').click(); await flush()
  assert.equal(f.targetChanges, 3)
  assert.deepEqual(f.changedConnections, [])
  assert.equal(f.values.has('anybox.client.selected'), false)
})

for (const [mounted, state, checkStatus] of [
  ['offline', 'running', 200], ['offline', 'disabled', 200], ['stopped', 'disabled', 503],
]) test(`manual checks compare with the mounted service instead of the latest card (${mounted}, ${state}, ${checkStatus})`, async t => {
  let allowed = false
  const f = viewFixture(t, devices, {
    selectedId: 'local', products: { remote: state }, mounted: { remote: mounted }, checkStatus, canLeave: () => allowed,
  })
  f.setState(undefined); await flush()
  assert.equal(f.targetChanges, 0)
  const check = buttonWithText(f.row('Remote'), '检查连接')
  check.click(); await flush()
  assert.equal(f.targetChanges, 0)
  allowed = true
  check.click(); await flush()
  assert.equal(f.targetChanges, 1)
  assert.equal(f.changes, 0)
  assert.equal(f.values.has('anybox.client.selected'), false)
})

test('editing permits an empty token and closing settings clears only the secret draft', async t => {
  const f = viewFixture(t, devices)
  f.setState(undefined); await flush()
  f.view.open()
  buttonWithText(f.row('Remote'), '编辑').click()
  assert.equal(f.form.hidden, false)
  assert.equal(f.fields.get('name').value, devices[1].name)
  assert.equal(f.fields.get('endpoint').value, devices[1].endpoint)
  assert.equal(f.fields.get('token').required, false)
  assert.equal(f.view.canLeave(), true)
  f.fields.get('name').value = 'Renamed'
  f.fields.get('token').value = 'unsaved'
  f.close()
  assert.equal(f.fields.get('token').value, '')
  assert.equal(f.fields.get('name').value, 'Renamed')
  assert.equal(f.view.canLeave(), false)
  f.view.open()
  f.panel.querySelector('[data-cancel]').click()
  assert.equal(f.form.hidden, true)
  assert.equal(f.view.canLeave(), true)
  assert.equal(f.changes, 0)
})

test('removal requires confirmation for the chosen connection and its revision', async t => {
  const f = viewFixture(t, [devices[0], { ...devices[1], revision: 7 }], { selectedId: 'local' })
  f.setState(undefined); await flush()
  const remote = f.row('Remote')
  buttonWithText(remote, '移除连接').click(); await flush()
  assert.deepEqual(f.removals, [])
  assert.doesNotMatch(visibleText(remote), /重新选择工作区服务/)
  buttonWithText(remote, '确认移除').click(); await flush()
  assert.deepEqual(f.removals, [{ url: '/api/client/v1/connections/remote/delete', method: 'POST', body: { expectedRevision: 7 } }])
  assert.deepEqual(f.changedConnections, [undefined])
  assert.deepEqual(f.clearedSelections, [undefined])
})

for (const removeStatus of [200, 409]) test(`removing the workspace connection warns first and only clears selection on success (${removeStatus})`, async t => {
  const f = viewFixture(t, devices, { selectedId: 'remote', removeStatus })
  f.setState(undefined); await flush()
  const remote = f.row('Remote')
  buttonWithText(remote, '移除连接').click()
  assert.match(visibleText(remote), /重新选择工作区服务/)
  assert.equal(f.changes, 0)
  buttonWithText(remote, '确认移除').click(); await flush()
  assert.equal(f.removals.length, 1)
  assert.deepEqual(f.changedConnections, removeStatus === 200 ? [undefined] : [])
  assert.deepEqual(f.clearedSelections, removeStatus === 200 ? [true] : [])
})

test('closing settings clears issued tokens and a late issuance cannot restore them', async t => {
  const pending = Promise.withResolvers()
  let issued = 0
  const f = viewFixture(t, devices, { issue: () => ++issued === 1 ? { token: 'first-example' } : pending.promise })
  f.setState(undefined); await flush()
  const row = f.row('Remote')
  const issue = async () => {
    f.view.open()
    buttonWithText(row, '访问令牌').click(); await flush()
    row.querySelectorAll('input')[0].value = 'test device'
    buttonWithText(row, '发行设备令牌').click(); await flush()
  }
  await issue()
  assert.match(visibleText(row), /first-example/)
  f.close()
  assert.doesNotMatch(visibleText(row), /first-example/)
  await issue()
  assert.equal(f.view.canLeave(), false)
  f.close()
  pending.resolve({ token: 'late-example' }); await flush()
  assert.equal(f.view.canLeave(), true)
  assert.equal(issued, 2)
  assert.equal(row.querySelectorAll('input').length, 0)
  assert.doesNotMatch(visibleText(row), /late-example/)
})

test('disposing the page waits for token issuance without submitting it again', async t => {
  const pending = Promise.withResolvers()
  const f = viewFixture(t, devices, { issue: () => pending.promise })
  f.setState(undefined); await flush()
  const row = f.row('Remote')
  buttonWithText(row, '访问令牌').click(); await flush()
  buttonWithText(row, '发行设备令牌').click(); await flush()
  let done = false
  const exit = f.view.dispose().then(() => { done = true })
  await flush()
  assert.equal(done, false)
  pending.resolve({ token: 'late-example' })
  await exit
  assert.equal(f.targetRequests.filter(request => request.body !== undefined).length, 1)
  assert.doesNotMatch(visibleText(row), /late-example/)
})

test('the workspace switches services only after the leave guard permits it, without starting the new service', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let allowed = false
  const f = viewFixture(t, devices, { selectedId: 'local', canLeave: () => allowed })
  f.setState(undefined); await flush()
  assert.equal(f.view.selectConnection('remote'), false)
  assert.equal(f.changes, 0)
  assert.equal(f.values.has('anybox.client.selected'), false)
  allowed = true
  assert.equal(f.view.selectConnection('remote'), true)
  assert.deepEqual(f.changedConnections, [devices[1]])
  assert.equal(f.values.get('anybox.client.selected'), 'remote')
  assert.ok(f.targetRequests.every(request => request.body === undefined), 'device selection only observes target state')
  assert.equal(f.retries, 0)
})

test('a hidden connection draft blocks workspace selection and reveals its form', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = viewFixture(t, devices, { selectedId: 'local' })
  f.setState(undefined); await flush()
  f.view.open()
  assert.equal(f.form.hidden, true)
  f.panel.querySelector('[data-new]').click()
  assert.equal(f.form.hidden, false)
  assert.equal(f.fields.get('token').required, true)
  f.fields.get('name').value = 'Unsaved connection'
  f.close()
  assert.equal(f.dialog.open, false)
  assert.equal(f.view.selectConnection('remote'), false)
  assert.equal(f.changes, 0)
  assert.equal(f.values.has('anybox.client.selected'), false)
  assert.equal(f.selectedSection, 'connections'); assert.equal(f.dialog.open, true)
  assert.equal(f.fields.get('name').value, 'Unsaved connection')
  assert.ok(!f.panel.nodes.get('[data-status]').textContent, 'the settings navigation owns the switch notice')
  f.panel.querySelector('[data-cancel]').click()
  assert.equal(f.form.hidden, true)
  assert.equal(f.fields.get('name').value, '')
  assert.equal(f.view.selectConnection('remote'), true)
  assert.deepEqual(f.changedConnections, [devices[1]])
})

test('a suspended connection draft loses its token and still blocks a workspace switch', async t => {
  const f = viewFixture(t, devices, { selectedId: 'remote' })
  f.setState(undefined); await flush()
  f.view.open()
  f.panel.querySelector('[data-new]').click()
  f.fields.get('name').value = 'Draft'
  f.fields.get('token').value = 'discard-on-suspend'
  f.view.setActive(false)
  assert.equal(f.fields.get('token').value, '')
  f.close()
  f.view.setActive(true)
  assert.equal(f.view.selectConnection('local'), false)
  assert.equal(f.dialog.open, true)
  assert.equal(f.selectedSection, 'connections')
  assert.equal(f.fields.get('name').value, 'Draft')
  f.panel.querySelector('[data-cancel]').click()
  assert.equal(f.view.canLeave(), true)
  assert.equal(f.changes, 0)
})

test('unchanged, unknown and disposed device selections cannot trigger replacement or new work', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = viewFixture(t, devices, { selectedId: 'local' })
  f.setState(undefined); await flush()
  assert.equal(f.view.selectConnection('local'), true)
  assert.equal(f.view.selectConnection('unknown'), false)
  assert.equal(f.changes, 0)
  await f.view.dispose()
  assert.equal(f.view.selectConnection('remote'), false)
  assert.equal(f.changes, 0)
  assert.equal(f.values.has('anybox.client.selected'), false)
  assert.ok(f.targetRequests.every(request => request.body === undefined))
})
