import assert from 'node:assert/strict'
import { installCliVault } from './cli-vault.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runApplicationCli } from '@anybox/application-api/cli'
import { harnessCliRegistration } from '../dist/cli/registration.js'
import { createStandaloneHarnessServer } from '../dist/server.js'
import { parseHarnessServerConfig } from '../dist/server-config.js'
import { seedHarnessModel } from '../../../tests/helpers/configured-models.mjs'

export async function fixture(t, model, releaseModel = () => {}) {
  installCliVault(t)
  const directory = await mkdtemp(join(tmpdir(), 'anybox-cli-server-'))
  let server
  t.after(async () => { releaseModel(); try { await server?.close() } finally { await rm(directory, { recursive: true, force: true }) } })
  const secrets = new Map()
  const config = parseHarnessServerConfig({ ANYBOX_HARNESS_DATABASE: join(directory, 'harness.sqlite'), ANYBOX_MODELS_DATABASE: join(directory, 'models.sqlite') })
  server = await createStandaloneHarnessServer(config, { projectDirectoryHome: directory, models: {
    catalogAutoRefresh: false, catalogFetch: async () => { throw new Error('Network forbidden in CLI tests') },
    fetch: model,
    openEntry(namespace, id) { const key = namespace + ':' + id; return {
      getPassword: async () => secrets.get(key), setPassword: async value => { secrets.set(key, value) }, deleteCredential: async () => secrets.delete(key),
    } },
  } })
  const configuration = await seedHarnessModel(server.root.get('models.settings'), { baseUrl: 'http://127.0.0.1:9', apiKey: 'fake-model-key' })
  await server.api.setSessionDefaults('assistant', configuration.id, 0)
  await server.api.setAgentTools('assistant', { toolIds: [], expectedRevision: 0 })
  const issued = await server.access.issue('CLI test')
  const request = async (path, body) => {
    const response = await fetch(server.url + '/api/v1/apps/agent' + path, { method: body ? 'POST' : 'GET', headers: {
      Authorization: `Bearer ${issued.token}`, 'X-Anybox-Instance-Id': server.instance.instanceId, 'Content-Type': 'application/json',
    }, ...(body ? { body: JSON.stringify(body) } : {}) })
    assert.equal(response.status, 200); return response.json()
  }
  const project = await request('/projects', { path: directory })
  const call = async (args, input = '', signal = new AbortController().signal) => {
    let stdout = '', stderr = ''
    const code = await runApplicationCli(['harness', ...args, '--json'], [harnessCliRegistration], {
      stdin: (async function* () { yield input })(), stdout: async text => { stdout += text }, stderr: async text => { stderr += text },
      cwd: directory, env: { ANYBOX_HARNESS_CLI_CONFIG: join(directory, 'cli', 'targets.json') }, signal,
    }, { version: 'test' })
    assert.ok(!(stdout + stderr).includes(issued.token))
    return { code, stdout, stderr, rows: stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
  }
  assert.equal((await call(['target', 'add', 'test', '--endpoint', server.url, '--token-stdin'], issued.token + '\n')).code, 0)
  return { server, project, call, issued, request, directory }
}
export const successfulModel = async () => new Response('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"CLI answer"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
