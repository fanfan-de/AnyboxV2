// Copied into an isolated installation; imports only Anybox Harness public package entries.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

for (const name of ['@anybox/host', '@anybox/distribution', '@anybox/app-personal-agent']) {
  assert.throws(() => import.meta.resolve(name), { code: 'ERR_MODULE_NOT_FOUND' })
}
const projectPath = resolve('project'); await mkdir(projectPath, { recursive: true })
let server, access
try {
  const { createStandaloneHarnessServer } = await import('@anybox/app-harness/server')
  const { parseHarnessServerConfig } = await import('@anybox/app-harness/server-config')
  const secrets = new Map()
  server = await createStandaloneHarnessServer(parseHarnessServerConfig({ ANYBOX_HARNESS_DATABASE: './business.sqlite', ANYBOX_MODELS_DATABASE: './models.sqlite' }), {
    models: { catalogAutoRefresh: false,
      openEntry(namespace, id) { const key = `${namespace}:${id}`; return {
        getPassword: async () => secrets.get(key), setPassword: async value => { secrets.set(key, value) }, deleteCredential: async () => secrets.delete(key),
      } },
      async fetch(_url, init) {
        if (String(init.body).includes('fixture-hold')) {
          if (!init.signal.aborted) await new Promise(resolve => init.signal.addEventListener('abort', resolve, { once: true }))
          await new Promise(resolve => setTimeout(resolve, 25))
          throw new DOMException('Fixture cancelled', 'AbortError')
        }
        return new Response('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"Isolated answer"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
      },
    },
  })
  const settings = server.root.get('models.settings')
  const provider = await settings.createProvider({ name: 'Isolated test provider', connectionHints: { baseUrl: 'https://model.invalid/v1', protocolIds: ['chat-completions'] } })
  await settings.createModel({ providerId: provider.id, remoteModelId: 'isolated-model', name: 'Isolated test model',
    capabilities: { streaming: { support: 'supported' }, tools: { support: 'unsupported' }, imageInput: { support: 'unknown' }, reasoning: { support: 'unknown' } },
    controls: { temperature: 'unknown' }, modalities: { input: ['text'], output: ['text'] }, limits: {}, connectionHints: { protocolIds: ['chat-completions'] } })
  const connection = await settings.createProviderSettings({ providerId: provider.id, name: 'Isolated test connection', enabled: true,
    protocolId: 'chat-completions', baseUrl: 'https://model.invalid/v1', auth: 'api-key', apiKey: 'isolated-fixture-key', timeoutMs: 30_000 })
  await server.api.setSessionDefaults('assistant', settings.modelSettings(connection.id)[0].runtimeModelId, 0)
  await server.api.setAgentTools('assistant', { toolIds: [], expectedRevision: 0 })
  access = server.access
  assert.equal(server.root.get('app.activity'), undefined)
  assert.equal(server.root.get('app.products'), undefined)
  const { token } = await access.issue('Isolated device')
  process.send({ type: 'ready', url: server.url, instanceId: server.instance.instanceId, token, projectPath })
  const stop = () => {
    process.off('SIGINT', stop); process.off('SIGTERM', stop)
    void server.close().then(() => { process.send({ type: 'closed' }); process.disconnect() }, error => { console.error(error); process.exitCode = 1; process.disconnect() })
  }
  process.once('SIGINT', stop); process.once('SIGTERM', stop)
  if (process.platform === 'win32') process.on('message', message => { if (message === 'test-stop') stop() })
} catch (error) {
  console.error(error); await server?.close(); process.exitCode = 1
  if (process.connected) process.disconnect()
}
