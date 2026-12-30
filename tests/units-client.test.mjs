import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNativeComputerToolManifest } from '@anybox/computer-protocol'
import { createToolSelection } from '../packages/app-harness/dist/core/tool/catalog.js'
import { setupUnitsSettings, setupLocalComputerSettings, setupLocalAttachments, parseGrantList, computerScope, describeLocalAttachment } from '../packages/app-harness/dist/web/units-client.js'
import { setupUnitsSettings as setupPersonalUnitsSettings, setupLocalAttachments as setupPersonalAttachments } from '../packages/app-personal-agent/dist/web/units-client.js'
import { allowedProxyPath } from '../packages/app-harness/dist/client/gateway.js'

class Element extends EventTarget {
  hidden = false; disabled = false; open = false; value = ''; textContent = ''; className = ''; children = []; dataset = {}
  constructor(tagName) { super(); this.tagName = tagName }
  append(...children) { this.children.push(...children) }
  replaceChildren(...children) { this.children = children }
  focus() {}
  setAttribute(name, value) {
    this[name] = value
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value
  }
  find(predicate) { for (const child of this.children) { if (predicate(child)) return child; const nested = child.find?.(predicate); if (nested) return nested } return undefined }
}
function elementText(node) {
  return [node.textContent, ...node.children.map(elementText)].filter(Boolean).join(' ')
}
const flush = async () => { for (let n = 0; n < 5; n++) await new Promise(resolve => setImmediate(resolve)) }
function dom(t) {
  const previous = globalThis.document
  globalThis.document = { createElement: tagName => new Element(tagName) }
  t.after(() => { globalThis.document = previous })
}
function api(handlers) {
  const calls = []
  const source = async (path, body) => { calls.push({ path, body }); const handler = handlers[path]; if (!handler) throw Object.assign(new Error('not-found'), { status: 404, code: 'not-found' }); return handler(body) }
  return { source, calls }
}
const messageFor = error => `message:${error?.code ?? 'unknown'}`
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }

for (const [app, setup] of [['Harness', setupUnitsSettings], ['Personal Agent', setupPersonalUnitsSettings]]) {
  const harness = app === 'Harness'
  test(`${app} distinguishes native worker reports from the attachment's allowed tools`, async t => {
    dom(t)
    const scope = computerScope([], ['native.build'])
    const tools = ['native.build', 'other.deploy'].map(toolId => ({ toolId, version: 'v1', definition: { name: toolId.replace('.', '_') } }))
    tools[0].shell = 'bash'
    const { source, calls } = api({
      '/units/attachments': () => [{ attachmentId: 'mac', unitKind: 'computer', unitId: 'mac-worker', origin: 'remote',
        state: 'approved', scope, requestedScope: scope, epoch: 1 }],
      '/computer-environments': () => ({ environments: [{ environmentId: 'mac', unitId: 'mac-worker', origin: 'remote',
        state: 'approved', connectionState: 'connected', toolSupport: { state: 'reported', manifest: { schemaVersion: 2, tools } } }] }),
      '/tool-environments': () => [{ environmentId: 'computer', selectionId: 'mac', targetId: 'mac@1', name: 'Mac',
        agents: [], tools: [tools[0]] }],
      '/units/attach-codes': () => ({ attachment: {}, code: 'sample' }),
    })
    const panel = new Element(), toolsPanel = new Element()
    const view = harness ? setup(source, messageFor, panel, undefined, toolsPanel) : setup(source, messageFor, panel)
    t.after(() => view.dispose())
    await flush()
    const report = elementText(panel.find(node => node.dataset.attachmentId === 'mac'))
    assert.match(report, /native\.build · Bash/)
    assert.match(report, /other\.deploy（超出工具范围）/)
    assert.doesNotMatch(report, /native\.build（超出工具范围）/)
    const catalog = elementText(harness ? toolsPanel : panel.children.filter(node => node.className.split(' ').includes('execution-environment-section'))[1])
    assert.match(catalog, /native\.build/)
    assert.doesNotMatch(catalog, /other\.deploy|exec_command/)
    const form = panel.find(node => node.tagName === 'form' && node.find(child => child.textContent === '生成附着码'))
    const input = form.find(node => node.tagName === 'input' && node.type === 'text')
    input.value = '"native,broken'
    form.dispatchEvent(new Event('submit'))
    await flush()
    assert.equal(calls.some(call => call.body), false)
    input.value = 'native.build, "native,test"'
    form.dispatchEvent(new Event('submit'))
    await flush()
    assert.deepEqual(calls.find(call => call.path === '/units/attach-codes').body.scope.tools, ['native.build', 'native,test'])
  })

  test(`${app} manages the client-local Computer without a selected connection`, async t => {
    dom(t)
    const pending = deferred()
    const { source, calls } = api({
      '/computer/status': () => ({ state: 'running', supported: true, workerId: 'local-worker', attachments: [] }),
      '/computer/attachments': () => pending.promise,
    })
    const panel = new Element()
    const view = harness ? setupLocalComputerSettings(source, messageFor, panel) : setup(undefined, messageFor, panel, source)
    const close = () => harness ? view.close() : view.closeLocalComputer()
    t.after(async () => { pending.resolve({ attachmentId: 'accepted' }); await view.dispose() })
    const control = () => panel.find(node => node.tagName === 'button' && node.textContent === '管理本机 Computer worker')
    const codeField = () => panel.find(node => node.type === 'password')
    const openLocalWorker = async () => {
      if (harness) view.open()
      else {
        assert.ok(control(), 'settings contains the client-local Computer worker entry')
        control().dispatchEvent(new Event('click'))
      }
      await flush()
      assert.ok(panel.find(node => node.textContent === '运行中'))
    }
    if (!harness) assert.ok(panel.find(node => node.textContent === '执行环境'))
    assert.deepEqual(calls, [], 'mounting the settings does not start or query the worker')
    await openLocalWorker()
    const sharingTitle = harness ? '连接到其他 Agent 服务' : '连接到其他执行设备'
    const sharing = panel.find(node => node.tagName === 'details' && node.find(child => child.textContent === sharingTitle))
    assert.ok(sharing)
    assert.equal(sharing.open, false, 'sharing is collapsed even when the worker is running')
    sharing.open = true
    const draft = codeField()
    draft.value = 'unsent-code'
    sharing.open = false
    sharing.dispatchEvent(new Event('toggle'))
    assert.equal(draft.value, '', 'collapsing sharing clears a typed attachment code')
    draft.value = 'another-unsent-code'
    await close()
    assert.equal(draft.value, '', 'closing settings clears a typed attachment code')
    assert.deepEqual(calls.map(call => call.path), ['/computer/status'])

    await openLocalWorker()
    const code = codeField()
    code.value = 'one-time-code'
    panel.find(node => node.type === 'url').value = 'https://remote.example'
    const form = panel.find(node => node.tagName === 'form' && node.find(child => child === code))
    assert.ok(form)
    form.dispatchEvent(new Event('submit', { cancelable: true }))
    await flush()
    assert.equal(view.canLeave(), false, 'an accepted attachment blocks leaving the page')
    assert.equal(code.value, '')
    assert.deepEqual(calls.find(call => call.path === '/computer/attachments'), {
      path: '/computer/attachments', body: { harnessUrl: 'https://remote.example', code: 'one-time-code', ceiling: computerScope([], []) },
    })
    let exited = false
    const closing = close().then(() => { exited = true })
    await flush()
    assert.equal(exited, false, 'closing the settings still owns the accepted local request')
    assert.equal(view.canLeave(), false, 'a closed panel still protects the pending write')
    pending.resolve({ attachmentId: 'accepted' })
    await closing
    assert.equal(view.canLeave(), true)
    assert.ok(calls.every(call => call.path.startsWith('/computer/')), 'only client-local worker routes are used')
  })

  test(`${app} prioritizes the selected execution device and hides codes when settings close`, async t => {
    dom(t)
    const pending = deferred()
    const environment = { environmentId: 'local:computer', origin: 'local', state: 'approved', unitId: 'computer-local', connectionState: 'on-demand' }
    const { source } = api({
      '/units/attachments': () => [],
      '/computer-environments': () => ({ defaultEnvironmentId: environment.environmentId, environments: [environment] }),
      '/tool-environments': () => [{ environmentId: 'mcp', targetId: 'mcp-notes', name: 'Notes', agents: [], tools: [{ toolId: 'notes.read' }] }],
      '/units/attach-codes': () => pending.promise,
    })
    const local = api({ '/computer/status': () => ({ state: 'stopped', supported: true, attachments: [] }) })
    const panel = new Element(), toolsPanel = new Element()
    const view = harness ? setup(source, messageFor, panel, undefined, toolsPanel) : setup(source, messageFor, panel, local.source)
    t.after(async () => { pending.resolve({ attachment: {}, code: 'one-time-code' }); await view.dispose() })
    await flush()
    const sections = panel.children.filter(node => node.className.split(' ').includes('execution-environment-section'))
    assert.equal(sections.length, harness ? 1 : 3)
    assert.ok(sections[0].find(node => node.dataset.attachmentId === 'local:computer'))
    assert.ok((harness ? toolsPanel : sections[1]).find(node => node.tagName === 'summary' && elementText(node).includes('Notes')))
    if (harness) {
      assert.doesNotMatch(elementText(panel), /Notes|工具来源/)
      assert.doesNotMatch(elementText(toolsPanel), /附着码|电脑接入/)
      assert.equal(panel.find(node => node.tagName === 'h3'), undefined)
    }
    if (harness) assert.equal(panel.find(node => node.textContent === '管理本机 Computer worker'), undefined)
    else assert.ok(sections[2].find(node => node.textContent === '管理本机 Computer worker'))
    assert.deepEqual(local.calls, [])
    const connecting = sections[0].find(node => node.tagName === 'details' && node.find(child => child.textContent === '接入另一台电脑'))
    assert.equal(connecting?.open, false)
    connecting.open = true
    const issuing = view.issue({ projects: [], tools: [] })
    await flush()
    await view.close()
    pending.resolve({ attachment: {}, code: 'one-time-code' })
    assert.equal(await issuing, 'one-time-code')
    assert.equal(view.snapshot().code, '')
    assert.equal(connecting.open, false)
    assert.equal(panel.find(node => node.textContent.includes('one-time-code')), undefined)
  })
}

test('Harness shares one read-only computer list per refresh even when grant or tool lookups fail', async t => {
  dom(t)
  const computer = { environmentId: 'local:computer', origin: 'local', state: 'approved', connectionState: 'on-demand' }
  const inventory = { defaultEnvironmentId: computer.environmentId, environments: [computer] }
  let read = () => inventory
  const { source, calls } = api({
    '/computer-environments': () => read(),
    '/units/attachments': () => { throw Object.assign(new Error(), { code: 'grants-unavailable' }) },
    '/tool-environments': () => { throw Object.assign(new Error(), { code: 'catalog-unavailable' }) },
  })
  const panel = new Element(), toolsPanel = new Element(), updates = []
  const view = setupUnitsSettings(source, messageFor, panel, (value, error) => updates.push({ value, error }), toolsPanel)
  t.after(() => view.dispose())
  await flush()
  assert.deepEqual(updates, [{ value: inventory, error: undefined }])
  assert.match(elementText(panel), /服务所在电脑/)
  assert.equal(view.snapshot().notice, 'message:grants-unavailable')
  assert.match(elementText(toolsPanel), /message:catalog-unavailable/)
  assert.doesNotMatch(elementText(panel), /catalog-unavailable/)
  assert.doesNotMatch(elementText(toolsPanel), /grants-unavailable/)
  read = () => { throw Object.assign(new Error(), { code: 'computers-unavailable' }) }
  await view.refresh()
  assert.deepEqual(updates[1], { value: undefined, error: 'message:computers-unavailable' })
  assert.equal(panel.find(node => node.dataset.attachmentId === computer.environmentId), undefined)
  read = () => inventory
  await view.refresh()
  assert.deepEqual(updates[2], updates[0])
  assert.equal(updates.length, 3)
  assert.equal(calls.filter(call => call.path === '/computer-environments').length, 3)
  assert.ok(calls.every(call => call.body === undefined && !call.path.startsWith('/computer/')))
})

test('the selected computer uses current permissions without accessing the worker or waiting for the tool catalog', async t => {
  dom(t)
  const catalog = deferred(), grants = deferred(), updates = [], detail = new Element()
  const manifest = createNativeComputerToolManifest(createToolSelection(['apply_patch', 'bash', 'read_file']).tools)
  const local = { environmentId: 'local:computer', origin: 'local', unitId: 'local-unit', state: 'approved', connectionState: 'on-demand',
    toolSupport: { state: 'reported', manifest } }
  const remote = { environmentId: 'remote-machine', origin: 'remote', unitId: 'remote-unit', state: 'approved', connectionState: 'connected',
    platform: 'linux', architecture: 'arm64', toolSupport: { state: 'reported', manifest: { tools: [{ toolId: 'tool.reported' }] } } }
  const inventory = { defaultEnvironmentId: local.environmentId, environments: [local, remote] }
  const { source, calls } = api({
    '/computer-environments': () => inventory,
    '/units/attachments': () => grants.promise,
    '/tool-environments': () => catalog.promise,
  })
  const panel = new Element(), view = setupUnitsSettings(source, messageFor, panel, value => updates.push(value), new Element())
  t.after(async () => { grants.resolve([]); catalog.resolve([]); await view.dispose() })
  await flush()
  assert.deepEqual(updates, [inventory])
  view.showComputer(detail, local.environmentId)
  view.showComputer(detail, remote.environmentId)
  grants.resolve([local, remote].map(item => ({
    attachmentId: item.environmentId, unitId: item.unitId, unitKind: 'computer', state: 'approved', epoch: 4,
    scope: computerScope(['/' + item.origin], ['tool.' + item.origin]), requestedScope: computerScope(['/requested'], []),
  })))
  await flush()
  const text = elementText(detail)
  for (const label of ['已连接', 'Linux · arm64', '已批准', '/remote', 'tool.remote', 'tool.reported', 'remote-machine', 'remote-unit', '授权代次 4']) {
    assert.ok(text.includes(label), label)
  }
  assert.doesNotMatch(text, /local-unit|\/local|requested/)
  assert.equal(detail.find(node => ['button', 'details'].includes(node.tagName)), undefined)
  assert.ok(panel.find(node => node.textContent === '撤销附着'), 'service controls remain available')
  view.showComputer(detail, local.environmentId)
  assert.match(elementText(detail), /按需启动.*\/local.*tool.local/)
  const report = detail.find(node => node.className === 'environment-reported-tools')
  assert.deepEqual(report.children.map(item => item.textContent), ['apply_patch（超出工具范围）', 'bash（超出工具范围）', 'read_file（超出工具范围）'])
  assert.doesNotMatch(elementText(detail), /remote|tool.reported/)
  view.showComputer(detail)
  catalog.resolve([])
  await flush()
  assert.equal(detail.children.length, 0)
  assert.equal(calls.length, 3)
  assert.ok(calls.every(call => call.body === undefined))
})

test('a selected computer never retains grants from failed, mismatched or revoked observations', async t => {
  dom(t)
  const machine = { environmentId: 'remote-machine', origin: 'remote', state: 'approved', unitId: 'remote', connectionState: 'offline' }
  const grant = { attachmentId: machine.environmentId, unitKind: 'computer', unitId: machine.unitId, state: 'approved', scope: computerScope(['/private'], []), epoch: 3 }
  let read = () => [machine], permissions = () => [grant]
  const { source } = api({
    '/computer-environments': () => ({ environments: read() }),
    '/units/attachments': () => permissions(),
    '/tool-environments': () => [],
  })
  const detail = new Element(), view = setupUnitsSettings(source, messageFor, new Element(), undefined, new Element())
  t.after(() => view.dispose())
  view.showComputer(detail, machine.environmentId)
  await flush()
  assert.match(elementText(detail), /离线.*\/private/)
  permissions = () => { throw new Error('unavailable') }
  await view.refresh()
  assert.match(elementText(detail), /离线.*授权范围.*无法读取/)
  assert.doesNotMatch(elementText(detail), /private/)
  permissions = () => [{ ...grant, unitId: 'other' }]
  await view.refresh()
  assert.match(elementText(detail), /不可用/)
  permissions = () => [grant]
  for (const current of [[{ ...machine, state: 'revoked' }], []]) {
    read = () => current
    await view.refresh()
    assert.match(elementText(detail), /不可用/)
    assert.doesNotMatch(elementText(detail), /private|remote-machine/)
  }
  read = () => { throw Object.assign(new Error(), { code: 'inventory-error' }) }
  await view.refresh()
  assert.match(elementText(detail), /message:inventory-error/)
  read = () => [machine]
  await view.refresh()
  assert.match(elementText(detail), /\/private/)
  await view.dispose()
  detail.append(new Element('replacement'))
  view.showComputer(detail, machine.environmentId)
  assert.equal(detail.children[0].tagName, 'replacement')
})

test('Harness never publishes superseded or disposed computer inventory reads', async t => {
  dom(t)
  const first = deferred(), last = deferred(), detail = new Element()
  const computer = { environmentId: 'local:computer', origin: 'local', state: 'approved', connectionState: 'on-demand', unitId: 'current-service' }
  const inventory = { defaultEnvironmentId: computer.environmentId, environments: [computer] }
  const responses = [first.promise, inventory, last.promise], updates = []
  const { source } = api({
    '/computer-environments': () => responses.shift(),
    '/units/attachments': () => [],
    '/tool-environments': () => [],
  })
  const view = setupUnitsSettings(source, messageFor, new Element(), value => updates.push(value), new Element())
  t.after(async () => { first.resolve(inventory); last.resolve(inventory); await view.dispose() })
  view.showComputer(detail, computer.environmentId)
  await view.refresh()
  first.resolve({ ...inventory, environments: [{ ...computer, unitId: 'stale-service' }] })
  await flush()
  assert.deepEqual(updates, [inventory])
  assert.match(elementText(detail), /current-service/)
  const pending = view.refresh()
  await flush()
  const closing = view.dispose()
  assert.equal(detail.children.length, 0)
  detail.append(new Element('replacement'))
  last.resolve(inventory)
  await Promise.all([closing, pending])
  assert.deepEqual(updates, [inventory])
  assert.equal(detail.children[0].tagName, 'replacement')
})

test('Harness refreshes tool sources independently of pending grants, cancels prior calls and ignores late catalogs', async t => {
  dom(t)
  const computers = new Element(), tools = new Element(), pending = deferred(), grants = deferred()
  const catalogSignals = [], grantSignals = []
  const target = name => ({ environmentId: 'mcp', targetId: name, name, agents: [], tools: [{ toolId: 'notes.read' }] })
  const view = setupUnitsSettings(async (path, _body, signal) => {
    if (path === '/units/attachments') { grantSignals.push(signal); return grants.promise }
    if (path === '/computer-environments') return { environments: [] }
    assert.equal(path, '/tool-environments')
    catalogSignals.push(signal)
    return catalogSignals.length === 1 ? pending.promise : [target('New catalog')]
  }, messageFor, computers, undefined, tools)
  t.after(async () => { grants.resolve([]); pending.resolve([]); await view.dispose() })
  await flush()
  tools.find(node => node['aria-label'] === '刷新工具来源').dispatchEvent(new Event('click'))
  await flush()
  assert.equal(catalogSignals[0].aborted, true)
  assert.equal(grantSignals.length, 1)
  assert.equal(grantSignals[0].aborted, false)
  assert.match(elementText(tools), /New catalog/)
  pending.resolve([target('Old catalog')])
  await flush()
  assert.doesNotMatch(elementText(tools), /Old catalog/)
  assert.doesNotMatch(elementText(computers), /New catalog/)
  const closing = view.dispose()
  assert.equal(grantSignals[0].aborted, true)
  assert.equal(tools.children.length, 0)
  grants.resolve([])
  await closing
})

test('Harness protects draft code scopes until cancellation or acceptance and clears issued codes on close', async t => {
  dom(t)
  const panel = new Element()
  const { source, calls } = api({
    '/units/attachments': () => [], '/computer-environments': () => ({ environments: [] }), '/tool-environments': () => [],
    '/units/attach-codes': () => ({ attachment: {}, code: 'once' }),
  })
  const view = setupUnitsSettings(source, messageFor, panel, undefined, new Element())
  t.after(() => view.dispose())
  await flush()
  const details = panel.find(node => node.tagName === 'details' && node.find(child => child.textContent === '接入另一台电脑'))
  const projects = details.find(node => node.tagName === 'textarea')
  const tools = details.find(node => node.type === 'text')
  projects.value = '/private'
  assert.equal(view.canLeave(), false)
  assert.equal(details.open, true)
  await view.close()
  assert.equal(projects.value, '/private')
  details.find(node => node.textContent === '取消').dispatchEvent(new Event('click'))
  assert.equal(projects.value, '')
  assert.equal(view.canLeave(), true)
  tools.value = 'read'
  assert.equal(view.canLeave(), false)
  details.find(node => node.tagName === 'form').dispatchEvent(new Event('submit'))
  await flush()
  assert.deepEqual(calls.find(call => call.body).body.scope.tools, ['read'])
  assert.equal(view.canLeave(), true)
  assert.equal(view.snapshot().code, 'once')
  assert.equal(tools.value, 'read', 'a second code must not default to unrestricted access')
  await view.close()
  assert.equal(view.snapshot().code, '')
  assert.doesNotMatch(elementText(panel), /once/)
})

test('Harness preserves local worker drafts across dialog close, clears codes and protects permission forms during status refresh', async t => {
  dom(t)
  const panel = new Element(), lateStatus = deferred()
  const attachment = { attachmentId: 'worker', harnessUrl: 'https://a.example', instanceId: 'a', state: 'approved',
    connection: 'connected', lastError: null, ceiling: computerScope(['/work'], []) }
  const status = { state: 'running', supported: true, attachments: [attachment] }
  let next = status
  const { source, calls } = api({ '/computer/status': () => next })
  const view = setupLocalComputerSettings(source, messageFor, panel)
  t.after(async () => { lateStatus.resolve(status); await view.dispose() })
  view.open()
  await flush()
  const sharing = panel.find(node => node.tagName === 'details' && node.find(child => child.textContent === '连接到其他 Agent 服务'))
  const url = sharing.find(node => node.type === 'url'), code = sharing.find(node => node.type === 'password')
  url.value = 'https://b.example'; code.value = 'draft-code'
  assert.equal(view.canLeave(), false)
  assert.equal(sharing.open, true)
  await view.close()
  assert.equal(code.value, '')
  assert.equal(panel.find(node => node.type === 'url').value, 'https://b.example')
  assert.equal(view.canLeave(), false)
  sharing.find(node => node.textContent === '取消').dispatchEvent(new Event('click'))
  assert.equal(view.canLeave(), true)
  next = lateStatus.promise
  panel.find(node => node.textContent === '刷新状态').dispatchEvent(new Event('click'))
  await flush()
  const row = panel.find(node => node.dataset.attachmentId === 'worker')
  row.find(node => node.textContent === '配置权限').dispatchEvent(new Event('click'))
  assert.equal(view.canLeave(), true)
  const directory = row.find(node => node.tagName === 'textarea')
  directory.value = '/other'
  assert.equal(view.canLeave(), false)
  lateStatus.resolve(status)
  await flush()
  await view.close()
  assert.equal(panel.find(node => node.dataset.attachmentId === 'worker').find(node => node.tagName === 'textarea').value, '/other')
  row.find(node => node.textContent === '取消').dispatchEvent(new Event('click'))
  assert.equal(view.canLeave(), true)
  assert.ok(calls.every(call => call.path === '/computer/status' && call.body === undefined))
})

test('a failed worker attachment finishing after close retains its fields but never its code', async t => {
  dom(t)
  const panel = new Element(), pending = deferred()
  const { source, calls } = api({
    '/computer/status': () => ({ state: 'running', supported: true, attachments: [] }),
    '/computer/attachments': () => pending.promise,
  })
  const view = setupLocalComputerSettings(source, messageFor, panel)
  t.after(async () => { pending.resolve({}); await view.dispose() })
  view.open()
  await flush()
  const url = panel.find(node => node.type === 'url'), code = panel.find(node => node.type === 'password')
  url.value = 'https://b.example'; code.value = 'sample'
  panel.find(node => node.tagName === 'form').dispatchEvent(new Event('submit'))
  const closing = view.close()
  assert.equal(code.value, '')
  assert.equal(view.canLeave(), false)
  pending.resolve(Promise.reject(Object.assign(new Error(), { code: 'unavailable' })))
  await closing
  assert.equal(panel.find(node => node.type === 'url').value, 'https://b.example')
  assert.equal(panel.find(node => node.type === 'password').value, '')
  assert.equal(view.canLeave(), false)
  assert.equal(calls.filter(call => call.body).length, 1)
  panel.find(node => node.textContent === '取消').dispatchEvent(new Event('click'))
  assert.equal(view.canLeave(), true)
})

test('closing an attachment view drops its code immediately and joins writes without clearing a replacement view', async t => {
  dom(t)
  const pending = deferred(), section = new Element()
  const old = setupLocalAttachments(async (_path, body) => body ? pending.promise : { state: 'running', supported: true, attachments: [] }, messageFor, section, 'Old device')
  let replacement, closing, submitted
  t.after(async () => { pending.resolve({ attachmentId: 'old' }); await Promise.allSettled([submitted, closing, old.dispose(), replacement?.dispose()]) })
  await flush()
  const codeInput = section.find(node => node.type === 'password'); codeInput.value = 'one-time-code'
  assert.equal(old.canLeave(), false, 'unsent attachment code protects the local form')
  submitted = old.attach({ harnessUrl: 'https://remote.example', code: codeInput.value, projects: [], tools: [] })
  assert.equal(old.canLeave(), false, 'a submitted attachment must finish before switching devices')
  await flush()
  let closed = false
  closing = old.dispose().then(() => { closed = true })
  assert.equal(codeInput.value, '', 'closing drops the typed secret before the write exits')
  assert.equal(closed, false)
  replacement = setupLocalAttachments(async () => ({ state: 'running', supported: true, attachments: [] }), messageFor, section, 'New device')
  await flush()
  const replacementNodes = [...section.children]
  pending.resolve({ attachmentId: 'old' })
  await Promise.allSettled([submitted, closing])
  assert.equal(closed, true)
  assert.deepEqual(section.children, replacementNodes, 'old cleanup cannot remove the new view')
  await old.dispose()
  assert.deepEqual(section.children, replacementNodes, 'repeated old cleanup remains harmless')
})

test('a closed units settings view joins code issuance without publishing its late secret or clearing its replacement', async t => {
  dom(t)
  const pending = deferred(), panel = new Element(), toolsPanel = new Element()
  const old = setupUnitsSettings(async (_path, body) => body ? pending.promise : [], messageFor, panel, undefined, toolsPanel)
  let replacement, closing, issuing
  t.after(async () => { pending.resolve({ attachment: {}, code: 'late-secret' }); await Promise.allSettled([issuing, closing, old.dispose(), replacement?.dispose()]) })
  await flush()
  assert.equal(old.canLeave(), true)
  issuing = old.issue({ projects: [], tools: [] })
  assert.equal(old.canLeave(), false, 'a submitted one-time code must finish before switching devices')
  await flush()
  let closed = false
  closing = old.dispose().then(() => { closed = true })
  assert.equal(closed, false)
  replacement = setupUnitsSettings(async () => [], messageFor, panel, undefined, toolsPanel)
  await flush()
  const replacementNodes = [...panel.children], replacementTools = [...toolsPanel.children]
  pending.resolve({ attachment: {}, code: 'late-secret' })
  await Promise.allSettled([issuing, closing])
  assert.equal(closed, true)
  assert.equal(old.snapshot().code, '')
  assert.deepEqual(panel.children, replacementNodes)
  assert.equal(JSON.stringify(panel).includes('late-secret'), false)
  await old.dispose()
  assert.deepEqual(panel.children, replacementNodes)
  assert.deepEqual(toolsPanel.children, replacementTools)
})

test('grant lists and scopes are pure and attachment descriptions stay free of secrets', () => {
  assert.deepEqual(parseGrantList(' /a\n/b,/a , '), ['/a', '/b'])
  assert.deepEqual(computerScope([], []), { kind: 'computer', projects: 'all', tools: 'all' })
  assert.deepEqual(computerScope(['/a'], ['bash']), { kind: 'computer', projects: ['/a'], tools: ['bash'] })
  assert.ok(describeLocalAttachment({ attachmentId: 'a', harnessUrl: 'https://h.example', instanceId: 'i', state: 'approved', connection: 'offline', lastError: 'unit-unreachable', ceiling: { kind: 'computer', projects: 'all', tools: 'all' } }).includes('离线'))
})

test('the owner-side units settings list, issue one-time codes and revoke through the fixed device API', async t => {
  dom(t)
  let attachments = [{ attachmentId: 'local:computer', unitKind: 'computer', origin: 'local', state: 'approved', unitId: 'computer-local', epoch: 1, scope: { kind: 'computer', projects: 'all', tools: 'all' }, requestedScope: { kind: 'computer', projects: 'all', tools: 'all' } }]
  const { source, calls } = api({
    '/units/attachments': () => attachments,
    '/computer-environments': () => ({ defaultEnvironmentId: 'local:computer', environments: attachments.filter(a => a.unitKind === 'computer').map(a => ({ environmentId: a.attachmentId, origin: a.origin, state: a.state, unitId: a.unitId, platform: null, architecture: null, connectionState: a.state === 'approved' ? a.origin === 'local' ? 'on-demand' : 'offline' : a.state })) }),
    '/units/attach-codes': body => { const attachment = { attachmentId: 'remote-1', unitKind: body.unitKind, origin: 'remote', state: 'pending', unitId: null, epoch: 1, scope: null, requestedScope: body.scope }; attachments = [...attachments, attachment]; return { attachment, code: 'secret-code' } },
    '/units/attachments/remote-1/revoke': () => { attachments = attachments.map(a => a.attachmentId === 'remote-1' ? { ...a, state: 'revoked', epoch: 2 } : a); return attachments[1] },
  })
  const panel = new Element()
  const view = setupUnitsSettings(source, messageFor, panel, undefined, new Element())
  t.after(() => view.dispose())
  await flush()
  assert.equal(view.snapshot().attachments.length, 1)
  assert.ok(panel.find(node => node.textContent === '服务所在电脑'))
  assert.ok(panel.find(node => node.textContent === '电脑接入'))
  const code = await view.issue({ projects: ['/work'], tools: [] })
  assert.equal(code, 'secret-code')
  assert.deepEqual(calls.find(call => call.path === '/units/attach-codes'), { path: '/units/attach-codes', body: { unitKind: 'computer', scope: { kind: 'computer', projects: ['/work'], tools: 'all' } } })
  assert.ok(panel.find(node => typeof node.textContent === 'string' && node.textContent.includes('secret-code')), 'the code is shown once after issuing')
  assert.equal(view.snapshot().attachments.length, 2)
  const row = panel.find(node => node.dataset?.attachmentId === 'remote-1')
  assert.ok(row); assert.ok(row.find(node => node.textContent === '撤销附着'), 'remote attachments can be revoked')
  assert.ok(elementText(row).includes('/work'), 'the pending attachment shows its requested directory scope')
  assert.equal(panel.find(node => node.dataset?.attachmentId === 'local:computer').find(node => node.textContent === '撤销附着'), undefined, 'local attachments cannot be revoked')
  await view.revoke('remote-1')
  assert.equal(view.snapshot().attachments[1].state, 'revoked')
  assert.ok(calls.some(call => call.path === '/units/attachments/remote-1/revoke'))
  const failing = api({ '/units/attachments': () => { throw Object.assign(new Error('closed'), { status: 503, code: 'unit-attachments-closed' }) }, '/computer-environments': () => ({ defaultEnvironmentId: 'local:computer', environments: [] }) })
  const broken = setupUnitsSettings(failing.source, messageFor, new Element(), undefined, new Element())
  t.after(() => broken.dispose())
  await flush()
  assert.equal(broken.snapshot().notice, 'message:unit-attachments-closed')
})

test('the device-owner attachment entry consumes codes with explicit ceilings and revokes locally', async t => {
  dom(t)
  let attachments = []
  const { source, calls } = api({
    '/computer/status': () => ({ state: 'running', supported: true, workerId: 'worker', attachments }),
    '/computer/attachments': body => {
      if (body.code !== 'good') throw Object.assign(new Error('unit-code-invalid'), { status: 409, code: 'unit-code-invalid' })
      const attached = { attachmentId: 'remote-1', harnessUrl: body.harnessUrl, instanceId: 'remote-instance', state: 'approved', ceiling: body.ceiling, connection: 'connecting', lastError: null }
      attachments = [attached]; return attached
    },
    '/computer/attachments/remote-1/permissions': body => { attachments = attachments.map(a => ({ ...a, ceiling: body.ceiling })); return attachments[0] },
    '/computer/attachments/remote-1/revoke': () => { attachments = attachments.map(a => ({ ...a, state: 'revoked', connection: 'revoked' })); return attachments[0] },
  })
  const section = new Element()
  const view = setupLocalAttachments(source, messageFor, section, 'Laptop')
  t.after(() => view.dispose())
  await flush()
  assert.ok(section.find(node => node.textContent === '尚未连接到其他 Agent 服务。'))
  await assert.rejects(view.attach({ harnessUrl: 'https://h.example', code: 'bad', projects: [], tools: [] }), { code: 'unit-code-invalid' })
  assert.equal(view.snapshot().notice, 'message:unit-code-invalid')
  const attached = await view.attach({ harnessUrl: 'https://h.example', code: 'good', projects: ['/work'], tools: ['bash'] })
  assert.equal(attached.attachmentId, 'remote-1')
  assert.deepEqual(calls.find(call => call.body?.code === 'good').body, { harnessUrl: 'https://h.example', code: 'good', ceiling: { kind: 'computer', projects: ['/work'], tools: ['bash'] } })
  assert.ok(!JSON.stringify(section.children.map(child => child.textContent)).includes('good'), 'the consumed code is not displayed')
  assert.equal(view.snapshot().attachments[0].connection, 'connecting')
  await view.permissions('remote-1', { projects: ['/restricted'], tools: [] })
  assert.deepEqual(view.snapshot().attachments[0].ceiling, { kind: 'computer', projects: ['/restricted'], tools: [] })
  assert.ok(calls.every(call => call.path.startsWith('/computer/')), 'management uses the local client, never a connection gateway')
  await view.revoke('remote-1')
  assert.equal(view.snapshot().attachments[0].state, 'revoked')
})

test('execution environment settings show Computer sources and their connection states without including Models', async t => {
  dom(t)
  const attachments = [
    { attachmentId: 'local:computer', unitKind: 'computer', origin: 'local', state: 'approved', unitId: 'computer-local', epoch: 1, scope: computerScope([], []), requestedScope: computerScope([], []) },
    { attachmentId: 'local:models', unitKind: 'models', origin: 'local', state: 'approved', unitId: 'models-local', epoch: 1, scope: { kind: 'models', access: 'manage', configurations: 'all' }, requestedScope: { kind: 'models', access: 'manage', configurations: 'all' } },
  ]
  const environments = [
    { environmentId: 'local:computer', origin: 'local', state: 'approved', unitId: 'computer-local', platform: 'linux', architecture: 'x64', connectionState: 'on-demand', toolSupport: { state: 'unknown' } },
    { environmentId: 'remote-laptop', origin: 'remote', state: 'approved', unitId: 'laptop', platform: 'win32', architecture: 'x64', connectionState: 'offline', toolSupport: { state: 'reported', manifest: { tools: [] } } },
    { environmentId: 'remote-server', origin: 'remote', state: 'approved', unitId: 'server', platform: 'linux', architecture: 'arm64', connectionState: 'connected', toolSupport: { state: 'reported', manifest: { tools: [{ toolId: 'exec_command' }] } } },
  ]
  const { source } = api({ '/units/attachments': () => attachments,
    '/computer-environments': () => ({ defaultEnvironmentId: 'local:computer', environments }) })
  const panel = new Element(), view = setupUnitsSettings(source, messageFor, panel, undefined, new Element())
  t.after(() => view.dispose())
  await flush()
  assert.equal(view.snapshot().attachments.length, 1)
  assert.ok(panel.find(node => node.textContent === '电脑接入'))
  for (const [id, label, state, count] of [
    ['local:computer', '服务所在电脑', '按需启动', null],
    ['remote-laptop', 'Windows 电脑', '离线', 0],
    ['remote-server', 'Linux 电脑', '已连接', 1],
  ]) {
    const row = panel.find(node => node.dataset.attachmentId === id)
    const details = row.tagName === 'details' ? row : row.find(node => node.tagName === 'details')
    assert.equal(details.open, false)
    const summary = elementText(details.children.find(node => node.tagName === 'summary'))
    assert.ok(summary.includes(label) && summary.includes(state), summary)
    assert.ok(!summary.includes(id), 'the summary omits the full environment identifier')
    const identity = details.find(node => node.tagName === 'details' && node.children.some(child =>
      child.tagName === 'summary' && child.textContent === '技术标识'))
    assert.ok(identity)
    assert.equal(identity.open, false)
    assert.ok(elementText(identity).includes(id))
    if (count === null) {
      assert.doesNotMatch(summary, /0 项工具/)
      assert.match(elementText(details), /Worker 尚未报告工具/)
    } else assert.ok(summary.includes(`Worker 已报告 ${count} 项工具`), summary)
  }
  assert.equal(panel.find(node => node.textContent === 'local:models'), undefined)
})

test('Harness tool sources summarize grants and list each tool with its authorized agents', async t => {
  dom(t)
  const targetId = JSON.stringify(['local:computer', 'computer-local', 1])
  const toolIds = ['exec_command', 'write_stdin', 'view_image']
  const { source } = api({
    '/units/attachments': () => [],
    '/computer-environments': () => ({ defaultEnvironmentId: 'local:computer', environments: [] }),
    '/tool-environments': () => [{
      environmentId: 'computer', targetId, name: '执行端本机',
      tools: toolIds.map(toolId => ({ environmentId: 'computer', targetId, toolId, version: '1' })),
      agents: [{ id: 'dev', name: '开发助手', toolIds: toolIds.slice(0, 2) }, { id: 'reviewer', toolIds: toolIds.slice(0, 1) }],
    }],
  })
  const panel = new Element(), view = setupUnitsSettings(source, messageFor, new Element(), undefined, panel)
  t.after(() => view.dispose())
  await flush()
  assert.ok(panel.find(node => node['aria-label'] === '刷新工具来源'))
  const target = panel.find(node => node.tagName === 'details' && node.children.some(child =>
    child.tagName === 'summary' && elementText(child).includes('服务所在电脑')))
  assert.ok(target)
  assert.equal(target.open, false)
  const summary = elementText(target.children.find(node => node.tagName === 'summary'))
  assert.match(summary, /3 项工具/)
  assert.match(summary, /2 个已授权 Agent/)
  assert.ok(!summary.includes(targetId))
  target.open = true
  const identities = target.find(node => node.tagName === 'details' && node.children.some(child =>
    child.tagName === 'summary' && child.textContent === '技术标识'))
  assert.ok(identities)
  assert.equal(identities.open, false)
  assert.ok(elementText(identities).includes(targetId))
  assert.equal(elementText(target).split(targetId).length - 1, 1)
  const expectedGrants = [['开发助手', 'reviewer'], ['开发助手'], ['未授权']]
  for (const [index, toolId] of toolIds.entries()) {
    const row = target.find(node => node.tagName === 'tr' && elementText(node).includes(toolId))
    assert.ok(row, toolId)
    assert.equal(elementText(target).split(toolId).length - 1, 1)
    const grants = elementText(row.children.find(node => node.tagName === 'td'))
    assert.deepEqual(grants.split('、').sort(), expectedGrants[index].sort())
  }
  await view.refresh()
  const refreshed = panel.find(node => node.tagName === 'details' && node.children.some(child =>
    child.tagName === 'summary' && elementText(child).includes('服务所在电脑')))
  assert.equal(refreshed.open, true, 'refresh keeps the same tool source expanded')
})

test('opening and refreshing local worker management never starts it; explicit start enables attachment controls', async t => {
  dom(t)
  let running = false
  const { source, calls } = api({
    '/computer/status': () => ({ state: running ? 'running' : 'stopped', supported: true, attachments: [] }),
    '/computer/start': () => { running = true; return {} },
  })
  const section = new Element(), view = setupLocalAttachments(source, messageFor, section, '本机')
  t.after(() => view.dispose())
  await flush(); await view.refresh()
  assert.deepEqual(calls.map(call => call.path), ['/computer/status', '/computer/status'])
  const start = section.find(node => node.textContent === '启动 Computer worker')
  assert.equal(start.disabled, false)
  start.dispatchEvent(new Event('click')); await flush()
  assert.equal(calls.filter(call => call.path === '/computer/start').length, 1)
  assert.equal(start.hidden, true)
  await view.dispose(); assert.equal(running, true, 'closing the panel does not stop the worker')
})

for (const [name, createView] of [['Harness', setupLocalAttachments], ['Personal Agent', setupPersonalAttachments]]) test(`${name} local stop sends only the displayed boot and refreshes without starting a worker`, async t => {
  dom(t)
  let running = true
  const { source, calls } = api({
    '/computer/status': () => ({ state: running ? 'running' : 'stopped', bootId: running ? 'displayed' : undefined, supported: true, attachments: [] }),
    '/computer/stop': () => { running = false; return {} },
  })
  const section = new Element(), view = createView(source, messageFor, section, '本机')
  t.after(() => view.dispose())
  await flush()
  const stop = section.find(node => node.textContent === '空闲时停止')
  assert.equal(stop.hidden, false)
  stop.dispatchEvent(new Event('click'))
  await flush()
  assert.deepEqual(calls.filter(call => call.body), [{ path: '/computer/stop', body: { expectedBootId: 'displayed' } }])
  assert.equal(stop.hidden, true)
  assert.equal(section.find(node => node.textContent === '启动 Computer worker').hidden, false)
})

test('a worker requiring restart explains the blocked admission and keeps revocation available', async t => {
  dom(t)
  const attachment = { attachmentId: 'old-worker', harnessUrl: 'https://remote.example', instanceId: 'remote', state: 'approved',
    connection: 'offline', lastError: null, ceiling: { kind: 'computer', projects: 'all', tools: 'all' } }
  const { source, calls } = api({
    '/computer/status': () => ({ state: 'restart-required', supported: true, workerId: 'worker', attachments: [attachment] }),
    '/computer/attachments/old-worker/revoke': () => ({ ...attachment, state: 'revoked' }),
  })
  const section = new Element(), view = setupLocalAttachments(source, messageFor, section, '本机')
  t.after(() => view.dispose())
  await view.refresh()
  assert.ok(section.find(node => node.textContent.includes('已暂停新工具调用')))
  assert.equal(section.find(node => node.textContent === '启动 Computer worker').hidden, true)
  assert.equal(section.find(node => node.textContent === '附着').disabled, true)
  assert.ok(section.find(node => node.textContent === '撤销附着'))
  await view.revoke('old-worker')
  assert.equal(calls.some(call => call.path === '/computer/attachments/old-worker/revoke'), true)
  assert.equal(calls.some(call => call.path === '/computer/start' || call.path === '/computer/stop'), false)
})

test('the client gateway proxies only the owner-side unit routes', () => {
  for (const [method, path] of [['GET', '/computer-environments'], ['GET', '/units/attachments'], ['GET', '/units/local-computer/attachments'], ['POST', '/units/attach-codes'], ['POST', '/units/local-computer/attachments'],
    ['POST', '/units/attachments/abc/revoke'], ['POST', '/units/local-computer/attachments/abc/revoke']]) assert.equal(allowedProxyPath(method, path), true, `${method} ${path}`)
  for (const [method, path] of [['POST', '/units/unit/attach'], ['GET', '/units/unit/poll'], ['POST', '/units/unit/replies'], ['POST', '/units/unit/bytes'], ['POST', '/units/attachments'], ['GET', '/units/attach-codes'],
    ['POST', '/units/attachments/../revoke']]) assert.equal(allowedProxyPath(method, path), false, `${method} ${path}`)
})
