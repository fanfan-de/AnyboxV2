import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unknownCapabilities } from '@anybox/models'
import { seedTestModel } from './helpers/configured-models.mjs'
import { connectLocalComputerWorker } from '../packages/app-harness/dist/core/computer/worker-client.js'
import sharp from 'sharp'
import { createSystemKeyringStore } from '@anybox/api-key-manager'
import { createHarnessServer } from '../packages/distribution/dist/entrypoints/harness-server-main.js'
import { parseHarnessServerConfig } from '../packages/app-harness/dist/server-config.js'
import { createClientHost } from '../packages/distribution/dist/entrypoints/client-main.js'

test('real deployment platform: native credentials, headless host, Bash, image bytes and clean shutdown', { skip: process.env.ANYBOX_DEPLOYMENT_TESTS !== '1' }, async t => {
  assert.ok(['darwin', 'linux'].includes(process.platform), 'execution hosts support macOS/Linux')
  const dir = await mkdtemp(join(tmpdir(), 'anybox-platform-')), namespace = `anybox.platform.${randomUUID()}`
  const vault = createSystemKeyringStore({ namespace }), id = randomUUID()
  const worker = connectLocalComputerWorker({ directory: join(dir, 'harness.sqlite.computer-worker'), autoStart: false })
  let h, c, output
  // Only the model is simulated. Exercise tool dispatch through a real Run and the independent worker.
  async function modelResponse(_url, init) {
    const { messages } = JSON.parse(init.body)
    const tool = messages.find(message => message.role === 'tool')
    if (tool) output = tool.content
    const message = tool ? { role: 'assistant', content: 'done' } : { role: 'assistant', content: '', tool_calls: [
      { id: 'platform-command', type: 'function', function: { name: 'exec_command', arguments: JSON.stringify({ cmd: "printf '%s-%s' platform ok", login: false }) } },
    ] }
    return Response.json({ choices: [{ index: 0, message, finish_reason: tool ? 'stop' : 'tool_calls' }] })
  }
  t.after(async () => {
    if (!c) return
    try {
      for (const connection of await c.root.get('client.connections').list()) await c.root.get('client.connections').remove(connection.id, connection.revision)
    } finally { await c.close() }
  })
  t.after(() => h?.close())
  t.after(async () => {
    try { if ((await worker.status()).state === 'running') await worker.shutdown() }
    finally { await worker.closeObserver() }
  })
  t.after(async () => { try { await vault.delete(id) } finally { await vault.close() } })
  t.after(() => rm(dir, { recursive: true, force: true }))

  await vault.write(id, 'test-only-value'); assert.equal(await vault.read(id), 'test-only-value')
  const config = parseHarnessServerConfig({ ANYBOX_WEB_PORT: '0', ANYBOX_HARNESS_DATABASE: join(dir, 'harness.sqlite'), ANYBOX_MODELS_DATABASE: join(dir, 'models.sqlite'), ANYBOX_MODELS_NAMESPACE: namespace })
  h = await createHarnessServer(config, { models: { catalogAutoRefresh: false, fetch: modelResponse } })
  const issued = await h.root.get('host.access').issue('platform client')
  c = await createClientHost({ path: join(dir, 'client.sqlite'), namespace: namespace + '.client' })
  await c.products.open('agent'); await h.products.open('agent')
  const connection = await c.root.get('client.connections').save({ name: 'platform', endpoint: h.url, token: issued.token })
  assert.equal((await c.root.get('client.connections').check(connection.id)).instanceId, h.instance.instanceId)
  const settings = h.root.get('models.settings')
  const provider = await settings.createProvider({ id: 'offline', name: 'Offline', connectionHints: { protocolIds: ['chat-completions'] } })
  const configured = await settings.createProviderSettings({ providerId: provider.id, name: 'Local test', enabled: true,
    protocolId: 'chat-completions', baseUrl: 'https://model.invalid/v1', auth: 'none', timeoutMs: 15_000 })
  const model = await seedTestModel(settings, configured, { id: 'offline',
    capabilities: { ...unknownCapabilities(), tools: { support: 'supported' }, streaming: { support: 'unsupported' } } })
  const project = await h.api.openProject(dir), session = await h.api.createSession(project.id, 'assistant', model.runtimeModelId)
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer()
  const response = await fetch(`${c.url}/api/connections/${connection.id}/v1/sessions/${session.id}/images`, { method: 'POST', headers: { Origin: c.url, 'Content-Type': 'image/png' }, body: bytes })
  assert.equal(response.status, 201)
  const image = await response.json()
  const downloaded = await fetch(`${c.url}/api/connections/${connection.id}/v1/sessions/${session.id}/images/${image.assetId}/content`)
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes)
  const run = await h.api.startRun({ sessionId: session.id, parentNodeId: null, input: 'Test Bash', idempotencyKey: 'platform' })
  assert.equal((await h.api.waitRun(run.id)).status, 'completed')
  assert.match(output, /platform-ok/)
  assert.equal((await worker.status()).state, 'running')
  await c.root.get('client.connections').remove(connection.id, connection.revision)
})
