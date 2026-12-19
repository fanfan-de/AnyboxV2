import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createPrivateRpc } from '@anybox/host/desktop/rpc'
import { ensureLocalTarget, manageLocalServer } from '@anybox/app-harness/cli/managed'
import { applicationBase, createHarnessCliHttp } from '@anybox/app-harness/cli/http'
import { startDesktopClient } from '../dist/entrypoints/desktop-client.js'
import { cliClientProfile, createClientHost } from '../dist/entrypoints/client-main.js'

test('opt-in Web and Desktop clients share CLI sessions and leave the managed instance alive', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'cli-share-'))
  const prior = { ...process.env }
  const io = { env: process.env, signal: AbortSignal.timeout(60000), emit: async () => {} }
  process.env.ANYBOX_HARNESS_CLI_HOME = join(dir, 'service')
  process.env.ANYBOX_HARNESS_CLI_PAIR = '1'
  let desktop, web
  t.after(async () => {
    try {
      await desktop?.close()
      await web?.close()
      await manageLocalServer('stop', { ...io, signal: AbortSignal.timeout(30000) })
      await rm(dir, { recursive: true, force: true })
    } finally {
      for (const key of ['ANYBOX_HARNESS_CLI_HOME', 'ANYBOX_HARNESS_CLI_PAIR']) {
        if (prior[key] === undefined) delete process.env[key]
        else process.env[key] = prior[key]
      }
    }
  })
  const target = await ensureLocalTarget(io)
  const http = createHarnessCliHttp(target, io.signal)
  const project = await http.request(applicationBase + '/projects', { path: dir })
  const session = await http.request(applicationBase + '/sessions', { projectId: project.id, agentId: 'assistant' })
  const transport = 'test-private-transport'
  desktop = await startDesktopClient({ userData: join(dir, 'desktop'), namespace: 'test.share', kind: 'client', transportSecret: transport },
    createPrivateRpc(() => { throw new Error('Must not start a private desktop service') }))
  const profile = await cliClientProfile(join(dir, 'web.sqlite'))
  web = await createClientHost({ ...profile, port: 0 })
  for (const [url, extra] of [[desktop.ready.url, { 'X-Anybox-Desktop-Transport': transport }], [web.url, {}]]) {
    async function request(path, body, headers = {}) {
      const response = await fetch(url + path, { method: body ? 'POST' : 'GET',
        headers: { ...extra, Origin: url, 'Content-Type': 'application/json', ...headers },
        body: body && JSON.stringify(body), signal: io.signal })
      const text = await response.text()
      assert.ok(!text.includes(target.token))
      assert.equal(response.status, 200, text)
      return JSON.parse(text)
    }
    await request('/api/client/v1/products/agent/open', {})
    const pairing = await request('/api/client/v1/local/retry', {})
    assert.equal(pairing.state, 'ready')
    assert.equal(pairing.instanceId, target.instanceId)
    const sessions = await request('/api/connections/' + pairing.connectionId + '/v1/projects/' + project.id + '/sessions', undefined,
      { 'X-Anybox-Product-Id': 'agent', 'X-Anybox-Expected-Instance-Id': pairing.instanceId, 'X-Anybox-Connection-Revision': String(pairing.connectionRevision) })
    assert.equal(sessions[0].id, session.id)
  }
  await desktop.close(); desktop = undefined
  await web.close(); web = undefined
  assert.equal(await http.check(), target.instanceId)
  assert.equal((await readdir(join(dir, 'desktop', 'data'))).includes('client.sqlite'), false)
  assert.equal((await readdir(dir)).includes('web.sqlite'), false)
})

test('desktop --local in the shared profile starts the CLI service without a private execution worker', { skip: process.platform === 'win32', timeout: 60000 }, async t => {
  const { fork } = await import('node:child_process')
  const { once } = await import('node:events')
  const dir = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'cli-desktop-'))
  const env = { ...process.env, ANYBOX_DESKTOP_USER_DATA: join(dir, 'desktop'), ANYBOX_DESKTOP_SMOKE: '0',
    ANYBOX_HARNESS_CLI_PAIR: '1', ANYBOX_HARNESS_CLI_HOME: join(dir, 'managed') }
  const child = fork(new URL('../dist/entrypoints/desktop-main.js', import.meta.url), ['--local'], {
    cwd: dir, execArgv: ['--import', new URL('../../../tests/helpers/desktop-main-preload.mjs', import.meta.url).href],
    env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  let diagnostics = ''
  child.stderr.on('data', data => { diagnostics += data })
  const exit = once(child, 'exit')
  const status = async action => {
    let result
    await manageLocalServer(action, { env, signal: AbortSignal.timeout(30000), emit: async row => { result = row } })
    return result
  }
  t.after(async () => {
    if (child.connected) child.disconnect()
    await exit
    await status('stop')
    await rm(dir, { recursive: true, force: true })
  })
  const [ready] = await Promise.race([once(child, 'message'), exit.then(() => [undefined])])
  assert.equal(ready?.type, 'ready', diagnostics)
  assert.deepEqual(ready.services.map(item => item.kind), ['client'])
  const server = await status('status')
  assert.equal(server.status, 'running')
  child.send('test-quit')
  assert.equal((await exit)[0], 0, diagnostics)
  assert.deepEqual(await status('status'), server)
})
