import { startClientGateway } from './helpers/client-gateway.mjs'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@nya/core'
import { computerToolTarget } from '@anybox/computer-protocol'
import { createTestHarnessServerCore } from './helpers/harness-server-core.mjs'
import { modelsError } from '@anybox/models'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { createImageAssetsComponent } from '../packages/app-harness/dist/core/image/component.js'
import { hostHttpServiceKey } from '../packages/host/dist/component.js'
import { createFixtureApplicationApiComponent } from './helpers/application-api.mjs'
import { startHarnessServerHttp } from './helpers/harness-server-http.mjs'
import { createDirectoryPickerComponent } from '../packages/directory-picker/dist/index.js'
import { controlledModels, deferred } from './helpers/controlled-models.mjs'
import { promptServiceKey } from '../packages/app-harness/dist/core/prompt/component.js'
import { installManagedModels } from './helpers/managed-models.mjs'
import { installHarnessServerModels } from '../packages/app-harness/dist/server-models.js'
import { parseHarnessServerConfig } from '../packages/app-harness/dist/server-config.js'
import { seedHarnessModel, seedTestModel } from './helpers/configured-models.mjs'
import { runChangedEvent } from '../packages/app-harness/dist/core/run/notifications.js'
import { decodeProtocolView } from '../packages/app-harness/dist/core/view/decode.js'
import { createSessionController } from '../packages/app-harness/dist/web/session-client.js'
import sharp from 'sharp'

async function fixture(directory, pickerOptions = {}, startupModel) {
  const root = new Context()
  const llm = controlledModels()
  const secrets = new Map()
  let assets
  try {
    let apiFiber, keyFiber, reinstall
    if (startupModel) {
      await installHarnessServerModels(root, parseHarnessServerConfig({ ANYBOX_HARNESS_DATABASE: join(directory, 'harness.sqlite'), ANYBOX_MODELS_DATABASE: join(directory, 'models.sqlite') }), {
        catalogAutoRefresh: false,
        openEntry(_namespace, id) { return { async getPassword() { return secrets.get(id) }, async setPassword(value) { secrets.set(id, value) }, async deleteCredential() { return secrets.delete(id) } } },
      })
      await seedHarnessModel(root.get('models.settings'), startupModel)
    } else {
      const installed = await installManagedModels(root, directory, { controlled: llm, secrets })
      apiFiber = installed.apiFiber; keyFiber = installed.vaultFiber; reinstall = installed.installRuntime
    }
    await root.installComponent(createLocalSqliteComponent(join(directory, 'harness.sqlite')))
    await root.installComponent(createImageAssetsComponent({ directory: join(directory, 'images') }))
    const harness = await createTestHarnessServerCore(root, {
      agents: [{ id: 'assistant', modelId: 'default', instructions: 'Private instructions.' }],
    })
    const project = await harness.openProject(directory)
    const pickerFiber = root.installComponent(createDirectoryPickerComponent({
      platform: 'darwin', runDialog: async () => undefined, ...pickerOptions,
    }))
    await pickerFiber
    const webFiber = root.installComponent(createFixtureApplicationApiComponent(root, harness.listAgents()))
    await webFiber
    const web = root.get(hostHttpServiceKey)
    assert.ok(web)
    assets = await startClientGateway({ list: async () => [] })
    return { root, keyFiber, apiFiber, pickerFiber, webFiber, harness, project, llm, web, assets, secrets, reinstall, close: async () => { await assets.close(); await harness.close() } }
  } catch (error) { await assets?.close(); await root.fiber.dispose(); throw error }
}

async function request(web, method, path, body, origin = web.url) {
  const response = await fetch(`${web.url}/api/v1${path}`, {
    method,
    headers: method === 'POST' ? { Origin: origin, 'Content-Type': 'application/json' } : undefined,
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  })
  return { response, data: await response.json() }
}

test('HTTP exposes the unified tool catalog and Agent CAS settings while fixing new Session selections', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-http-tools-')), f = await fixture(directory)
  try {
    const catalog = await request(f.web, 'GET', '/tools')
    assert.equal(catalog.response.status, 200)
    assert.deepEqual(catalog.data.map(tool => [tool.toolId, tool.definition.name]).sort(), [
      ['codex.exec_command', 'exec_command'], ['codex.write_stdin', 'write_stdin'],
      ['codex.apply_patch', 'apply_patch'], ['codex.view_image', 'view_image'],
      ['claude-code.Read', 'read_file'], ['claude-code.Write', 'write_file'], ['claude-code.Edit', 'edit_file'],
      ['claude-code.Glob', 'glob'], ['claude-code.Grep', 'grep'], ['anybox.bash', 'bash'],
    ].sort())
    const original = await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })
    const initialRevision = (await request(f.web, 'GET', '/agents/assistant/tools')).data.revision
    const toolIds = ['codex.view_image', 'claude-code.Read', 'claude-code.Edit']
    const saved = await request(f.web, 'POST', '/agents/assistant/tools', { toolIds, expectedRevision: initialRevision })
    assert.equal(saved.response.status, 200); assert.equal(saved.data.revision, initialRevision + 1)
    assert.equal((await request(f.web, 'GET', '/agents/assistant/tools')).data.agentId, 'assistant')
    const created = await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })
    assert.deepEqual(new Set(created.data.toolSelection.tools.map(tool => tool.toolId)), new Set(toolIds))
    assert.deepEqual(created.data.toolSelection.tools.map(tool => tool.definition.name).sort(), ['edit_file', 'read_file', 'view_image'])
    assert.deepEqual((await request(f.web, 'GET', `/sessions/${original.data.id}`)).data.toolSelection, original.data.toolSelection)
    assert.equal((await request(f.web, 'POST', '/agents/assistant/tools', { toolIds: [], expectedRevision: initialRevision })).response.status, 409)
    for (const body of [{ toolIds: ['unknown'], expectedRevision: saved.data.revision }, { toolIds: ['codex.exec_command'], expectedRevision: saved.data.revision },
      ...['codex.update_plan', 'claude-code.TodoWrite', 'deepseek-harness.todo_write', 'deepseek-harness.read', 'claude-code.Bash', 'anybox.apply_patch']
        .map(toolId => ({ toolIds: [toolId], expectedRevision: saved.data.revision })),
      { toolIds: [], expectedRevision: saved.data.revision, extra: true }]) assert.equal((await request(f.web, 'POST', '/agents/assistant/tools', body)).response.status, 400)
    const cleared = await request(f.web, 'POST', '/agents/assistant/tools', { toolIds: [], expectedRevision: saved.data.revision })
    assert.equal(cleared.response.status, 200)
    assert.deepEqual((await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })).data.toolSelection.tools, [])
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

async function serviceReady(root, name) {
  let ready
  const started = new Promise(resolve => { ready = resolve })
  const probe = root.inject([name], () => ready())
  await started
  await probe.dispose()
}

async function changes(web, sessionIds) {
  const response = await fetch(`${web.url}/api/v1/changes?${new URLSearchParams(sessionIds.map(id => ['sessionId', id]))}`)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  const reader = response.body.getReader(), decoder = new TextDecoder()
  let buffer = ''
  const readFrame = async () => {
    for (;;) {
      const boundary = buffer.indexOf('\n\n')
      if (boundary >= 0) {
        const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2)
        const event = /^event: (.+)$/m.exec(frame)?.[1]
        if (event) return { event, data: JSON.parse(/^data: (.+)$/m.exec(frame)[1]) }
        continue
      }
      const chunk = await reader.read()
      if (chunk.done) return undefined
      buffer += decoder.decode(chunk.value, { stream: true })
    }
  }
  return {
    async next() {
      let timer
      try { return await Promise.race([readFrame(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('SSE frame timeout')), 2000) })]) }
      finally { clearTimeout(timer) }
    },
    close: () => reader.cancel().catch(() => {}),
  }
}

async function fixtureCredential(f, value) {
  const settings = f.root.get('models.settings'), connection = settings.configuredProviders().find(item => item.id === 'default')
  const updated = await settings.updateProviderSettings(connection.id, { auth: 'api-key' }, connection.revision)
  await settings.setApiKey(updated.id, value, updated.revision)
  assert.ok([...f.secrets.values()].includes(value))
}

function assertSafeInputView(view, input, secret) {
  assert.equal(view.envelopeVersion, 1)
  assert.equal(view.viewSchemaVersion, 2)
  assert.deepEqual(view, decodeProtocolView(view), 'the entire frame must match the decoded display whitelist')
  assert.deepEqual(view.exchanges[0].inputs, [
    { id: 'prompt-0', role: 'system', text: 'Private instructions.' }, { id: 'input-1', role: 'user', text: input },
  ])
  for (const entry of view.exchanges[0].inputs) assert.deepEqual(Object.keys(entry).sort(), ['id', 'role', 'text'])
  const encoded = JSON.stringify(view)
  assert.doesNotMatch(encoded, /credentialRef|credential|apiKey|Authorization|encrypted_content|signature|continuation|nativeInput/)
  if (secret) assert.equal(encoded.includes(secret), false)
}

test('SSE follows committed Run changes and publishes the result node only after resource exit', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-changes-')), f = await fixture(directory)
  let stream
  try {
    const secret = 'fixture-sse-private-key'
    await fixtureCredential(f, secret)
    const session = await f.harness.createSession(f.project.id, 'assistant')
    const other = await f.harness.createSession(f.project.id, 'assistant')
    stream = await changes(f.web, [session.id])
    assert.equal((await stream.next()).event, 'ready')
    const outside = await f.harness.startRun({ sessionId: other.id, parentNodeId: null, input: 'outside', idempotencyKey: 'outside' })
    const run = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'inside', idempotencyKey: 'inside' })
    assert.equal(f.llm.calls[1].input.credential, secret)
    const dto = (await request(f.web, 'GET', `/runs/${run.id}`)).data
    assert.deepEqual(Object.keys(dto).sort(), ['createdAt', 'estimatedInputTokens', 'files', 'history', 'id', 'images', 'input', 'modelId', 'modelSnapshot',
      'protocolBinding', 'requestedModelId', 'revision', 'sessionId', 'status', 'updatedAt'])
    assert.ok(dto.estimatedInputTokens > 0)
    assert.doesNotMatch(JSON.stringify(dto), /Private instructions|fixture-sse-private-key|promptSnapshots|nativeInput|initialization|credentialRef|apiKey|Authorization/)
    let resourceExited = false
    const assertFrame = frame => {
      assert.equal(frame.data.runId, run.id)
      assert.equal(frame.data.sessionId, session.id)
      if (frame.event === 'protocol-view') {
        assert.deepEqual(Object.keys(frame.data).sort(), ['runId', 'sessionId', 'snapshot'])
        assert.equal(frame.data.snapshot.status, 'provisional')
        assertSafeInputView(frame.data.snapshot, 'inside', secret)
        if (!resourceExited) assert.deepEqual(frame.data.snapshot.exchanges[0].blocks, [])
      } else {
        assert.equal(frame.event, 'run-changed')
        assert.deepEqual(Object.keys(frame.data).sort(), ['revision', 'runId', 'sessionId'])
      }
    }
    const hints = []
    while (!hints.some(frame => frame.data.revision >= 1)) hints.push(await stream.next())
    hints.forEach(assertFrame)
    f.llm.calls[1].result.resolve('answer')
    let notified = false
    const terminal = (async () => {
      for (;;) {
        const frame = await stream.next()
        assertFrame(frame)
        if (frame.event !== 'run-changed') continue
        const current = await f.harness.getRun(run.id)
        if (current.status === 'completed' && frame.data.revision === current.revision) { notified = true; return frame }
      }
    })()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(notified, false)
    assert.equal((await f.harness.getRun(run.id)).status, 'running')
    resourceExited = true
    f.llm.calls[1].done.resolve()
    const frame = await terminal
    const completed = await f.harness.waitRun(run.id)
    assert.equal(frame.data.revision, completed.revision)
    assert.equal((await f.harness.getNode(session.id, completed.resultNodeId)).output, 'answer')
    await stream.close(); stream = undefined
    assert.equal((await f.harness.getRun(outside.id)).status, 'running')
  } finally {
    await stream?.close()
    for (const call of f.llm.calls) { call.result.resolve('done'); call.done.resolve() }
    await f.close(); rmSync(directory, { recursive: true, force: true })
  }
})

test('SSE validates sessions, limits subscriptions, rejects foreign origins and rechecks shutdown after validation', async () => {
  const gate = deferred(), entered = deferred()
  let hold = false
  const web = await startHarnessServerHttp({ getSession: async id => {
    if (hold) { entered.resolve(); await gate.promise }
    return id === 'a' ? { id } : undefined
  } })
  try {
    for (const [query, headers, status] of [
      ['', {}, 400], ['sessionId=a&sessionId=a', {}, 400],
      ['sessionId=a&sessionId=b&sessionId=c&sessionId=d&sessionId=e', {}, 400],
      ['sessionId=missing', {}, 404], ['sessionId=a&unknown=x', {}, 400],
      ['sessionId=a', { Origin: 'https://elsewhere.test' }, 403],
      ['sessionId=a', { 'Sec-Fetch-Site': 'same-site' }, 403],
    ]) {
      const response = await fetch(`${web.url}/api/v1/changes?${query}`, { headers })
      assert.equal(response.status, status); await response.text()
    }
    hold = true
    const request = fetch(`${web.url}/api/v1/changes?sessionId=a`)
    await entered.promise
    const closing = web.close()
    gate.resolve()
    const response = await request
    assert.equal(response.status, 503)
    assert.doesNotMatch(await response.text(), /event: ready/)
    await closing
  } finally { gate.resolve(); await web.close() }
})

test('optional dependency restart retains one stable HTTP listener and SSE observer', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-reconnect-')), f = await fixture(directory)
  let stream
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant')
    stream = await changes(f.web, [session.id]); await stream.next()
    await f.apiFiber.dispose()
    assert.equal(f.root.get(hostHttpServiceKey).url, f.web.url)
    await f.reinstall()
    assert.equal(f.root.get(hostHttpServiceKey).url, f.web.url)
    assert.ok(f.root.get('harness.http'), 'the application adapter owns notification subscriptions')
    await f.root.parallel(runChangedEvent, { sessionId: session.id, runId: 'probe', revision: 9 })
    assert.equal((await stream.next()).data.runId, 'probe')
    const stopped = stream.next().then(() => true, () => true)
    await f.close()
    assert.equal(await stopped, true)
  } finally { await stream?.close(); await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('harness server HTTP Models settings manage provider keys, revisions and histories without exposing secrets', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-key-')), f = await fixture(directory)
  try {
    const definition = await request(f.web, 'POST', '/models/providers', { id: 'managed', name: 'Managed provider', connectionHints: { protocolIds: ['chat-completions'] } })
    assert.equal(definition.response.status, 200)
    const input = { providerId: definition.data.id, name: 'Work connection', enabled: true, protocolId: 'chat-completions', baseUrl: 'https://example.invalid/v1', auth: 'api-key', timeoutMs: 1000 }
    const added = await request(f.web, 'POST', '/models/provider-settings', { ...input, apiKey: 'first-private-value' })
    assert.equal(added.response.status, 200)
    assert.equal(added.data.credentialConfigured, true)
    assert.equal(added.data.id, definition.data.id)
    assert.equal((await request(f.web, 'POST', '/models/provider-settings', { ...input, apiKey: 'rejected-private-value' })).response.status, 409)
    assert.equal([...f.secrets.values()].includes('rejected-private-value'), false)
    assert.ok([...f.secrets.values()].includes('first-private-value'))
    const saved = await request(f.web, 'POST', '/models/provider-settings/managed/key', { apiKey: 'second-private-value', expectedRevision: added.data.revision })
    assert.equal(saved.response.status, 200)
    assert.ok([...f.secrets.values()].includes('second-private-value'))
    assert.equal([...f.secrets.values()].includes('first-private-value'), false)
    const stale = await request(f.web, 'POST', '/models/provider-settings/managed/key', { apiKey: 'stale-private-value', expectedRevision: added.data.revision })
    assert.equal(stale.response.status, 409)
    assert.equal([...f.secrets.values()].includes('stale-private-value'), false)
    assert.equal((await request(f.web, 'POST', '/models/provider-settings/managed/key', { apiKey: '', expectedRevision: saved.data.revision })).response.status, 400)
    const deleted = await request(f.web, 'POST', '/models/provider-settings/managed/key/delete', { expectedRevision: saved.data.revision })
    assert.equal(deleted.response.status, 200)
    assert.equal(deleted.data.credentialConfigured, false)
    const history = await request(f.web, 'GET', '/models/provider-settings/managed/history')
    assert.equal(history.data.length, 3)
    for (const data of [added.data, saved.data, deleted.data, history.data, (await request(f.web, 'GET', '/models/provider-settings')).data]) assert.doesNotMatch(JSON.stringify(data), /private-value|credentialRef/)
    assert.equal((await request(f.web, 'GET', '/models/connections')).response.status, 404)
    assert.equal((await request(f.web, 'GET', '/credentials')).response.status, 404)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('harness server HTTP deletes only the selected provider settings with CAS and origin checks while preserving sessions and active Run settlement', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-delete-')), f = await fixture(directory)
  try {
    const settings = f.root.get('models.settings')
    const provider = await settings.createProvider({ id: 'removed', name: 'Removed provider', connectionHints: { protocolIds: ['chat-completions'] } })
    const { capabilities } = settings.modelSettings('default')[0]
    await settings.createModel({ providerId: provider.id, name: 'Removed model', remoteModelId: 'remote-test', capabilities,
      controls: { temperature: 'unknown' }, modalities: { input: ['text'], output: ['text'] }, limits: {}, connectionHints: { protocolIds: ['chat-completions'] } })
    const connection = (await request(f.web, 'POST', '/models/provider-settings', { providerId: provider.id,
      name: 'Remove account', enabled: true, protocolId: 'chat-completions', baseUrl: 'https://example.invalid/v1', auth: 'api-key', timeoutMs: 30000, apiKey: 'removed-private-key' })).data
    const configured = settings.modelSettings(connection.id)[0]
    const alternate = await seedTestModel(settings, connection, { id: 'removed-alternate', name: 'Alternate',
      capabilities: configured.capabilities, parameters: { temperature: 0.2 } })
    const session = await f.harness.createSession(f.project.id, 'assistant', configured.runtimeModelId)
    const started = await f.harness.startRun({ sessionId: session.id, modelId: configured.runtimeModelId,
      parentNodeId: null, input: 'Keep running', idempotencyKey: 'before-delete' })
    const before = await f.harness.getRun(started.id)
    const path = `/models/provider-settings/${connection.id}/delete`
    assert.equal((await request(f.web, 'POST', path, { expectedRevision: connection.revision }, 'https://elsewhere.test')).response.status, 403)
    assert.equal((await request(f.web, 'POST', path, {})).response.status, 400)
    assert.equal((await request(f.web, 'POST', path, { expectedRevision: connection.revision + 1 })).response.status, 409)
    assert.ok([...f.secrets.values()].includes('removed-private-key'))
    const deleted = await request(f.web, 'POST', path, { expectedRevision: connection.revision })
    assert.equal(deleted.response.status, 200); assert.deepEqual(deleted.data, { ok: true })
    assert.equal([...f.secrets.values()].includes('removed-private-key'), false)
    assert.deepEqual((await request(f.web, 'GET', '/models/provider-settings')).data.map(value => value.id), ['default'])
    assert.deepEqual((await request(f.web, 'GET', `/models/settings?providerId=${connection.id}`)).data, [])
    assert.equal((await request(f.web, 'GET', '/models')).data.some(value => value.id === configured.runtimeModelId || value.id === alternate.runtimeModelId), false)
    assert.equal((await request(f.web, 'GET', `/sessions/${session.id}`)).data.modelId, configured.runtimeModelId)
    assert.equal((await request(f.web, 'GET', `/models/provider-settings/${connection.id}/history`)).data.length, 1)
    assert.equal((await request(f.web, 'GET', `/models/settings/${alternate.id}/history`)).data.length, 1)
    assert.equal((await request(f.web, 'POST', path, { expectedRevision: connection.revision })).response.status, 404)
    assert.equal(f.llm.calls[0].input.signal.aborted, false)
    f.llm.calls[0].result.resolve('Answer after deletion'); f.llm.calls[0].done.resolve()
    const completed = await f.harness.waitRun(started.id)
    assert.equal(completed.status, 'completed'); assert.deepEqual(completed.modelSnapshot, before.modelSnapshot)
    assert.equal((await f.harness.getNode(session.id, completed.resultNodeId)).output, 'Answer after deletion')
    assert.equal((await request(f.web, 'POST', `/sessions/${session.id}/runs`, { parentNodeId: completed.resultNodeId, input: 'Next', idempotencyKey: 'after-delete' })).response.status, 409)
  } finally {
    for (const call of f.llm.calls) { call.result.resolve('done'); call.done.resolve() }
    await f.close(); rmSync(directory, { recursive: true, force: true })
  }
})

test('harness server HTTP configures a Responses key and exposes the existing Bash Run events', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-responses-'))
  const received = []
  const server = createServer(async (incoming, response) => {
    let body = ''
    for await (const chunk of incoming) body += chunk
    received.push({ path: incoming.url, authorization: incoming.headers.authorization, body: JSON.parse(body) })
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const finalResponse = {
      object: 'response', status: 'completed',
      output: received.length === 1 ? [
        { id: 'reasoning-web', type: 'reasoning', summary: [], encrypted_content: 'private-encrypted-context' },
        { id: 'message-web', type: 'message', role: 'assistant', status: 'completed', phase: 'commentary',
          content: [{ type: 'output_text', text: 'Running Bash.' }] },
        { id: 'function-web', type: 'function_call', status: 'completed', call_id: 'call-web',
          name: 'bash', arguments: JSON.stringify({ command: 'printf web-response' }) },
      ] : [
        { id: 'final-web', type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer',
          content: [{ type: 'output_text', text: 'Bash printed web-response.' }] },
      ],
    }
    response.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: finalResponse })}\n\n`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let f
  try {
    f = await fixture(directory, {}, { protocolId: 'responses', remoteModelId: 'compatible-responses-model',
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, parameters: { max_output_tokens: 2048, temperature: 0.2 }, apiKey: false })
    const providers = await request(f.web, 'GET', '/models/provider-settings')
    assert.equal(providers.data.length, 1)
    const provider = providers.data[0]
    assert.equal(provider.credentialConfigured, false)
    assert.equal((await request(f.web, 'POST', `/models/provider-settings/${provider.id}/key`, { apiKey: 'web-secret-key', expectedRevision: provider.revision })).response.status, 200)
    const session = (await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })).data
    const run = (await request(f.web, 'POST', `/sessions/${session.id}/runs`, {
      parentNodeId: null, input: 'Run Bash', idempotencyKey: 'responses-web',
    })).data
    await f.harness.waitRun(run.id)
    const terminal = (await request(f.web, 'GET', `/runs/${run.id}`)).data
    assert.equal(terminal.status, 'completed', JSON.stringify(terminal))
    assert.equal(terminal.output, 'Bash printed web-response.')
    const events = (await request(f.web, 'GET', `/runs/${run.id}/events?afterSeq=0`)).data
    assert.deepEqual(events.map(event => event.kind), [
      'operation-started', 'operation-observed', 'tool-started', 'tool-observed', 'operation-started', 'operation-observed',
      'operation-started', 'operation-observed', 'terminal',
    ])
    assert.equal(events.find(event => event.kind === 'tool-observed').stdout, 'web-response')
    assert.equal(events.find(event => event.kind === 'tool-started').requestId, 'call-web')
    assert.doesNotMatch(JSON.stringify({ terminal, events }), /private-encrypted-context|web-secret-key|Private instructions/)
    assert.equal(received.length, 2)
    for (const incoming of received) {
      assert.equal(incoming.path, '/v1/responses')
      assert.equal(incoming.authorization, 'Bearer web-secret-key')
      assert.equal(incoming.body.model, 'compatible-responses-model')
      assert.equal(incoming.body.max_output_tokens, 2048)
      assert.equal(incoming.body.temperature, 0.2)
    }
    const observation = received[1].body.input.find(item => item.type === 'function_call_output')
    assert.equal(observation.call_id, 'call-web')
    assert.equal(JSON.parse(observation.output).stdout, 'web-response')
  } finally {
    await f?.close()
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    rmSync(directory, { recursive: true, force: true })
  }
})

test('harness server HTTP Prompt bindings apply to new Sessions while existing Sessions retain their first accepted instructions', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-prompts-'))
  let f = await fixture(directory)
  try {
    const defaults = await request(f.web, 'GET', '/agents/assistant/prompts')
    assert.equal(defaults.data[0].content, 'Private instructions.')
    assert.deepEqual((await request(f.web, 'GET', '/prompts')).data, [])
    const created = await request(f.web, 'POST', '/prompts', {
      name: 'Assistant instructions', description: 'Shared across projects',
      kind: 'agent-instruction', role: 'system', content: 'First instruction.',
    })
    assert.equal(created.response.status, 200)
    const id = created.data.id
    assert.equal(created.data.draft.revision, 1)
    assert.equal(created.data.ownerId, undefined)
    const published = await request(f.web, 'POST', `/prompts/${id}/publish`, { expectedRevision: 1 })
    assert.equal(published.response.status, 200)
    const v1 = published.data.id
    assert.equal((await request(f.web, 'POST', '/agents/assistant/prompts', { versionId: v1 })).response.status, 200)
    const session = await f.harness.createSession(f.project.id, 'assistant')
    const first = await request(f.web, 'POST', `/sessions/${session.id}/runs`, { parentNodeId: null, input: 'First', idempotencyKey: 'one' })
    assert.equal(f.llm.calls[0].input.messages[0].content, 'First instruction.')
    const edited = await request(f.web, 'POST', `/prompts/${id}`, { expectedRevision: 1, content: 'Second instruction.' })
    assert.equal(edited.data.draft.revision, 2)
    assert.equal((await request(f.web, 'GET', '/agents/assistant/prompts')).data[0].content, 'First instruction.')
    const v2 = (await request(f.web, 'POST', `/prompts/${id}/publish`, { expectedRevision: 2 })).data.id
    // Publication alone does not change the selected Agent version.
    assert.equal((await request(f.web, 'GET', '/agents/assistant/prompts')).data[0].versionId, v1)
    await request(f.web, 'POST', '/agents/assistant/prompts', { versionId: v2 })
    assert.equal(f.llm.calls[0].input.messages[0].content, 'First instruction.')
    f.llm.calls[0].result.resolve('First answer')
    f.llm.calls[0].done.resolve()
    await f.harness.waitRun(first.data.id)
    const second = await request(f.web, 'POST', `/sessions/${session.id}/runs`, { parentNodeId: null, input: 'Second', idempotencyKey: 'two' })
    assert.equal(second.response.status, 200)
    assert.equal(f.llm.calls[1].input.messages[0].content, 'First instruction.', 'a sibling root Run retains the Session initialization')
    f.llm.calls[1].result.resolve('Second answer')
    f.llm.calls[1].done.resolve()
    await f.harness.waitRun(second.data.id)
    const newSession = await f.harness.createSession(f.project.id, 'assistant')
    const third = await request(f.web, 'POST', `/sessions/${newSession.id}/runs`, { parentNodeId: null, input: 'New session', idempotencyKey: 'three' })
    assert.equal(third.response.status, 200)
    assert.equal(f.llm.calls[2].input.messages[0].content, 'Second instruction.', 'a new Session captures the currently bound instruction')
    f.llm.calls[2].result.resolve('New session answer')
    f.llm.calls[2].done.resolve()
    await f.harness.waitRun(third.data.id)
    assert.deepEqual((await request(f.web, 'GET', `/prompts/${id}/versions`)).data.map(item => item.content),
      ['First instruction.', 'Second instruction.'])
    await f.close()
    f = await fixture(directory)
    assert.equal((await request(f.web, 'GET', '/prompts')).data[0].id, id)
    assert.equal((await request(f.web, 'GET', `/prompts/${id}`)).data.draft.revision, 2)
    assert.equal((await request(f.web, 'GET', '/agents/assistant/prompts')).data[0].versionId, v2)
    // Selecting an older immutable version rolls back the binding, not the draft.
    await request(f.web, 'POST', '/agents/assistant/prompts', { versionId: v1 })
    assert.equal((await request(f.web, 'GET', '/agents/assistant/prompts')).data[0].content, 'First instruction.')
    assert.equal((await request(f.web, 'GET', `/prompts/${id}`)).data.draft.content, 'Second instruction.')
  } finally {
    for (const call of f.llm.calls) { call.result.resolve('Done'); call.done.resolve() }
    await f.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('harness server HTTP Prompt writes enforce host identity, origin, revisions and domain validation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-prompt-validation-'))
  const f = await fixture(directory)
  const input = { name: 'Context', kind: 'context', role: 'user', content: '文'.repeat(30_000) }
  try {
    assert.equal((await request(f.web, 'POST', '/prompts', input, 'https://example.com')).response.status, 403)
    assert.equal((await request(f.web, 'POST', '/prompts', { ...input, actorId: 'someone' })).response.status, 400)
    assert.equal((await request(f.web, 'POST', '/prompts', { ...input, role: 'system' })).response.status, 400)
    assert.equal((await request(f.web, 'POST', '/prompts', { ...input, kind: 'task-template' })).response.status, 400)
    assert.deepEqual((await request(f.web, 'GET', '/prompts')).data, [])
    // Prompt's character limit is independent of the smaller general HTTP body limit.
    const created = await request(f.web, 'POST', '/prompts', input)
    assert.equal(created.response.status, 200)
    assert.equal(created.data.draft.content, input.content)
    const id = created.data.id
    assert.equal((await request(f.web, 'POST', `/prompts/${id}`, { content: 'No revision' })).response.status, 400)
    const edits = await Promise.all(['a', 'b'].map(content => request(f.web, 'POST', `/prompts/${id}`, { expectedRevision: 1, content })))
    assert.deepEqual(edits.map(item => item.response.status).sort(), [200, 409])
    assert.equal(edits.find(item => item.response.status === 409).data.error.code, 'prompt-conflict')
    assert.equal((await request(f.web, 'POST', `/prompts/${id}/publish`, { expectedRevision: 1 })).data.error.code, 'prompt-conflict')
    assert.deepEqual((await request(f.web, 'GET', `/prompts/${id}/versions`)).data, [])
    assert.equal((await request(f.web, 'POST', `/prompts/${id}/publish`, { expectedRevision: 2 })).response.status, 200)
    assert.equal((await request(f.web, 'POST', `/prompts/${id}/publish`, { expectedRevision: 2 })).data.error.code, 'prompt-publication-conflict')
    assert.equal((await request(f.web, 'GET', '/prompts/missing')).response.status, 404)
    assert.equal((await request(f.web, 'GET', '/agents/missing/prompts')).response.status, 404)
    const foreign = await f.harness.createPrompt('another-owner', { ...input, content: 'Private other user content' })
    const foreignVersion = await f.harness.publishPrompt('another-owner', foreign.id)
    for (const suffix of ['', '/versions']) {
      const denied = await request(f.web, 'GET', `/prompts/${foreign.id}${suffix}`)
      assert.equal(denied.response.status, 403)
      assert.doesNotMatch(JSON.stringify(denied.data), /Private other user content/)
    }
    assert.equal((await request(f.web, 'POST', '/agents/assistant/prompts', { versionId: foreignVersion.id })).response.status, 403)
    assert.equal((await request(f.web, 'GET', '/prompts')).data.length, 1)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('harness server shutdown joins an accepted Prompt write before its dependencies close', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-prompt-close-'))
  const f = await fixture(directory)
  const entered = deferred()
  const release = deferred()
  const prompts = f.root.get(promptServiceKey)
  const original = prompts.createPrompt
  prompts.createPrompt = async (...args) => { entered.resolve(); await release.promise; return original(...args) }
  try {
    const saving = request(f.web, 'POST', '/prompts', { name: 'Held', kind: 'context', role: 'user', content: 'Keep this.' })
    await entered.promise
    let closed = false
    const closing = f.close().then(() => { closed = true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(closed, false)
    release.resolve()
    assert.equal((await saving).response.status, 200)
    await closing
    const restored = await fixture(directory)
    try { assert.equal((await request(restored.web, 'GET', '/prompts')).data[0].draft.content, 'Keep this.') }
    finally { await restored.close() }
  } finally { release.resolve(); await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('Anybox Harness client assets and harness server HTTP complete one idempotent Run', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-'))
  const f = await fixture(directory)
  try {
    const html = await fetch(f.assets.url)
    assert.equal(html.status, 200)
    assert.match(await html.text(), /Anybox/)
    const client = await fetch(`${f.assets.url}/host/web/client.js`)
    assert.equal(client.status, 200)
    const clientSource = await client.text()
    assert.match(clientSource, /\/api\/client\/v1\/products/)
    assert.doesNotMatch(clientSource, /\/api\/client\/v1\/connections/)
    const harnessSource = await (await fetch(`${f.assets.url}/applications/harness/web/harness-page-client.js`)).text()
    assert.match(harnessSource, /context\.apiBase.*\/connections/)
    assert.equal((await fetch(`${f.assets.url}/products-manager.js`)).status, 404)
    assert.doesNotMatch(clientSource, /@nya\/core|deepseek-chat-completions/)
    for (const asset of ['workspace-client', 'workspace-layout', 'session-client', 'session-view', 'tool-trace', 'prompt-client', 'protocols/modules', 'protocols/view']) {
      const response = await fetch(`${f.assets.url}/applications/harness/web/${asset}.js`)
      assert.equal(response.status, 200)
      assert.match(response.headers.get('content-type'), /javascript/)
      assert.doesNotMatch(await response.text(), /from ['"]@nya\/core/)
    }
    assert.equal((await fetch(`${f.assets.url}/harness.js`)).status, 404)


    const agents = await request(f.web, 'GET', '/agents')
    assert.deepEqual(agents.data, [{ id: 'assistant' }])
    assert.doesNotMatch(JSON.stringify(agents.data), /Private instructions/)
    const created = await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })
    assert.equal(created.response.status, 200)
    const sessionId = created.data.id
    const body = { parentNodeId: null, input: 'Hello', idempotencyKey: 'send-1' }
    const first = await request(f.web, 'POST', `/sessions/${sessionId}/runs`, body)
    const replay = await request(f.web, 'POST', `/sessions/${sessionId}/runs`, body)
    assert.equal(first.response.status, 200)
    assert.equal(replay.data.id, first.data.id)
    assert.equal(f.llm.calls.length, 1)
    assert.deepEqual(Object.keys(first.data).sort(), ['createdAt', 'estimatedInputTokens', 'files', 'history', 'id', 'images', 'input', 'modelId', 'modelSnapshot', 'protocolBinding', 'requestedModelId', 'revision', 'sessionId', 'status', 'updatedAt'])
    assert.ok(first.data.estimatedInputTokens > 0)
    assert.doesNotMatch(JSON.stringify(first.data), /Private instructions|llmSnapshot|promptVersionIds|promptSnapshots|nativeInput|initialization|idempotencyKey|credentialRef|apiKey|Authorization/)
    const inFlight = await request(f.web, 'GET', `/runs/${first.data.id}`)
    assert.equal(inFlight.data.status, 'running')
    f.llm.calls[0].result.resolve('Hello back')
    f.llm.calls[0].done.resolve()
    await f.harness.waitRun(first.data.id)
    const final = await request(f.web, 'GET', `/runs/${first.data.id}`)
    assert.equal(final.data.status, 'completed')
    assert.equal(final.data.output, 'Hello back')
    const session = await request(f.web, 'GET', `/sessions/${sessionId}`)
    assert.equal('turns' in session.data, false)
    const nodes = await request(f.web, 'GET', `/sessions/${sessionId}/nodes?parentNodeId=root`)
    assert.deepEqual(nodes.data.nodes.map(({input, output}) => ({input, output})), [{ input: 'Hello', output: 'Hello back' }])
  } finally {
    for (const call of f.llm.calls) call.done.resolve()
    await f.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('harness server HTTP serves bounded Run events for an active Bash loop and its completed history', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-events-'))
  const f = await fixture(directory)
  try {
    const created = await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })
    const accepted = await request(f.web, 'POST', `/sessions/${created.data.id}/runs`,
      { parentNodeId: null, input: 'Inspect output', idempotencyKey: 'events' })
    assert.equal((await request(f.web, 'GET', '/runs/missing/events')).response.status, 404)
    assert.deepEqual((await request(f.web, 'GET', `/runs/${accepted.data.id}/events`)).data.map(event => event.kind),
      ['operation-started'])
    f.llm.calls[0].result.resolve({ status: 'completed', text: '', toolCalls: [{
      id: 'call-1', name: 'bash', arguments: { command: "printf '%*s' 5000 '' | tr ' ' a" },
    }] })
    f.llm.calls[0].done.resolve()
    for (let attempt = 0; attempt < 100 && f.llm.calls.length < 2; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(f.llm.calls.length, 2)
    f.llm.calls[1].result.resolve('Done')
    f.llm.calls[1].done.resolve()
    assert.equal((await f.harness.waitRun(accepted.data.id)).status, 'completed')
    const events = await request(f.web, 'GET', `/runs/${accepted.data.id}/events`)
    assert.equal(events.response.status, 200)
    assert.deepEqual(events.data.map(event => event.kind), [
      'operation-started', 'operation-observed', 'tool-started', 'tool-observed', 'operation-started', 'operation-observed',
      'operation-started', 'operation-observed', 'terminal',
    ])
    assert.equal(events.data[2].command, "printf '%*s' 5000 '' | tr ' ' a")
    assert.equal(events.data[2].requestId, 'call-1')
    assert.equal(events.data[3].exitCode, 0)
    assert.equal(events.data[3].stdout.length, 2048)
    assert.equal(events.data[3].truncated, true)
    assert.equal(events.data.at(-1).status, 'completed')
    assert.doesNotMatch(JSON.stringify(events.data), /Private instructions|llmSnapshot|local-key/)
  } finally {
    for (const call of f.llm.calls) call.done.resolve()
    await f.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('harness server HTTP Apply Patch events bound Unicode previews and preserve partial, cancelled and cleanup results', async () => {
  const patch = '*** Begin Patch\n*** Add File: 中文.txt\n+' + '字'.repeat(1_000) + '\n*** End Patch'
  const call = { id: 'patch', name: 'apply_patch', arguments: { patch } }
  const makeResult = status => ({ status, changes: [{ kind: 'added', path: '/project/中文.txt' }],
    pending: [{ kind: 'update', path: '/project/old.txt', moveTo: '/project/new.txt' }],
    diagnostic: { code: 'io-error', message: 'Could not remove source', path: '/project/old.txt' } })
  const source = [
    { kind: 'model-tool-calls', calls: [call] }, { kind: 'tool-started', call },
    ...['applied', 'rejected', 'partial', 'cancelled'].map(status => ({
      kind: 'tool-observed', name: 'apply_patch', requestId: call.id, result: makeResult(status),
    })),
    { kind: 'tool-failed', name: 'apply_patch', requestId: call.id, category: 'tool-cleanup-failure', result: makeResult('partial') },
  ].map((event, i) => ({ ...event, seq: i + 1, at: '2026-01-01T00:00:00.000Z' }))
  const web = await startHarnessServerHttp({ getRunEvents: async (_id, after) => source.filter(event => event.seq > after) })
  try {
    const { data: events } = await request(web, 'GET', '/runs/run/events')
    assert.equal(events[0].calls[0].name, 'apply_patch')
    assert.equal(events[0].calls[0].patchTruncated, true)
    assert.ok(Buffer.byteLength(events[0].calls[0].patch, 'utf8') <= 2048)
    assert.ok(patch.startsWith(events[0].calls[0].patch))
    assert.doesNotMatch(events[0].calls[0].patch, /�/)
    assert.equal(events[1].patch, events[0].calls[0].patch)
    assert.equal(events[1].requestId, call.id)
    for (let i = 2; i < source.length; i++) assert.deepEqual(events[i].result, source[i].result)
    assert.equal(events.at(-1).category, 'tool-cleanup-failure')
    assert.deepEqual((await request(web, 'GET', '/runs/run/events?afterSeq=5')).data.map(event => event.seq), [6, 7])
  } finally { await web.close() }
})

test('HTTP preserves the workspace tool name recorded before or after a rename with the same grant ID', async () => {
  const unit = { attachmentId: 'remote', unitId: 'server', epoch: 1 }
  const tool = { environmentId: 'computer', targetId: computerToolTarget(unit), toolId: 'codex.apply_patch' }
  const names = ['workspace2__codex_apply_patch', 'workspace2__apply_patch']
  const patch = 'a'.repeat(3000)
  const web = await startHarnessServerHttp({
    getRun: async () => ({ units: { workspaces: [{ unit, path: '/srv/shop', name: '预发布' }] } }),
    getRunEnvironmentAccess: async id => ({ functions: [{ name: names[Number(id)], grant: { tool } }] }),
    getRunEvents: async id => [{ seq: 1, kind: 'tool-started', call: { id: 'patch', name: names[Number(id)], arguments: { patch } } }],
  })
  try {
    const [old] = (await request(web, 'GET', '/runs/0/events')).data
    const [current] = (await request(web, 'GET', '/runs/1/events')).data
    assert.equal(old.workspace.originalName, 'codex_apply_patch')
    assert.equal(old.arguments.patch, patch)
    assert.equal(current.workspace.originalName, 'apply_patch')
    assert.equal(current.patchTruncated, true)
    assert.equal(current.arguments.patch.length, 2048)
  } finally { await web.close() }
})

test('HTTP projects Computer cleanup from old and uniform reports without interpreting another environment', async () => {
  const receipt = { processes: [{ session_id: 7, exit_code: null, signal: 'SIGTERM', output: 'tail output',
    terminated: true, timed_out: false, truncated: false, privateScope: 'never expose' }], privateWorker: 'never expose' }
  const reports = [receipt,
    { environments: [{ environmentId: 'notes', result: { processes: receipt.processes } }, { environmentId: 'computer', result: receipt }] },
    { environments: [{ environmentId: 'notes', result: { processes: receipt.processes } }] }]
  const source = reports.map((result, index) => ({ kind: 'operation-observed', operationId: `cleanup-${index}`,
    result, seq: index + 1, at: '2026-11-15T00:00:00.000Z' }))
  const web = await startHarnessServerHttp({ getRunEvents: async () => source })
  try {
    const { response, data: events } = await request(web, 'GET', '/runs/run/events')
    assert.equal(response.status, 200)
    const expected = [{ sessionId: 7, exitCode: null, signal: 'SIGTERM', output: 'tail output',
      truncated: false, terminated: true, timedOut: false }]
    assert.deepEqual(events[0].processes, expected)
    assert.deepEqual(events[1].processes, expected)
    assert.equal('processes' in events[2], false)
    assert.doesNotMatch(JSON.stringify(events), /privateScope|privateWorker|never expose|environments/)
  } finally { await web.close() }
})

test('harness server HTTP exposes a rejected patch followed by a corrected patch as separate process cards', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-patch-'))
  const f = await fixture(directory)
  try {
    const session = (await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })).data
    const run = (await request(f.web, 'POST', `/sessions/${session.id}/runs`, {
      parentNodeId: null, input: 'Create a file', idempotencyKey: 'patch-events',
    })).data
    for (const [index, patch] of ['not a patch', '*** Begin Patch\n*** Add File: created.txt\n+hello\n*** End Patch'].entries()) {
      f.llm.calls[index].result.resolve({ status: 'completed', text: '', toolCalls: [{ id: `patch-${index}`, name: 'apply_patch', arguments: { patch } }] })
      f.llm.calls[index].done.resolve()
      for (let attempt = 0; attempt < 100 && f.llm.calls.length < index + 2; attempt++) await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(f.llm.calls.length, index + 2)
    }
    f.llm.calls[2].result.resolve('Created'); f.llm.calls[2].done.resolve()
    assert.equal((await f.harness.waitRun(run.id)).status, 'completed')
    const events = (await request(f.web, 'GET', `/runs/${run.id}/events`)).data
    const observations = events.filter(event => event.kind === 'tool-observed')
    assert.deepEqual(observations.map(event => event.result.status), ['rejected', 'applied'])
    assert.equal(observations[0].result.changes.length, 0)
    assert.equal(observations[1].result.changes[0].kind, 'added')
    assert.match(observations[1].result.changes[0].path, /created.txt$/)
    assert.equal(events.filter(event => event.kind === 'tool-started').every(event => event.name === 'apply_patch'), true)
  } finally {
    for (const call of f.llm.calls) call.done.resolve()
    await f.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('harness server HTTP rejects cross-origin writes, maps errors, and waits for cancellation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-'))
  const f = await fixture(directory)
  try {
    const cross = await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' }, 'https://example.invalid')
    assert.equal(cross.response.status, 403)
    assert.equal(cross.data.error.code, 'forbidden-origin')
    assert.equal(cross.response.headers.get('access-control-allow-origin'), null)
    const invalid = await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'missing' })
    assert.equal(invalid.response.status, 404)
    const created = await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })
    const path = `/sessions/${created.data.id}/runs`
    const run = await request(f.web, 'POST', path, { parentNodeId: null, input: 'Cancel me', idempotencyKey: 'one' })
    const conflict = await request(f.web, 'POST', path, { parentNodeId: null, input: 'Again', idempotencyKey: 'one' })
    assert.equal(conflict.response.status, 409)
    const cancelled = await request(f.web, 'POST', `/runs/${run.data.id}/cancel`, {})
    assert.equal(cancelled.data.status, 'cancelling')
    assert.ok(f.llm.calls[0].cancellations.length > 0)
    f.llm.calls[0].result.reject(modelsError('provider-failure'))
    f.llm.calls[0].done.resolve()
    await f.harness.waitRun(run.data.id)
    const final = await request(f.web, 'GET', `/runs/${run.data.id}`)
    assert.equal(final.data.status, 'cancelled')
    const failed = await request(f.web, 'POST', path, { parentNodeId: null, input: 'Fail me', idempotencyKey: 'failure' })
    f.llm.calls[1].result.reject(modelsError('provider-failure'))
    f.llm.calls[1].done.resolve()
    await f.harness.waitRun(failed.data.id)
    const failedFinal = await request(f.web, 'GET', `/runs/${failed.data.id}`)
    assert.equal(failedFinal.data.status, 'failed')
    assert.equal(failedFinal.data.errorCategory, 'provider-failure')
    assert.equal(failedFinal.data.error, 'model provider failed')
  } finally {
    for (const call of f.llm.calls) call.done.resolve()
    await f.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a fresh harness server restores persistent sessions over HTTP', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-'))
  let f = await fixture(directory)
  try {
    const created = await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })
    const oldId = created.data.id
    await f.close()
    f = await fixture(directory)
    const old = await request(f.web, 'GET', `/sessions/${oldId}`)
    assert.equal(old.response.status, 200)
    assert.equal(old.data.id, oldId)
  } finally {
    await f.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('harness server shutdown cancels and joins an accepted Run before releasing its core', { timeout: 5_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-'))
  const f = await fixture(directory)
  let shutdown, cancellationTimeout
  try {
    const created = await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })
    const accepted = await request(f.web, 'POST', `/sessions/${created.data.id}/runs`, {
      parentNodeId: null, input: 'Stay active', idempotencyKey: 'one',
    })
    assert.equal(accepted.data.status, 'running')
    let closed = false
    shutdown = f.close().then(() => { closed = true })
    await Promise.race([f.llm.calls[0].cancelled.promise, new Promise((_, reject) => {
      cancellationTimeout = setTimeout(() => reject(new Error('Shutdown did not cancel the accepted Run')), 2_000)
    })])
    clearTimeout(cancellationTimeout)
    assert.ok(f.llm.calls[0].cancellations.length > 0)
    assert.equal(closed, false)
    f.llm.calls[0].result.reject(modelsError('provider-failure'))
    f.llm.calls[0].done.resolve()
    await shutdown
    assert.equal(closed, true)
  } finally {
    clearTimeout(cancellationTimeout)
    for (const call of f.llm.calls) { call.result.reject(modelsError('cancelled')); call.done.resolve() }
    const results = await Promise.allSettled([shutdown, f.close()])
    rmSync(directory, { recursive: true, force: true })
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (errors.length) throw new AggregateError(errors, 'Shutdown fixture cleanup failed')
  }
})

test('the application HTTP listener stays available while an optional dependency restarts', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-'))
  const f = await fixture(directory)
  try {
    const originalUrl = f.web.url
    await f.apiFiber.dispose()
    assert.equal(f.root.get(hostHttpServiceKey)?.url, originalUrl)
    await f.reinstall()
    await serviceReady(f.root, hostHttpServiceKey)
    const current = f.root.get(hostHttpServiceKey)
    assert.equal(current?.url, originalUrl)
    const agents = await request(current, 'GET', '/agents')
    assert.deepEqual(agents.data, [{ id: 'assistant' }])
  } finally {
    await f.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the harness server HTTP adapter can be replaced without closing its core', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-'))
  const f = await fixture(directory)
  try {
    const port = Number(new URL(f.web.url).port)
    await f.webFiber.dispose()
    assert.equal(f.root.get(hostHttpServiceKey), undefined)
    const session = await f.harness.createSession(f.project.id, 'assistant')
    assert.equal(session.agentId, 'assistant')
    await f.root.installComponent(createFixtureApplicationApiComponent(f.root, f.harness.listAgents(), port))
    const replacement = f.root.get(hostHttpServiceKey)
    assert.equal(replacement?.url, f.web.url)
    const fetched = await request(replacement, 'GET', `/sessions/${session.id}`)
    assert.equal(fetched.response.status, 200)
    assert.equal(fetched.data.id, session.id)
  } finally {
    await f.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('active native views survive HTTP adapter replacement and committed views survive harness server restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-native-view-'))
  let f = await fixture(directory)
  try {
    const secret = 'fixture-view-private-key'
    await fixtureCredential(f, secret)
    const session = await f.harness.createSession(f.project.id, 'assistant')
    const run = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Show progress', idempotencyKey: 'view' })
    assert.equal(f.llm.calls[0].input.credential, secret)
    f.llm.calls[0].input.onEvent({ type: 'text-delta', delta: 'Already streamed before replacement' })
    const before = await request(f.web, 'GET', `/runs/${run.id}/view`)
    assert.equal(before.response.status, 200)
    assert.match(JSON.stringify(before.data), /Already streamed/)
    assertSafeInputView(before.data, 'Show progress', secret)
    const port = Number(new URL(f.web.url).port)
    await f.webFiber.dispose()
    assert.equal((await f.harness.getRun(run.id)).status, 'running')
    await f.root.installComponent(createFixtureApplicationApiComponent(f.root, f.harness.listAgents(), port))
    const replacement = f.root.get(hostHttpServiceKey)
    assert.deepEqual((await request(replacement, 'GET', `/runs/${run.id}/view`)).data, before.data)
    f.llm.calls[0].result.resolve('Persisted native answer'); f.llm.calls[0].done.resolve()
    await f.harness.waitRun(run.id)
    const committed = (await request(replacement, 'GET', `/runs/${run.id}/view`)).data
    assert.equal(committed.status, 'committed')
    assert.equal(committed.exchanges[0].blocks[0].type, 'chat.content')
    assert.equal(committed.exchanges[0].nativeState.finishReason, 'stop')
    assert.match(JSON.stringify(committed), /Persisted native answer/)
    assertSafeInputView(committed, 'Show progress', secret)
    assert.doesNotMatch(JSON.stringify(committed), /Already streamed|fixture-view-private-key|credentialRef|apiKey|Authorization|encrypted_content|signature/)
    await f.close()
    f = await fixture(directory)
    assert.deepEqual((await request(f.web, 'GET', `/runs/${run.id}/view`)).data, committed)
  } finally {
    for (const call of f.llm.calls) { call.result.resolve('Cleanup'); call.done.resolve() }
    await f.close(); rmSync(directory, { recursive: true, force: true })
  }
})

test('harness server HTTP project routes register directories and switching views leaves Runs active', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-projects-'))
  const secondPath = join(directory, '中文 项目')
  mkdirSync(secondPath)
  const picked = [directory, secondPath, undefined]
  const f = await fixture(directory, { runDialog: async () => picked.shift() })
  try {
    const listed = await request(f.web, 'GET', '/projects')
    assert.equal(listed.data.length, 1)
    assert.equal(listed.data[0].id, f.project.id)
    assert.deepEqual((await request(f.web, 'GET', '/projects/picker')).data, { supported: true })
    assert.equal((await request(f.web, 'POST', '/projects/pick', {}, 'https://example.invalid')).response.status, 403)
    const duplicate = await request(f.web, 'POST', '/projects/pick', {})
    assert.equal(duplicate.data.id, f.project.id)
    const added = await request(f.web, 'POST', '/projects/pick', {})
    assert.equal(added.response.status, 200)
    assert.equal(added.data.path, realpathSync(secondPath))
    const cancelled = await request(f.web, 'POST', '/projects/pick', {})
    assert.equal(cancelled.response.status, 200)
    assert.equal(cancelled.data, null)
    assert.equal((await request(f.web, 'POST', '/projects/pick', { path: secondPath })).response.status, 400)
    assert.equal((await request(f.web, 'POST', '/projects', { path: secondPath })).response.status, 200)
    const session = await request(f.web, 'POST', '/sessions', {
      projectId: f.project.id, agentId: 'assistant',
    })
    assert.equal(session.data.projectId, f.project.id)
    const run = await request(f.web, 'POST', `/sessions/${session.data.id}/runs`, {
      parentNodeId: null, input: 'Keep running', idempotencyKey: 'one',
    })
    const otherSessions = await request(f.web, 'GET', `/projects/${added.data.id}/sessions`)
    assert.deepEqual(otherSessions.data, [])
    assert.deepEqual(f.llm.calls[0].cancellations, [])
    const projectSessions = await request(f.web, 'GET', `/projects/${f.project.id}/sessions`)
    assert.equal(projectSessions.data[0].id, session.data.id)
    f.llm.calls[0].result.resolve('Still running')
    f.llm.calls[0].done.resolve()
    await f.harness.waitRun(run.data.id)
    const history = await request(f.web, 'GET', `/sessions/${session.data.id}/runs`)
    assert.equal(history.data[0].output, 'Still running')
    const unknownHistory = await request(f.web, 'GET', '/sessions/missing/runs')
    assert.equal(unknownHistory.response.status, 404)
  } finally { for (const call of f.llm.calls) call.done.resolve(); await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('native project picker maps failures and rejects concurrent selection', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-picker-'))
  let started
  let finish
  const entered = new Promise(resolve => { started = resolve })
  const selection = new Promise(resolve => { finish = resolve })
  const f = await fixture(directory, { runDialog: () => { started(); return selection } })
  try {
    const pending = request(f.web, 'POST', '/projects/pick', {})
    await entered
    const busy = await request(f.web, 'POST', '/projects/pick', {})
    assert.equal(busy.response.status, 409)
    assert.deepEqual(busy.data, { error: { code: 'picker-busy' } })
    finish(undefined)
    assert.equal((await pending).data, null)
  } finally { finish(undefined); await f.close(); rmSync(directory, { recursive: true, force: true }) }

  const failedDirectory = mkdtempSync(join(tmpdir(), 'anybox-web-picker-'))
  const failed = await fixture(failedDirectory, {
    runDialog: async () => { throw new Error('private native details') },
  })
  try {
    const response = await request(failed.web, 'POST', '/projects/pick', {})
    assert.equal(response.response.status, 503)
    assert.deepEqual(response.data, { error: { code: 'picker-unavailable' } })
  } finally { await failed.close(); rmSync(failedDirectory, { recursive: true, force: true }) }
})

test('unsupported project picker leaves harness server HTTP available', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-picker-'))
  const f = await fixture(directory, { platform: 'linux' })
  try {
    assert.deepEqual((await request(f.web, 'GET', '/projects/picker')).data, { supported: false })
    const selected = await request(f.web, 'POST', '/projects/pick', {})
    assert.equal(selected.response.status, 503)
    assert.deepEqual(selected.data, { error: { code: 'picker-unsupported' } })
    assert.equal((await request(f.web, 'GET', '/projects')).data.length, 1)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('harness server shutdown cancels an open picker and waits for it to exit', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-picker-'))
  let started
  let aborted
  let release
  const entered = new Promise(resolve => { started = resolve })
  const cancelled = new Promise(resolve => { aborted = resolve })
  const exit = new Promise(resolve => { release = resolve })
  const f = await fixture(directory, { runDialog: async signal => {
    started()
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    aborted()
    await exit
    return undefined
  } })
  try {
    const pending = request(f.web, 'POST', '/projects/pick', {})
    await entered
    let closed = false
    const closing = f.close().then(() => { closed = true })
    await cancelled
    assert.equal(closed, false)
    release()
    await closing
    const response = await pending
    assert.equal(response.response.status, 503)
  } finally { release(); await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('disconnecting a picker request cancels the host dialog without adding a project', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-picker-'))
  let started
  let aborted
  const entered = new Promise(resolve => { started = resolve })
  const cancelled = new Promise(resolve => { aborted = resolve })
  const f = await fixture(directory, { runDialog: signal => new Promise(resolve => {
    started()
    signal.addEventListener('abort', () => { aborted(); resolve(directory) }, { once: true })
  }) })
  try {
    const controller = new AbortController()
    const pending = fetch(`${f.web.url}/api/v1/projects/pick`, {
      method: 'POST', headers: { Origin: f.web.url, 'Content-Type': 'application/json' },
      body: '{}', signal: controller.signal,
    })
    await entered
    controller.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    await cancelled
    assert.equal((await request(f.web, 'GET', '/projects')).data.length, 1)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('the Web controller loads a real HTTP path by suffix, keeps original messages and skips all sibling bodies', { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-paged-'))
  const f = await fixture(directory)
  let controller
  t.after(async () => {
    controller?.dispose()
    for (const call of f.llm.calls) { call.result.resolve('cleanup'); call.done.resolve() }
    await f.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const session = await f.harness.createSession(f.project.id, 'assistant')
  const base = `/sessions/${session.id}`, urls = []
  const complete = async (input, parentNodeId, output) => {
    const run = (await request(f.web, 'POST', base + '/runs', { input, parentNodeId, idempotencyKey: 'key-' + f.llm.calls.length })).data
    const call = f.llm.calls.at(-1)
    call.result.resolve(output); call.done.resolve()
    const done = await f.harness.waitRun(run.id)
    assert.equal(done.status, 'completed', done.error)
    return done
  }
  const first = await complete('original ' + 'x'.repeat(500), null, 'initial')
  let leaf = first
  for (let step = 1; step <= 21; step++) leaf = await complete('message ' + step, leaf.resultNodeId, 'answer ' + step)
  const sibling = await complete('another branch', null, 'unused sibling '.repeat(3000))
  const ready = Promise.withResolvers(), earlier = Promise.withResolvers()
  controller = createSessionController({ sessionId: session.id, projectId: f.project.id }, {
    position: { viewNodeId: leaf.resultNodeId }, hidden: () => false, pending: { get() {} }, schedule: () => 0, clear() {},
    messageFor: error => error.message, missing: () => assert.fail('session lost'),
    async api(url) {
      urls.push(url)
      const { data, response } = await request(f.web, 'GET', url)
      if (!response.ok) throw new Error('unexpected GET ' + url)
      assert.doesNotMatch(JSON.stringify(data), /unused sibling/)
      return data
    },
  })
  controller.attach(() => {
    const state = controller.snapshot()
    if (state.views.size === 20) ready.resolve()
    if (state.views.size === 22) earlier.resolve()
  })
  await ready.promise
  assert.equal(controller.snapshot().path.length, 20)
  assert.equal(controller.snapshot().morePath, true)
  await controller.morePath()
  await earlier.promise
  assert.equal(controller.snapshot().path[0].input, first.input)
  assert.equal(controller.snapshot().morePath, false)
  assert.equal(controller.snapshot().runs.find(run => run.id === leaf.id).modelSnapshot.modelId, 'default')
  assert.ok(!urls.some(url => url.includes('/runs/' + sibling.id) || url.includes('/nodes?')))
  assert.equal(urls.filter(url => url.includes('/path?')).length, 2)
  assert.deepEqual(urls.filter(url => /^\/runs\/[^/]+$/.test(url)), ['/runs/' + leaf.id])
  await controller.refresh()
  assert.equal(urls.filter(url => url.includes('/path?')).length, 2)
})

test('tree HTTP contract requires ancestry, supports sibling attempts and restores accepted keys read-only', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-tree-'))
  const f = await fixture(directory)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant')
    const path = `/sessions/${session.id}`
    const submit = body => request(f.web, 'POST', `${path}/runs`, body)
    assert.equal((await submit({ input: 'Missing parent', idempotencyKey: 'bad' })).response.status, 400)
    assert.deepEqual((await request(f.web, 'GET', `${path}/runs`)).data, [])
    const input = { parentNodeId: null, input: 'Root', idempotencyKey: 'root/key' }
    const [a, retry, b] = await Promise.all([submit(input), submit(input), submit({ ...input, idempotencyKey: 'other' })])
    assert.equal(a.data.id, retry.data.id)
    assert.notEqual(a.data.id, b.data.id)
    assert.equal(f.llm.calls.length, 2)
    assert.equal((await request(f.web, 'GET', `${path}/runs?status=active&parentNodeId=root`)).data.length, 2)
    const summaries = `${path}/runs?summary=1&status=active&parentNodeId=root&limit=1`
    const start = (await request(f.web, 'GET', summaries)).data
    assert.equal(start.runs.length, 1)
    const end = (await request(f.web, 'GET', `${summaries}&cursor=${encodeURIComponent(start.nextCursor)}`)).data
    assert.equal(end.nextCursor, undefined)
    assert.deepEqual([start.runs[0].id, end.runs[0].id].sort(), [a.data.id, b.data.id].sort())
    assert.equal(start.runs[0].inputPreview, 'Root')
    assert.deepEqual(Object.keys(start.runs[0].protocolBinding).sort(), ['protocolId', 'viewSchemaVersion'])
    assert.doesNotMatch(JSON.stringify(start), /Private instructions|modelSnapshot|nativeInput|idempotency|generationId|provider|images|files/)
    const recovered = (await request(f.web, 'GET', `${path}/runs/by-key/root%2Fkey`)).data
    assert.equal(recovered.id, a.data.id)
    assert.deepEqual(recovered.history, { kind: 'tree', parentNodeId: null })
    assert.equal(typeof recovered.revision, 'number')
    assert.equal((await request(f.web, 'GET', `${path}/runs/by-key/missing`)).response.status, 404)
    assert.equal(f.llm.calls.length, 2)
    assert.deepEqual((await request(f.web, 'GET', `${path}/nodes?parentNodeId=root`)).data.nodes, [])
    for (const [i, call] of f.llm.calls.entries()) { call.result.resolve(`Answer ${i}`); call.done.resolve() }
    await Promise.all([f.harness.waitRun(a.data.id), f.harness.waitRun(b.data.id)])
    const page = (await request(f.web, 'GET', `${path}/nodes?parentNodeId=root&limit=1`)).data
    assert.equal(page.nodes.length, 1)
    assert.ok(page.nextCursor)
    const rest = (await request(f.web, 'GET', `${path}/nodes?parentNodeId=root&limit=1&cursor=${encodeURIComponent(page.nextCursor)}`)).data
    assert.equal(rest.nodes.length, 1)
    assert.equal(rest.nextCursor, undefined)
    assert.notEqual(rest.nodes[0].id, page.nodes[0].id)
    const node = page.nodes[0]
    assert.deepEqual((await request(f.web, 'GET', `${path}/nodes/${node.id}`)).data, node)
    assert.deepEqual((await request(f.web, 'GET', `${path}/nodes/${node.id}/path`)).data, [node])
    assert.deepEqual((await request(f.web, 'GET', `${path}/nodes/root/path`)).data, [])
    assert.equal((await submit({ ...input, parentNodeId: node.id })).response.status, 409)
    assert.equal((await submit({ ...input, input: 'Changed' })).response.status, 409)
    const continued = await submit({ parentNodeId: node.id, input: 'Continue', idempotencyKey: 'child' })
    assert.equal(continued.response.status, 200)
    assert.equal((await request(f.web, 'GET', `${path}/runs?status=active&parentNodeId=${node.id}`)).data.length, 1)
    const events = (await request(f.web, 'GET', `/runs/${continued.data.id}/events?afterSeq=0`)).data
    assert.deepEqual(events.map(e => e.kind), ['operation-started'])
    f.llm.calls[2].result.resolve('Child answer')
    f.llm.calls[2].done.resolve()
    const done = await f.harness.waitRun(continued.data.id)
    assert.deepEqual((await request(f.web, 'GET', `/runs/${done.id}/events?afterSeq=${events[0].seq}`)).data.map(e => e.kind), ['operation-observed', 'terminal'])
    assert.equal((await request(f.web, 'GET', `${path}/nodes/${done.resultNodeId}/path`)).data.length, 2)
    const suffix = (await request(f.web, 'GET', `${path}/nodes/${done.resultNodeId}/path?limit=1`)).data
    assert.equal(suffix.length, 1)
    assert.equal(suffix[0].parentId, node.id)
    const summary = (await request(f.web, 'GET', `${path}/runs?summary=1&parentNodeId=${node.id}`)).data.runs[0]
    assert.equal(summary.resultNodeId, done.resultNodeId)
    assert.equal(summary.output, undefined)
    const publicRun = (await request(f.web, 'GET', `/runs/${done.id}`)).data
    assert.equal(publicRun.resultNodeId, done.resultNodeId)
    assert.equal(publicRun.modelSnapshot.modelId, 'default')
    assert.doesNotMatch(JSON.stringify(publicRun.modelSnapshot), /credential|secret/)
    assert.equal(publicRun.promptVersionIds, undefined)
    assert.equal(publicRun.idempotencyKey, undefined)
    assert.doesNotMatch(JSON.stringify(publicRun), /Private instructions/)
    for (const suffix of ['/nodes', '/nodes?parentNodeId=root&limit=0', '/nodes?parentNodeId=root&limit=101', '/runs?status=bogus',
      '/nodes/root/path?limit=101', '/nodes/root/path?limit=0', '/runs?summary=x', '/runs?summary=1&cursor=missing', '/runs?summary=1&limit=0']) {
      assert.equal((await request(f.web, 'GET', `${path}${suffix}`)).response.status, 400)
    }
    assert.equal((await request(f.web, 'GET', `${path}/nodes/missing/path`)).response.status, 404)
    assert.equal((await request(f.web, 'GET', `/runs/${done.id}/events?afterSeq=-1`)).response.status, 400)
  } finally {
    for (const call of f.llm.calls) { call.result.resolve('Cleanup'); call.done.resolve() }
    await f.close(); rmSync(directory, { recursive: true, force: true })
  }
})

test('HTTP wait distinguishes timeout from completion and waits for actual resource exit', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-wait-'))
  const f = await fixture(directory)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant')
    const run = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Wait', idempotencyKey: 'wait' })
    const waiting = `/runs/${run.id}/wait`
    const timeout = await request(f.web, 'GET', `${waiting}?timeoutMs=0`)
    assert.equal(timeout.data.done, false)
    assert.equal(timeout.data.timedOut, true)
    assert.equal(timeout.data.run.status, 'running')
    for (const ms of ['-1', '25001', '1.5', 'NaN']) assert.equal((await request(f.web, 'GET', `${waiting}?timeoutMs=${ms}`)).response.status, 400)
    f.llm.calls[0].result.resolve('Done but still exiting')
    assert.equal((await request(f.web, 'GET', `${waiting}?timeoutMs=5`)).data.done, false)
    const joined = request(f.web, 'GET', `${waiting}?timeoutMs=25000`)
    f.llm.calls[0].done.resolve()
    const terminal = (await joined).data
    assert.equal(terminal.done, true)
    assert.equal(terminal.timedOut, false)
    assert.equal(terminal.run.status, 'completed')
    assert.ok(terminal.run.resultNodeId)
    assert.deepEqual(f.llm.calls[0].cancellations, [])
  } finally {
    for (const call of f.llm.calls) { call.result.resolve('Cleanup'); call.done.resolve() }
    await f.close(); rmSync(directory, { recursive: true, force: true })
  }
})

test('disconnecting wait and closing the harness server HTTP adapter release waiters without cancelling the Run', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-wait-close-'))
  const f = await fixture(directory)
  try {
    const { runServiceKey } = await import('../packages/app-harness/dist/core/run/component.js')
    const port = f.root.get(runServiceKey)
    const original = port.waitRun.bind(port)
    const registrations = []
    let entered = deferred()
    port.waitRun = (id, signal) => { registrations.push(signal); entered.resolve(); return original(id, signal) }
    const session = await f.harness.createSession(f.project.id, 'assistant')
    const run = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Wait', idempotencyKey: 'wait' })
    const controller = new AbortController()
    const connection = fetch(`${f.web.url}/api/v1/runs/${run.id}/wait?timeoutMs=25000`, { signal: controller.signal })
    await entered.promise
    controller.abort()
    await assert.rejects(connection, { name: 'AbortError' })
    for (let i = 0; i < 30 && !registrations[0].aborted; i++) await new Promise(resolve => setTimeout(resolve, 2))
    assert.equal(registrations[0].aborted, true)
    entered = deferred()
    const pending = request(f.web, 'GET', `/runs/${run.id}/wait?timeoutMs=25000`)
    await entered.promise
    await f.webFiber.dispose()
    assert.equal((await pending).response.status, 503)
    assert.equal(registrations[1].aborted, true)
    assert.deepEqual(f.llm.calls[0].cancellations, [])
    assert.equal((await f.harness.getRun(run.id)).status, 'running')
    f.llm.calls[0].result.resolve('Still completed')
    f.llm.calls[0].done.resolve()
    assert.equal((await f.harness.waitRun(run.id)).status, 'completed')
  } finally {
    for (const call of f.llm.calls) { call.result.resolve('Cleanup'); call.done.resolve() }
    await f.close(); rmSync(directory, { recursive: true, force: true })
  }
})

test('HTTP new-session defaults use explicit model configurations, validate writes and preserve unavailable references', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-session-defaults-')), f = await fixture(directory)
  try {
    const path = '/agents/assistant/session-defaults', settings = f.root.get('models.settings')
    const initial = await request(f.web, 'GET', path)
    assert.equal(initial.response.status, 200)
    assert.deepEqual(initial.data, { agentId: 'assistant', modelId: null, fallbackModelId: 'default', effectiveModelId: 'default', revision: 0 })
    const original = (await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })).data
    assert.equal(original.modelId, 'default')
    const defaultSettings = settings.modelSettings('default')[0]
    const initialProvider = settings.configuredProviders().find(value => value.id === defaultSettings.providerId)
    const alternate = await seedTestModel(settings, initialProvider, { id: 'session-alternate', name: 'Alternate session model',
      capabilities: defaultSettings.capabilities, parameters: { temperature: 0.2 } })
    const modelId = alternate.runtimeModelId
    const saved = await request(f.web, 'POST', path, { modelId, expectedRevision: 0 })
    assert.equal(saved.response.status, 200)
    assert.deepEqual(saved.data, { agentId: 'assistant', modelId, fallbackModelId: 'default', effectiveModelId: modelId, revision: 1 })
    const created = (await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })).data
    assert.equal(created.modelId, modelId); assert.equal(created.protocolId, null)
    assert.equal((await request(f.web, 'GET', `/sessions/${original.id}`)).data.modelId, 'default')
    assert.equal((await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant', modelId: 'default' })).data.modelId, 'default')
    await request(f.web, 'POST', `/sessions/${created.id}/model`, { modelId: 'default' })
    assert.equal((await request(f.web, 'GET', path)).data.modelId, modelId)
    const conflict = await request(f.web, 'POST', path, { modelId: 'default', expectedRevision: 0 })
    assert.equal(conflict.response.status, 409); assert.equal(conflict.data.error.code, 'session-defaults-conflict')
    for (const body of [{ modelId: null }, { expectedRevision: 1 }, { modelId: '', expectedRevision: 1 },
      { modelId: [], expectedRevision: 1 }, { modelId: null, expectedRevision: -1 }, { modelId: null, expectedRevision: 1.1 },
      { modelId: null, expectedRevision: '1' }, { modelId: null, expectedRevision: 1, extra: true }]) {
      assert.equal((await request(f.web, 'POST', path, body)).response.status, 400)
    }
    assert.equal((await request(f.web, 'GET', '/agents/missing/session-defaults')).response.status, 404)
    assert.equal((await request(f.web, 'POST', '/agents/missing/session-defaults', { modelId: null, expectedRevision: 0 })).response.status, 404)
    assert.equal((await request(f.web, 'POST', path, { modelId: 'missing', expectedRevision: 1 })).response.status, 404)
    assert.equal((await request(f.web, 'POST', path, { modelId: null, expectedRevision: 1 }, 'https://elsewhere.test')).response.status, 403)
    await settings.updateModelSettings(alternate.id, { enabled: false }, alternate.revision)
    const unavailable = await request(f.web, 'POST', path, { modelId, expectedRevision: 1 })
    assert.equal(unavailable.response.status, 409); assert.equal(unavailable.data.error.code, 'model-unavailable')
    const provider = await settings.createProvider({ id: 'without-key', name: 'No Key', connectionHints: { protocolIds: ['chat-completions'] } })
    const withoutKey = await settings.createProviderSettings({ providerId: provider.id,
      name: 'No Key', enabled: true, protocolId: 'chat-completions', baseUrl: 'https://example.invalid/v1', auth: 'api-key', timeoutMs: 30000 })
    const needsKey = await seedTestModel(settings, withoutKey, { id: 'without-key-model', name: 'Needs Key',
      remoteModelId: 'remote-test', capabilities: alternate.capabilities })
    assert.equal(f.root.get('models').get(needsKey.runtimeModelId).unavailableReason, 'credential-missing')
    assert.equal((await request(f.web, 'POST', path, { modelId: needsKey.runtimeModelId, expectedRevision: 1 })).data.error.code, 'model-unavailable')
    assert.equal((await request(f.web, 'GET', path)).data.effectiveModelId, modelId)
    assert.equal((await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })).data.modelId, modelId)
    const alternateProvider = settings.configuredProviders().find(value => value.id === alternate.providerId)
    await settings.deleteProviderSettings(alternateProvider.id, alternateProvider.revision)
    assert.equal(f.root.get('models').get(modelId), undefined)
    assert.equal((await request(f.web, 'GET', path)).data.effectiveModelId, modelId)
    assert.equal((await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })).data.modelId, modelId)
    const cleared = await request(f.web, 'POST', path, { modelId: null, expectedRevision: 1 })
    assert.equal(cleared.response.status, 200); assert.equal(cleared.data.revision, 2)
    assert.equal(cleared.data.effectiveModelId, 'default')
    assert.equal((await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })).data.modelId, 'default')
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('HTTP Models configuration and session selection use persisted model IDs with revision conflicts', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-model-config-')), f = await fixture(directory)
  try {
    const catalog = await request(f.web, 'GET', '/models')
    assert.equal(catalog.data[0].id, 'default')
    assert.equal(catalog.data[0].effectiveCapabilities.tools, true)
    assert.equal((await request(f.web, 'GET', '/models/protocols')).data[0].id, 'chat-completions')
    const definition = await request(f.web, 'POST', '/models/providers', { id: 'second-definition', name: 'Second service', connectionHints: { protocolIds: ['chat-completions'], baseUrl: 'https://second.example.invalid/v1' } })
    assert.equal(definition.response.status, 200)
    const provider = await request(f.web, 'POST', '/models/provider-settings', { providerId: definition.data.id, name: 'Second connection', protocolId: 'chat-completions', baseUrl: 'https://second.example.invalid/v1', enabled: true, auth: 'none', timeoutMs: 1000 })
    assert.equal(provider.response.status, 200)
    const modelDefinition = await request(f.web, 'POST', '/models/definitions', { id: 'alternate', name: 'Second model', providerId: definition.data.id, remoteModelId: 'remote-test', capabilities: catalog.data[0].capabilities, controls: { temperature: 'unknown' }, modalities: { input: ['text'], output: ['text'] }, limits: {}, connectionHints: { protocolIds: ['chat-completions'] } })
    assert.equal(modelDefinition.response.status, 200)
    const input = {
      modelId: modelDefinition.data.id, name: 'Alternate defaults', enabled: true,
      capabilities: catalog.data[0].capabilities, parameters: { protocolId: 'chat-completions', formatVersion: 1, value: { temperature: 0.4 } },
    }
    const added = await request(f.web, 'POST', '/models/settings', input)
    assert.equal(added.response.status, 200)
    assert.equal(added.data.runtimeModelId, modelDefinition.data.id)
    assert.equal((await request(f.web, 'POST', '/models/settings', input)).response.status, 409)
    assert.equal((await request(f.web, 'GET', '/models/configurations')).response.status, 404)
    const updated = await request(f.web, 'POST', '/models/settings/alternate', { expectedRevision: added.data.revision, patch: { parameters: { protocolId: 'chat-completions', formatVersion: 1, value: { temperature: 0.8 } } } })
    assert.equal(updated.response.status, 200)
    assert.equal((await request(f.web, 'POST', '/models/settings/alternate', { expectedRevision: added.data.revision, patch: { name: 'Stale' } })).response.status, 409)
    assert.equal((await request(f.web, 'GET', '/models/settings/alternate/history')).data.length, 2)
    assert.deepEqual((await request(f.web, 'POST', `/models/provider-settings/${provider.data.id}/check`, {})).data, { ok: true })
    assert.equal((await request(f.web, 'POST', `/models/provider-settings/${provider.data.id}/discover`, {})).data[0].remoteModelId, 'candidate')
    assert.equal((await request(f.web, 'GET', '/models/settings')).data.length, 2)
    const session = (await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant', modelId: 'alternate' })).data
    assert.equal(session.modelId, 'alternate')
    const first = await request(f.web, 'POST', `/sessions/${session.id}/runs`, { parentNodeId: null, input: 'Override', idempotencyKey: 'override', modelId: 'default' })
    const second = await request(f.web, 'POST', `/sessions/${session.id}/runs`, { parentNodeId: null, input: 'Selection', idempotencyKey: 'selection' })
    assert.equal(first.data.modelId, 'default'); assert.equal(second.data.modelId, 'alternate')
    assert.equal(f.llm.calls.length, 2)
    assert.equal(f.llm.calls[1].input.request.temperature, 0.8)
    assert.equal((await request(f.web, 'POST', `/sessions/${session.id}/model`, { modelId: 'default' })).data.modelId, 'default')
    assert.equal((await request(f.web, 'POST', `/sessions/${session.id}/runs`, { parentNodeId: null, input: 'Selection', idempotencyKey: 'selection' })).data.id, second.data.id)
    const disabled = await request(f.web, 'POST', '/models/settings/alternate', { expectedRevision: updated.data.revision, patch: { enabled: false } })
    assert.equal(disabled.response.status, 200)
    assert.equal((await request(f.web, 'POST', `/sessions/${session.id}/runs`, { parentNodeId: null, input: 'Disabled', idempotencyKey: 'disabled', modelId: 'alternate' })).response.status, 409)
    for (const call of f.llm.calls) { call.result.resolve('Done'); call.done.resolve() }
    assert.equal((await f.harness.waitRun(second.data.id)).status, 'completed')
  } finally {
    for (const call of f.llm.calls) { call.result.resolve('Cleanup'); call.done.resolve() }
    await f.close(); rmSync(directory, { recursive: true, force: true })
  }
})

test('SSE protocol-view is provisional and the Run result remains authoritative', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-model-progress-')), f = await fixture(directory)
  let stream
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant')
    stream = await changes(f.web, [session.id]); await stream.next()
    const run = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Stream', idempotencyKey: 'stream' })
    f.llm.calls[0].input.onEvent({ type: 'text-delta', delta: 'Provisional text' })
    let progress
    for (let count = 0; count < 10; count++) { const event = await stream.next(); if (event.event === 'protocol-view') { progress = event.data; break } }
    assert.equal(progress.sessionId, session.id)
    assert.equal(progress.runId, run.id)
    assert.equal(progress.snapshot.status, 'provisional')
    assert.equal(progress.snapshot.viewSchemaVersion, 2)
    assert.match(JSON.stringify(progress.snapshot), /Provisional text/)
    const liveView = (await request(f.web, 'GET', `/runs/${run.id}/view`)).data
    assert.equal(liveView.viewRevision, progress.snapshot.viewRevision)
    assert.match(JSON.stringify(liveView), /Provisional text/)
    assert.equal((await f.harness.getRun(run.id)).output, undefined)
    f.llm.calls[0].result.resolve('Authoritative final text'); f.llm.calls[0].done.resolve()
    assert.equal((await f.harness.waitRun(run.id)).output, 'Authoritative final text')
    const history = (await request(f.web, 'GET', `/runs/${run.id}/events`)).data
    assert.doesNotMatch(JSON.stringify(history), /Provisional text/)
    const finalView = (await request(f.web, 'GET', `/runs/${run.id}/view`)).data
    assert.equal(finalView.status, 'committed')
    assert.equal(finalView.viewSchemaVersion, 2)
    assert.equal(finalView.exchanges[0].blocks[0].type, 'chat.content')
    assert.equal(finalView.exchanges[0].nativeState.finishReason, 'stop')
    assert.match(JSON.stringify(finalView), /Authoritative final text/)
  } finally {
    await stream?.close()
    for (const call of f.llm.calls) { call.result.resolve('Cleanup'); call.done.resolve() }
    await f.close(); rmSync(directory, { recursive: true, force: true })
  }
})

test('harness server HTTP imports immutable images, serves scoped content and validates small Run image references', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-images-')), f = await fixture(directory)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant')
    const other = await f.harness.createSession(f.project.id, 'assistant')
    const bytes = await sharp({ create: { width: 2, height: 3, channels: 3, background: '#aabbcc' } }).png().toBuffer()
    const url = `${f.web.url}/api/v1/sessions/${session.id}/images`
    const imported = await fetch(url, { method: 'POST', headers: { Origin: f.web.url, 'Content-Type': 'application/octet-stream' }, body: bytes })
    assert.equal(imported.status, 201)
    const image = await imported.json()
    assert.deepEqual([image.width, image.height, image.mediaType, image.byteLength], [2, 3, 'image/png', bytes.length])
    assert.equal(image.sha256.length, 64)
    assert.ok(image.expiresAt)
    assert.doesNotMatch(JSON.stringify(image), /directory|path|base64/)
    const content = await fetch(`${url}/${image.assetId}/content`)
    assert.equal(content.status, 200)
    assert.equal(content.headers.get('content-type'), 'image/png')
    assert.equal(content.headers.get('x-content-type-options'), 'nosniff')
    assert.deepEqual(Buffer.from(await content.arrayBuffer()), bytes)
    const foreign = await fetch(`${f.web.url}/api/v1/sessions/${other.id}/images/${image.assetId}/content`)
    assert.equal(foreign.status, 404)
    assert.equal((await fetch(`${url}/${image.assetId}/content`, { headers: { Origin: 'https://foreign.invalid' } })).status, 403)
    assert.equal((await fetch(url, { method: 'POST', headers: { Origin: 'https://foreign.invalid', 'Content-Type': 'image/png' }, body: bytes })).status, 403)
    const renewal = await request(f.web, 'POST', `/sessions/${session.id}/images/renew`, { assetIds: [image.assetId, 'missing'] })
    assert.equal(renewal.response.status, 200)
    assert.deepEqual(renewal.data.invalid, ['missing'])
    assert.equal(renewal.data.valid[0].assetId, image.assetId)
    for (const images of [[{ assetId: image.assetId, url: 'https://outside.invalid/image' }], [{ url: 'data:image/png;base64,x' }], new Array(9).fill({ assetId: image.assetId })]) {
      const result = await request(f.web, 'POST', `/sessions/${session.id}/runs`, { input: '', parentNodeId: null, idempotencyKey: 'invalid-images', images })
      assert.equal(result.response.status, 400)
    }
    const invalid = await fetch(url, { method: 'POST', headers: { Origin: f.web.url, 'Content-Type': 'application/octet-stream' }, body: Buffer.from('not an image') })
    assert.equal(invalid.status, 400)
    await f.harness.archiveSession(session.id)
    const archivedContent = await fetch(`${url}/${image.assetId}/content`)
    assert.deepEqual(Buffer.from(await archivedContent.arrayBuffer()), bytes)
    const blockedUpload = await fetch(url, { method: 'POST', headers: { Origin: f.web.url, 'Content-Type': 'application/octet-stream' }, body: bytes })
    assert.equal(blockedUpload.status, 409)
    assert.equal((await blockedUpload.json()).error.code, 'session-archived')
    assert.equal((await request(f.web, 'POST', `/sessions/${session.id}/images/renew`, { assetIds: [image.assetId] })).data.valid[0].assetId, image.assetId)
    for (const path of ['/applications/harness/web/image-client.js', '/applications/harness/core/image/limits.js', '/applications/harness/core/image/port.js']) assert.equal((await fetch(`${f.assets.url}${path}`)).status, 200)
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('harness server HTTP waits for image call exit after result and on request cancellation before closing', async () => {
  const result = deferred(), done = deferred(), started = deferred(), cancelled = deferred()
  const image = { assetId: 'asset', sha256: 'a'.repeat(64), mediaType: 'image/png', byteLength: 1, width: 1, height: 1 }
  const server = await startHarnessServerHttp({ importImage(_session, bytes, signal) {
    void (async () => { for await (const _chunk of bytes) {} started.resolve() })()
    return { result: result.promise, done: done.promise, cancel: reason => cancelled.resolve(reason) }
  } })
  let received = false, closed = false
  const abort = new AbortController()
  const upload = fetch(`${server.url}/api/v1/sessions/s/images`, { method: 'POST', headers: { Origin: server.url, 'Content-Type': 'application/octet-stream' }, body: 'x', signal: abort.signal }).then(value => { received = true; return value }, () => undefined)
  try {
    await started.promise; result.resolve(image)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(received, false, 'HTTP success must wait for actual resource exit')
    abort.abort(); await cancelled.promise
    const close = server.close().then(() => { closed = true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(closed, false)
    done.resolve(); await close; await upload
  } finally { done.resolve(); result.resolve(image); await server.close(); await upload }
})

test('a failed image done rejects the HTTP request even when replacement result never settles', async () => {
  let cancellations = 0
  const server = await startHarnessServerHttp({ getImage() {
    return { result: new Promise(() => {}), done: Promise.reject(new Error('untrusted cleanup details')), cancel() { cancellations++ } }
  } })
  try {
    const response = await fetch(`${server.url}/api/v1/sessions/s/images/a/content`)
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), { error: { code: 'asset-cleanup-failed' } })
    assert.ok(cancellations > 0)
  } finally { await server.close() }
})

test('harness server HTTP project references prepare atomically, preserve history and expose safe scoped errors', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-files-'))
  const f = await fixture(directory)
  const { writeFile, unlink } = await import('node:fs/promises')
  try {
    await writeFile(join(directory, '.reference.txt'), 'first\nsecond\n')
    const session = await f.harness.createSession(f.project.id, 'assistant', 'default'), base = `/sessions/${session.id}/project-files`
    const search = await request(f.web, 'GET', `${base}/search?q=reference`)
    assert.equal(search.response.status, 200); assert.ok(search.data.paths.includes('.reference.txt'))
    const tree = await request(f.web, 'POST', `${base}/tree/open`, { path: '' })
    assert.equal(tree.response.status, 200); assert.ok(tree.data.entries.some(entry => entry.path === '.reference.txt' && entry.kind === 'file'))
    assert.ok(!JSON.stringify(tree.data).includes(directory))
    assert.equal((await request(f.web, 'POST', `${base}/tree/close`, { cursorId: tree.data.cursorId })).response.status, 200)
    assert.equal((await request(f.web, 'POST', `${base}/tree/open`, { path: '../escape' })).response.status, 400)
    assert.equal((await request(f.web, 'POST', `${base}/tree/open`, { path: '', owner: 'client-supplied' })).response.status, 400)
    const preview = await request(f.web, 'POST', `${base}/preview`, { path: '.reference.txt', range: { start: 2, end: 2 } })
    assert.equal(preview.data.text, 'second\n')
    const prepared = await request(f.web, 'POST', `${base}/prepare`, { preparationKey: 'key', selections: [{ kind: 'project-file', path: '.reference.txt' }] })
    assert.equal(prepared.response.status, 200); const ref = prepared.data[0]
    await unlink(join(directory, '.reference.txt'))
    assert.equal((await request(f.web, 'POST', `${base}/prepare`, { preparationKey: 'key', selections: [{ kind: 'project-file', path: '.reference.txt' }] })).data[0].snapshotId, ref.snapshotId)
    const submitted = await request(f.web, 'POST', `/sessions/${session.id}/runs`, { input: '', parentNodeId: null, files: [{ snapshotId: ref.snapshotId }], idempotencyKey: 'run' })
    assert.equal(submitted.response.status, 200)
    assert.equal((await request(f.web, 'GET', `/projects/${f.project.id}/sessions`)).data[0].title, '1 个文件')
    f.llm.calls[0].result.resolve('file answer'); f.llm.calls[0].done.resolve()
    const terminal = await f.harness.waitRun(submitted.data.id)
    assert.equal(terminal.status, 'completed')
    assert.deepEqual(terminal.files.map(value => value.snapshotId), [ref.snapshotId])
    const snapshot = await request(f.web, 'GET', `${base}/snapshots/${ref.snapshotId}`)
    assert.equal(snapshot.data.text, 'first\nsecond\n'); assert.ok(!JSON.stringify(snapshot.data).includes(directory))
    const other = await f.harness.createSession(f.project.id, 'assistant', 'default')
    assert.equal((await request(f.web, 'GET', `/sessions/${other.id}/project-files/snapshots/${ref.snapshotId}`)).response.status, 404)
    const invalid = await request(f.web, 'POST', `${base}/prepare`, { preparationKey: 'bad', selections: [{ kind: 'project-file', path: 'missing.txt' }] })
    assert.deepEqual(invalid.data, { error: { code: 'file-missing', fileIndex: 0 } })
    assert.equal((await request(f.web, 'POST', `${base}/preview`, { path: '../escape' })).response.status, 400)
    const response = await fetch(`${f.web.url}/api/v1${base}/snapshots/${ref.snapshotId}`, { headers: { Origin: 'https://different.invalid' } })
    assert.equal(response.status, 403)
    await f.harness.archiveSession(session.id)
    assert.equal((await request(f.web, 'GET', `${base}/snapshots/${ref.snapshotId}`)).data.text, 'first\nsecond\n')
    assert.equal((await request(f.web, 'POST', `${base}/prepare`, { preparationKey: 'after-archive', selections: [{ kind: 'snapshot', snapshotId: ref.snapshotId }] })).data.error.code, 'session-archived')
    assert.equal((await request(f.web, 'POST', `${base}/renew`, { snapshotIds: [ref.snapshotId] })).response.status, 200)
    for (const asset of ['/applications/harness/web/draft-client.js', '/applications/harness/web/file-client.js', '/applications/harness/web/file-view.js',
      '/applications/harness/web/sidebar-layout.js', '/applications/harness/web/sidebar-client.js', '/applications/harness/web/file-sidebar.js',
      '/applications/harness/web/file-tree-client.js', '/applications/harness/core/project-files/domain.js']) assert.equal((await fetch(`${f.assets.url}${asset}`)).status, 200)
    for (const internal of ['tree-browser.js', 'tree-access.js']) assert.equal((await fetch(`${f.assets.url}/applications/harness/core/project-files/${internal}`)).status, 404)
  } finally { for (const call of f.llm.calls) { call.result.resolve('cleanup'); call.done.resolve() } await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('harness server HTTP legacy Sessions browse and preview project files while preparation keeps the typed read-only boundary', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-legacy-files-')), f = await fixture(directory)
  const { writeFile, mkdir } = await import('node:fs/promises')
  try {
    const legacyId = 'legacy-file-browser'
    await f.root.get('local-storage').transaction(tx => tx.execute(`INSERT INTO harness_sessions
      (id,project_id,agent_id,created_at,history_mode) VALUES (?,?,?,?,?)`, [legacyId, f.project.id, 'assistant', new Date().toISOString(), 'dialogue-v1']))
    await mkdir(join(directory, 'readable'))
    await Promise.all(Array.from({ length: 110 }, (_, index) => writeFile(join(directory, 'readable', `file-${index}.txt`), 'first\nsecond\n')))
    const base = `/sessions/${legacyId}/project-files`
    const first = await request(f.web, 'POST', `${base}/tree/open`, { path: 'readable' })
    assert.equal(first.response.status, 200); assert.ok(first.data.entries.length <= 100); assert.notEqual(first.data.nextPage, null)
    let page = first.data; const paths = page.entries.map(entry => entry.path)
    while (page.nextPage !== null) {
      const next = await request(f.web, 'POST', `${base}/tree/page`, { cursorId: first.data.cursorId, page: page.nextPage })
      assert.equal(next.response.status, 200); assert.ok(next.data.entries.length <= 100)
      page = next.data; paths.push(...page.entries.map(entry => entry.path))
    }
    assert.equal(paths.length, 110); assert.equal(new Set(paths).size, 110)
    const preview = await request(f.web, 'POST', `${base}/preview`, { path: 'readable/file-109.txt', range: { start: 2, end: 2 } })
    assert.equal(preview.response.status, 200); assert.equal(preview.data.text, 'second\n')
    const refused = await request(f.web, 'POST', `${base}/prepare`, { preparationKey: 'legacy', selections: [{ kind: 'project-file', path: 'readable/file-109.txt' }] })
    assert.equal(refused.response.status, 409); assert.deepEqual(refused.data, { error: { code: 'legacy-session-readonly' } })
    await f.harness.archiveSession(legacyId)
    assert.equal((await request(f.web, 'POST', `${base}/tree/open`, { path: 'readable' })).response.status, 200)
    assert.equal((await request(f.web, 'POST', `${base}/preview`, { path: 'readable/file-109.txt' })).response.status, 200)
    assert.equal((await request(f.web, 'GET', `${base}/search?q=file-109`)).data.paths[0], 'readable/file-109.txt')
    assert.equal((await f.harness.getSession(legacyId)).historyMode, 'dialogue-v1')
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('harness server HTTP lists Session titles before history is opened and retains the first failed input', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-titles-'))
  const f = await fixture(directory)
  try {
    const created = await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })
    assert.equal(created.data.title, null)
    const base = `/sessions/${created.data.id}`, title = '无需打开即可 显示名字'
    const first = await request(f.web, 'POST', `${base}/runs`, {
      parentNodeId: null, input: '  无需打开即可\n显示名字  ', idempotencyKey: 'first',
    })
    assert.equal(first.response.status, 200)
    assert.equal((await request(f.web, 'GET', `/projects/${f.project.id}/sessions`)).data[0].title, title)
    f.llm.calls[0].result.reject(new Error('test failure')); f.llm.calls[0].done.resolve()
    assert.equal((await f.harness.waitRun(first.data.id)).status, 'failed')
    assert.equal((await request(f.web, 'GET', base)).data.title, title)
    const next = await request(f.web, 'POST', `${base}/runs`, { parentNodeId: null, input: '新分支', idempotencyKey: 'next' })
    f.llm.calls[1].result.resolve('done'); f.llm.calls[1].done.resolve(); await f.harness.waitRun(next.data.id)
    assert.equal((await request(f.web, 'POST', `${base}/model`, { modelId: 'default' })).data.title, title)
    assert.equal((await request(f.web, 'POST', `${base}/archive`, {})).data.title, title)
    assert.equal((await request(f.web, 'GET', '/sessions/archived')).data[0].title, title)
    assert.equal((await request(f.web, 'POST', `${base}/restore`, {})).data.title, title)
    assert.equal((await request(f.web, 'GET', `/projects/${f.project.id}/sessions`)).data[0].title, title)
  } finally {
    for (const call of f.llm.calls) { call.result.resolve('cleanup'); call.done.resolve() }
    await f.close(); rmSync(directory, { recursive: true, force: true })
  }
})

test('harness server HTTP archive routes enforce read-only state, active conflict, static route precedence and restoration', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-archive-'))
  const f = await fixture(directory)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant')
    const base = `/sessions/${session.id}`
    const run = await f.harness.startRun({ sessionId: session.id, input: 'active', parentNodeId: null, idempotencyKey: 'active' })
    const conflict = await request(f.web, 'POST', `${base}/archive`, {})
    assert.equal(conflict.response.status, 409); assert.equal(conflict.data.error.code, 'session-has-active-runs')
    f.llm.calls[0].result.resolve('done'); f.llm.calls[0].done.resolve(); await f.harness.waitRun(run.id)
    const archived = await request(f.web, 'POST', `${base}/archive`, {})
    assert.equal(archived.response.status, 200); assert.ok(archived.data.archivedAt)
    assert.deepEqual((await request(f.web, 'GET', `/projects/${f.project.id}/sessions`)).data, [])
    assert.deepEqual((await request(f.web, 'GET', '/sessions/archived')).data, [archived.data])
    assert.deepEqual((await request(f.web, 'GET', base)).data, archived.data)
    for (const [path, body] of [[`${base}/model`, { modelId: 'default' }], [`${base}/runs`, { input: 'new', parentNodeId: null, idempotencyKey: 'new' }]]) {
      const rejected = await request(f.web, 'POST', path, body)
      assert.equal(rejected.response.status, 409); assert.equal(rejected.data.error.code, 'session-archived')
    }
    const replay = await request(f.web, 'POST', `${base}/runs`, { input: 'active', parentNodeId: null, idempotencyKey: 'active' })
    assert.equal(replay.data.id, run.id)
    for (const action of ['archive', 'restore']) assert.equal((await request(f.web, 'POST', `/sessions/missing/${action}`, {})).response.status, 404)
    const restored = await request(f.web, 'POST', `${base}/restore`, {})
    assert.equal(restored.response.status, 200); assert.equal(restored.data.archivedAt, null)
    assert.deepEqual((await request(f.web, 'GET', '/sessions/archived')).data, [])
    assert.equal((await request(f.web, 'GET', `/projects/${f.project.id}/sessions`)).data[0].id, session.id)
    assert.equal((await fetch(`${f.assets.url}/applications/harness/web/archive-client.js`)).status, 200)
  } finally {
    for (const call of f.llm.calls) { call.result.resolve('cleanup'); call.done.resolve() }
    await f.close(); rmSync(directory, { recursive: true, force: true })
  }
})

test('unit attachments are listed, attach codes are issued once, and local attachments cannot be revoked over HTTP', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-http-units-')), f = await fixture(directory)
  const call = (method, path, body) => fetch(`${f.web.url}/api/v1/apps/agent${path}`, { method,
    headers: method === 'POST' ? { Origin: f.web.url, 'Content-Type': 'application/json' } : undefined, body: method === 'POST' ? JSON.stringify(body) : undefined })
  try {
    const listed = await call('GET', '/units/attachments')
    assert.equal(listed.status, 200)
    assert.deepEqual((await listed.json()).map(a => [a.attachmentId, a.state, a.origin, a.credential]),
      [['local:computer', 'approved', 'local', 'none'], ['local:models', 'approved', 'local', 'none']])
    const created = await call('POST', '/units/attach-codes', { unitKind: 'computer', scope: { kind: 'computer', projects: ['/work'], tools: 'all' } })
    assert.equal(created.status, 201)
    const { attachment, code } = await created.json()
    assert.equal(attachment.state, 'pending'); assert.equal(attachment.unitId, null); assert.equal(typeof code, 'string')
    assert.ok(!JSON.stringify(await (await call('GET', '/units/attachments')).json()).includes(code), 'listing never returns the code')
    assert.equal((await call('POST', '/units/attach-codes', { unitKind: 'models', scope: { kind: 'computer', projects: 'all', tools: 'all' } })).status, 400)
    assert.equal((await call('POST', '/units/attach-codes', { unitKind: 'computer', scope: { kind: 'computer', projects: 'all', tools: 'all' }, ttlMs: 'soon' })).status, 400)
    assert.equal((await call('POST', '/units/attach-codes', { unitKind: 'computer', scope: { kind: 'computer', projects: 'all', tools: 'all' }, extra: 1 })).status, 400)
    const local = await call('POST', '/units/attachments/local%3Amodels/revoke', {})
    assert.equal(local.status, 409); assert.equal((await local.json()).error.code, 'unit-attachment-local')
    const revoked = await call('POST', `/units/attachments/${encodeURIComponent(attachment.attachmentId)}/revoke`, {})
    assert.equal(revoked.status, 200)
    const revokedBody = await revoked.json()
    assert.equal(revokedBody.state, 'revoked'); assert.equal(revokedBody.epoch, 2)
    const missing = await call('POST', '/units/attachments/missing/revoke', {})
    assert.equal(missing.status, 404); assert.equal((await missing.json()).error.code, 'unit-attachment-missing')
    assert.equal((await fetch(`${f.web.url}/api/v1/units/attachments`)).status, 404, 'new routes have no legacy alias')
  } finally { await f.close(); rmSync(directory, { recursive: true, force: true }) }
})

async function untilValue(read) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const value = await read()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('the expected HTTP state was not reached')
}

test('HTTP offers ask_user only on request and delivers one answer to the waiting call', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-web-question-'))
  const f = await fixture(directory)
  try {
    assert.ok(f.root.get('harness.http').capabilities().includes('user-questions.v1'))
    const created = await request(f.web, 'POST', '/sessions', { projectId: f.project.id, agentId: 'assistant' })
    const path = `/sessions/${created.data.id}/runs`
    const invalidFlag = await request(f.web, 'POST', path, { parentNodeId: null, input: 'Ask', idempotencyKey: 'bad', questions: 'yes' })
    assert.equal(invalidFlag.response.status, 400)
    const run = await request(f.web, 'POST', path, { parentNodeId: null, input: 'Ask me first', idempotencyKey: 'ask', questions: true })
    assert.equal(run.response.status, 200)
    await untilValue(() => f.llm.calls.length === 1)
    assert.ok(f.llm.calls[0].input.tools.some(tool => tool.name === 'ask_user'))
    f.llm.calls[0].result.resolve({ toolCalls: [{ id: 'q1', name: 'ask_user', arguments: { question: 'Ready?', options: ['Yes', 'Not yet'] } }] })
    f.llm.calls[0].done.resolve()
    const answerPath = `/runs/${run.data.id}/questions/q1/answer`
    const started = await untilValue(async () => (await request(f.web, 'GET', `/runs/${run.data.id}/events`)).data
      .find(event => event.kind === 'tool-started' && event.name === 'ask_user'))
    assert.deepEqual(started.arguments, { question: 'Ready?', options: ['Yes', 'Not yet'] })
    assert.equal(started.requestId, 'q1')
    assert.equal((await request(f.web, 'POST', `/runs/${run.data.id}/questions/other/answer`, { answer: 'Yes' })).data.error.code, 'question-not-pending')
    assert.equal((await request(f.web, 'POST', answerPath, { answer: '   ' })).response.status, 400)
    assert.equal((await request(f.web, 'POST', answerPath, { answer: 'Yes', extra: true })).response.status, 400)
    assert.equal((await request(f.web, 'POST', answerPath, { answer: 'Yes' }, 'https://example.invalid')).response.status, 403)
    const answered = await request(f.web, 'POST', answerPath, { answer: 'Yes' })
    assert.equal(answered.response.status, 200)
    assert.deepEqual(answered.data, { requestId: 'q1', answer: 'Yes' })
    await untilValue(() => f.llm.calls.length === 2)
    const feedback = f.llm.calls[1].input.messages.filter(message => message.role === 'tool')
    assert.deepEqual(feedback.map(message => JSON.parse(message.content)), [{ answer: 'Yes' }])
    f.llm.calls[1].result.resolve('Ready.'); f.llm.calls[1].done.resolve()
    assert.equal((await f.harness.waitRun(run.data.id)).status, 'completed')
    const late = await request(f.web, 'POST', answerPath, { answer: 'Yes' })
    assert.equal(late.response.status, 409)
    assert.equal(late.data.error.code, 'question-not-pending')
    const missing = await request(f.web, 'POST', '/runs/missing/questions/q1/answer', { answer: 'Yes' })
    assert.equal(missing.response.status, 404)
    assert.equal(missing.data.error.code, 'run-not-found')

    const plain = await request(f.web, 'POST', path, { parentNodeId: null, input: 'No questions', idempotencyKey: 'plain' })
    await untilValue(() => f.llm.calls.length === 3)
    assert.ok(!f.llm.calls[2].input.tools.some(tool => tool.name === 'ask_user'))
    f.llm.calls[2].result.resolve('Plain.'); f.llm.calls[2].done.resolve()
    assert.equal((await f.harness.waitRun(plain.data.id)).status, 'completed')
  } finally {
    for (const call of f.llm.calls) call.done.resolve()
    await f.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

for (const secondId of ['reused', '../地区/%2F']) test(`HTTP binds each answer to its own operation when the next question uses ${secondId}`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-answer-operation-'))
  const f = await fixture(directory)
  try {
    const session = await f.harness.createSession(f.project.id, 'assistant')
    const run = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Configure', idempotencyKey: 'two', questions: true })
    const path = `/runs/${run.id}`
    const events = async () => (await request(f.web, 'GET', path + '/events')).data
    const ask = async (index, id, question) => {
      const model = await untilValue(() => f.llm.calls[index])
      model.result.resolve({ toolCalls: [{ id, name: 'ask_user', arguments: { question } }] })
      model.done.resolve()
      return untilValue(async () => (await events()).filter(event => event.kind === 'tool-started')[index])
    }
    const first = await ask(0, 'reused', 'Database?')
    const retry = () => request(f.web, 'POST', path + '/questions/reused/answer', { answer: 'SQLite' })
    assert.equal((await retry()).response.status, 200)
    const second = await ask(1, secondId, 'Region?')
    const old = await retry()
    assert.equal(old.response.status, 409)
    assert.equal(old.data.error.code, secondId === 'reused' ? 'question-ambiguous' : 'question-not-pending')
    assert.equal(first.requestId, 'reused')
    assert.equal(second.requestId, secondId)
    assert.ok(first.operationId && second.operationId && first.operationId !== second.operationId)
    const post = body => request(f.web, 'POST', path + '/questions/answer', body)
    for (const operationId of [null, '', '  ', 0, undefined]) {
      assert.equal((await post({ operationId, answer: 'Tokyo' })).response.status, 400)
    }
    assert.equal((await post({ operationId: second.operationId, answer: 'Tokyo', requestId: secondId })).response.status, 400)
    assert.equal((await post({ operationId: 'reused', answer: 'Tokyo' })).response.status, 409)
    const stale = await post({ operationId: first.operationId, answer: 'SQLite' })
    assert.equal(stale.response.status, 200)
    assert.deepEqual(stale.data, { operationId: first.operationId, requestId: 'reused', answer: 'SQLite' })
    assert.equal((await post({ operationId: first.operationId, answer: 'Tokyo' })).data.error.code, 'question-answered')
    assert.equal((await events()).filter(event => event.kind === 'tool-observed').length, 1)
    assert.equal(f.llm.calls.length, 2)
    const answer = await post({ operationId: second.operationId, answer: '  东京  ' })
    assert.equal(answer.response.status, 200)
    assert.deepEqual(answer.data, { operationId: second.operationId, requestId: secondId, answer: '东京' })
    const last = await untilValue(() => f.llm.calls[2])
    assert.deepEqual(last.input.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content)),
      [{ answer: 'SQLite' }, { answer: '东京' }])
    last.result.resolve('Done'); last.done.resolve()
    assert.equal((await f.harness.waitRun(run.id)).status, 'completed')
    const observations = (await events()).filter(event => event.kind === 'tool-observed')
    assert.deepEqual(observations.map(event => [event.operationId, event.requestId, event.result]),
      [[first.operationId, 'reused', { answer: 'SQLite' }], [second.operationId, secondId, { answer: '东京' }]])
    assert.equal((await post({ operationId: second.operationId, answer: '东京' })).data.error.code, 'question-not-pending')
  } finally {
    for (const call of f.llm.calls) { call.result.resolve('cleanup'); call.done.resolve() }
    await f.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
