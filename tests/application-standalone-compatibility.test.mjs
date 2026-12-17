import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createExecutionHost } from '../packages/host/dist/execution.js'
import { harnessServerApplication } from '../packages/app-harness/dist/registration.js'
import { parseHarnessServerConfig } from '../packages/app-harness/dist/server-config.js'
import { createStandaloneHarnessServer } from '../packages/app-harness/dist/server.js'

test('Anybox and standalone applications reopen the same data, identity and tokens without a second database owner', { timeout: 30_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-standalone-compatibility-'))
  const projectPath = join(directory, 'project'); await mkdir(projectPath)
  const env = { ANYBOX_HARNESS_DATABASE: join(directory, 'harness.sqlite'), ANYBOX_MODELS_DATABASE: join(directory, 'models.sqlite') }
  const config = parseHarnessServerConfig(env)
  const secrets = new Map(), models = { catalogAutoRefresh: false,
    openEntry(namespace, id) { const key = `${namespace}:${id}`; return {
      getPassword: async () => secrets.get(key), setPassword: async value => { secrets.set(key, value) }, deleteCredential: async () => secrets.delete(key),
    } },
  }
  const applications = [harnessServerApplication(config, { models })]
  let host, harness
  t.after(async () => { try { await Promise.all([host?.close(), harness?.close()]) } finally { await rm(directory, { recursive: true, force: true }) } })
  const startHost = async () => {
    const current = await createExecutionHost({ databasePath: config.harnessDatabasePath, applications })
    await current.ready
    await current.products.open('agent')
    return current
  }
  const targets = root => root.get('local-storage').read(reader => reader.all('SELECT id,desired_enabled FROM app_product_targets ORDER BY id'))
  const call = async (server, token, path) => {
    const response = await fetch(server.url + path, { headers: { authorization: `Bearer ${token}`, 'x-anybox-instance-id': server.instance.instanceId } })
    return { status: response.status, data: await response.json() }
  }

  host = await startHost()
  const issued = await host.root.get('host.access').issueManaged('desktop-compatibility', 'Old device')
  const instanceId = host.instance.instanceId
  const project = await host.root.get('harness.projects').openProject(projectPath)
  const session = await host.root.get('harness.sessions').createSession(project.id, 'assistant')
  const savedTargets = await targets(host.root)
  await host.close(); host = undefined

  harness = await createStandaloneHarnessServer(config, { models })
  assert.equal(harness.instance.instanceId, instanceId)
  assert.equal(harness.access.authenticate(`Bearer ${issued.token}`), issued.record.id)
  await harness.access.reconcileManaged('desktop-compatibility', issued.token)
  assert.equal((await call(harness, issued.token, `/api/v1/apps/agent/sessions/${session.id}`)).data.id, session.id)
  assert.equal((await call(harness, issued.token, '/api/v1/projects')).status, 200, 'existing Harness aliases remain available')
  assert.equal((await call(harness, issued.token, '/api/v1/products')).status, 404, 'standalone serves no Anybox management API')
  assert.deepEqual(await targets(harness.root), savedTargets, 'standalone does not restore or change Anybox targets')
  await assert.rejects(createStandaloneHarnessServer(config, { models }), 'a second standalone server cannot open the owned file')
  await assert.rejects(createExecutionHost({ databasePath: config.harnessDatabasePath, applications: [] }), 'Anybox cannot open the owned file')
  const standaloneSession = await harness.api.createSession(project.id, 'assistant')
  const newToken = await harness.access.issue('Standalone device')
  await harness.close(); harness = undefined

  host = await startHost()
  assert.equal(host.instance.instanceId, instanceId)
  assert.equal(host.root.get('host.access').authenticate(`Bearer ${newToken.token}`), newToken.record.id)
  assert.equal((await host.root.get('harness.sessions').getSession(standaloneSession.id)).id, standaloneSession.id)
  assert.deepEqual(await targets(host.root), savedTargets)
  await host.close(); host = undefined
  const bytes = await readFile(config.harnessDatabasePath)
  for (const token of [issued.token, newToken.token]) assert.equal(bytes.includes(Buffer.from(token.split('.')[1])), false, 'only digests enter the business file')
})
