import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createToolsSettingsClient, setupToolsSettings } from '../packages/app-harness/dist/web/tools-client.js'
import { setupToolsSettings as setupPersonalTools } from '../packages/app-personal-agent/dist/web/tools-client.js'
import { mapResourceIds } from '../packages/app-harness/dist/web/harness-client.js'
import { allowedProxyPath } from '../packages/app-harness/dist/client/gateway.js'

const settle = () => new Promise(resolve => setImmediate(resolve))
const catalog = [{ toolId: 'view_image', name: 'view_image', dependencies: [], definition: { name: 'view_image' } },
  { toolId: 'read_file', name: 'read_file', dependencies: [], definition: { name: 'read_file' } }]
function fixture() {
  const requests = []
  const client = createToolsSettingsClient((path, body, signal) => path === '/tools' ? Promise.resolve(catalog) :
    new Promise((resolve, reject) => requests.push({ path, body, signal, resolve, reject })), error => error.message)
  return { client, requests }
}

for (const [app, setup] of [['Harness', setupToolsSettings], ['Personal Agent', setupPersonalTools]]) {
  test(`${app} keeps unavailable defaults until explicitly unchecked and saves only the new selection`, async t => {
    const original = globalThis.document
    const element = () => Object.assign(new EventTarget(), {
      value: '', dataset: {}, children: [], contains() { return false }, setAttribute() {},
      append(...items) { this.children.push(...items) }, replaceChildren(...items) { this.children = items },
    })
    globalThis.document = { createElement: element }
    t.after(() => { if (original === undefined) delete globalThis.document; else globalThis.document = original })
    const fields = new Map()
    const panel = { querySelector(key) { if (!fields.has(key)) fields.set(key, element()); return fields.get(key) } }
    const writes = [], initial = { agentId: 'agent', revision: 3, toolIds: ['claude-code.Read', 'view_image'] }
    let provideCatalog
    const waiting = new Promise(resolve => { provideCatalog = resolve })
    const source = async (path, body) => {
      if (body) writes.push({ path, body })
      if (path === '/tools') return waiting
      if (path === '/agents/agent/environment-access') return {
        authorization: { grants: [] }, preference: { environmentIds: [] }, pendingChanges: [], targets: [],
      }
      assert.equal(path, '/agents/agent/tools')
      return body ? { ...initial, revision: 4, toolIds: body.toolIds } : initial
    }
    const args = setup === setupToolsSettings ? [{ options: [] }, app] : [app, () => undefined]
    const page = setup(source, error => error.message, panel, ...args)
    t.after(() => page.dispose())
    page.selectAgent('agent')
    await settle()
    const list = fields.get('.tools-list'), save = fields.get('[data-tools-save]')
    const checkbox = id => list.children.map(row => row.children[0]).find(input => input.dataset.toolId === id)
    const change = (id, checked) => {
      const input = checkbox(id)
      assert.equal(input.disabled, false)
      input.checked = checked
      list.dispatchEvent(Object.defineProperty(new Event('change'), 'target', { value: input }))
    }
    assert.equal(list.children.length, 0, 'pending catalog does not label all tools unavailable')
    provideCatalog(catalog); await settle()
    assert.equal(checkbox('claude-code.Read').checked, true)
    assert.equal(checkbox('read_file').checked, false)
    change('read_file', true)
    assert.equal(save.disabled, true)
    change('claude-code.Read', false)
    assert.equal(checkbox('claude-code.Read'), undefined)
    assert.equal(save.disabled, false)
    assert.deepEqual(writes, [])
    save.dispatchEvent(new Event('click')); await settle()
    assert.deepEqual(writes, [{ path: '/agents/agent/tools', body: { toolIds: ['view_image', 'read_file'], expectedRevision: 3 } }])
    assert.equal(page.canLeave(), true)
  })
}

test('tools settings isolate drafts by Agent and capture the target before a save completes', async () => {
  const { client, requests } = fixture()
  client.selectAgent('first'); client.selectAgent('second'); await settle()
  requests[1].resolve({ agentId: 'second', toolIds: [], revision: 0 }); requests[0].resolve({ agentId: 'first', toolIds: [], revision: 0 }); await settle()
  client.toggle('read_file', true)
  const saving = client.save(); client.selectAgent('first'); await settle()
  assert.deepEqual(requests[2].body, { toolIds: ['read_file'], expectedRevision: 0 })
  assert.equal(requests[2].path, '/agents/second/tools')
  requests[2].resolve({ agentId: 'second', toolIds: ['read_file'], revision: 1 }); await saving
  assert.deepEqual(client.snapshot().toolIds, [])
  client.selectAgent('second'); assert.deepEqual(client.snapshot().toolIds, ['read_file'])
  assert.equal(client.snapshot().dirty, false)
  await client.dispose()
})

test('tools CAS conflicts preserve mixed selections until an explicit reload and disposal joins accepted saves', async () => {
  const { client, requests } = fixture()
  client.selectAgent('agent'); await settle(); requests[0].resolve({ agentId: 'agent', toolIds: [], revision: 0 }); await settle()
  client.toggle('view_image', true); client.toggle('read_file', true)
  const saving = client.save(); await settle()
  requests[1].reject(Object.assign(new Error('conflict'), { code: 'agent-tools-conflict' })); await saving
  assert.deepEqual(client.snapshot().toolIds, ['view_image', 'read_file'])
  assert.equal(client.snapshot().conflict, true); assert.equal(client.canLeave(), false)
  await client.save(); assert.equal(requests.length, 2)
  const reload = client.reload(); await settle(); requests[2].resolve({ agentId: 'agent', toolIds: ['view_image'], revision: 2 }); await reload
  client.toggle('view_image', false)
  const clearing = client.save(); await settle()
  let disposed = false; const closing = client.dispose().then(() => { disposed = true }); await settle()
  assert.equal(disposed, false); assert.equal(requests[3].signal.aborted, false)
  requests[3].resolve({ agentId: 'agent', toolIds: [], revision: 3 }); await clearing; await closing
})

test('tool identities remain unscoped and remote proxy admits only the exact catalog and Agent settings routes', () => {
  const data = { agentId: 'assistant', toolIds: ['view_image'], toolSelection: { schemaVersion: 1, tools: [{ toolId: 'read_file', version: '2.0.0', definition: { name: 'read_file', parameters: {} } }] } }
  const scoped = mapResourceIds(data, value => `instance:${value}`)
  assert.equal(scoped.agentId, 'instance:assistant')
  assert.deepEqual(scoped.toolIds, data.toolIds); assert.deepEqual(scoped.toolSelection, data.toolSelection)
  assert.equal(allowedProxyPath('GET', '/tools'), true)
  assert.equal(allowedProxyPath('POST', '/tools'), false)
  for (const method of ['GET', 'POST']) assert.equal(allowedProxyPath(method, '/agents/assistant/tools'), true)
  for (const path of ['/tools/extra', '/agents/assistant/tools/extra', '/agents/a%2fb/tools']) assert.equal(allowedProxyPath('GET', path), false)
})
