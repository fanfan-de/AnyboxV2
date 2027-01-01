// Exercises the public client HTTP routes of real, freshly signed release archives.
// All paths, keys, projects, model responses and worker state are disposable.
import { execFile, fork } from 'node:child_process'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { mkdtemp, writeFile, rm, mkdir, symlink, stat, readFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildApplicationArchive, stageMinimalHost } from '../../scripts/application-artifacts.mjs'
import { startManagedApplicationHost } from '../../packages/host/dist/package-management/managed-process.js'
import { serviceDirectory } from '../../packages/host/dist/package-management/service.js'
import { managedInstaller } from '../../packages/host/tests/helpers/managed-install.mjs'
import { connectLocalComputerWorker } from '../../packages/app-harness/dist/core/computer/worker-client.js'

const modes = process.argv.slice(2)
const release = modes[0] === '--deb' && modes.length === 3 ? { deb: resolve(modes[1]), harness: resolve(modes[2]) } : undefined
if (!release && (modes.length > 1 || modes.some(mode => !['--migrate', '--electron', '--remote', '--bundled', '--headless'].includes(mode)))) throw new Error('Choose one smoke mode')
if (modes.includes('--remote') && !process.env.ANYBOX_TEST_PRIVATE_BUS) {
  const { runWithPrivateVault } = await import('./private-vault.mjs')
  await runWithPrivateVault(process.argv.slice(1))
  process.exit(0)
}

const root = fileURLToPath(new URL('../../', import.meta.url))
const dir = await mkdtemp(join(tmpdir(), 'anybox-installed-'))
const keys = generateKeyPairSync('ed25519')
const headless = process.argv.includes('--headless')
const migration = process.argv.includes('--migrate')
const bundled = !!release || process.argv.includes('--bundled')
const desktop = bundled || process.argv.includes('--electron')
const remote = process.argv.includes('--remote')
if (remote) assert.ok(process.env.HOME?.startsWith('/tmp/anybox-vault-test.') && process.env.DBUS_SESSION_BUS_ADDRESS &&
  process.env.ANYBOX_TEST_PRIVATE_BUS === process.env.HOME, 'Use an isolated test Secret Service session')
let pauseResponse
const profile = join(dir, 'desktop')
const options = { path: join(profile, 'data', 'client.sqlite'), packageDirectory: join(profile, 'applications'), trustPolicyPath: join(dir, 'trust.json') }
async function exerciseDesktop(archive) {
  const staged = join(dir, 'host'), run = promisify(execFile)
  if (!release) await stageMinimalHost(root, staged)
  await writeFile(join(dir, 'harness.anybox-app'), archive)
  const { PATH, DISPLAY, WAYLAND_DISPLAY, XDG_RUNTIME_DIR, XAUTHORITY } = process.env
  const env = { PATH: bundled ? '' : PATH, HOME: dir, DISPLAY, WAYLAND_DISPLAY, XDG_RUNTIME_DIR, XAUTHORITY,
    ANYBOX_DESKTOP_USER_DATA: profile, ANYBOX_APPLICATION_TRUST: options.trustPolicyPath }
  const driver = new URL('./installed-harness-electron.mjs', import.meta.url)
  let executable, args
  if (bundled) {
    delete env.ANYBOX_APPLICATION_TRUST
    const distribution = release ? join(dir, 'extract/opt/anybox-host') : join(dir, 'linux')
    if (release) await run('dpkg-deb', ['--extract', release.deb, join(dir, 'extract')])
    else {
      const { stageNodeRuntime, stageLinuxDesktop, stageHostTrust } = await import('../../scripts/portable-host.mjs')
      await stageNodeRuntime(staged)
      await stageHostTrust(staged, options.trustPolicyPath)
      await stageLinuxDesktop(root, staged, distribution)
    }
    assert.match((await run(join(distribution, 'resources/host/anybox'), ['--help'], { cwd: dir, env })).stdout, /anybox-host/)
    // Test-only substitution on machines where Chromium requires an installed
    // system sandbox helper. The release builder never alters host permissions.
    const helper = process.env.ANYBOX_TEST_CHROME_SANDBOX
    if (helper) {
      const info = await stat(helper)
      assert.ok(helper.startsWith('/') && info.isFile() && info.uid === 0 && (info.mode & 0o7777) === 0o4755)
      const target = join(distribution, 'chrome-sandbox')
      await rm(target)
      await symlink(helper, target)
    }
    executable = join(distribution, 'Anybox')
    args = []
    const cold = join(dir, 'cold')
    await run(executable, ['--host-smoke'], { cwd: dir, timeout: 60_000, env: { ...env, ANYBOX_DESKTOP_USER_DATA: cold } })
    const report = JSON.parse(await readFile(join(cold, 'host-smoke-report.json'), 'utf8'))
    assert.ok(report.passed && !report.applications.length)
    // Only the disposable test copy gains the main-process UI driver.
    const entry = join(distribution, 'resources/host/desktop.mjs')
    await writeFile(entry, "import " + JSON.stringify(driver.href) + "\n" + await readFile(entry, 'utf8'))
  } else {
    executable = (await import('electron')).default
    env.ANYBOX_DEVELOPMENT_NODE_EXECUTABLE = process.execPath
    const script = join(dir, 'desktop-test.mjs')
    await writeFile(script, "import " + JSON.stringify(driver.href) + "\nimport './host/desktop.mjs'\n")
    args = [script]
  }
  const { stdout, stderr } = await run(executable, args, { cwd: dir, timeout: 180_000, env })
  for (const stage of ['archive-installed', 'remote-form-ready', 'local-workspace-ready', 'directory-chooser-ready', 'independent-worker-ready']) {
    assert.ok(stdout.includes(stage), stage + ' failed. ' + stderr.slice(-1200))
  }
  assert.equal((await worker.status()).state, 'running')
  console.log('Verified the remote form, local workspace and independent Computer surviving Electron shutdown' + (bundled ? ' with bundled Node and no executable search path' : ''))
}
const policy = {
  schemaVersion: 1,
  publishers: [{ publisher: 'anybox', keyId: 'fixture', publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), appIds: ['agent', 'personal-agent'] }],
  applications: { agent: {
    assetPrefixes: ['/applications/harness/', '/apps/agent/'], webLegacyRoutes: ['#/harness/', '#/products/agent', '#/projects/'],
    routePrefixes: ['/api/client/v1/connections', '/api/client/v1/local', '/api/connections', ...['models', 'prompts', 'tools', 'agents', 'projects', 'sessions', 'runs', 'changes'].map(name => '/api/v1/' + name)],
  }, 'personal-agent': { routePrefixes: [] } },
}
let host
let nonce = randomUUID()
let toolRead = false, requests = 0
const model = createServer(async (request, response) => {
  try {
    assert.equal(request.method, 'POST')
    assert.equal(request.url, '/chat/completions')
    assert.equal(request.headers.authorization, undefined)
    let text = ''
    for await (const part of request) text += part
    const body = JSON.parse(text)
    assert.ok(++requests <= 4)
    assert.ok(body.tools.some(tool => tool.function.name === 'read_file'))
    const result = body.messages.find(message => message.role === 'tool')
    if (result) toolRead = JSON.stringify(result).includes(nonce)
    const message = result ? { role: 'assistant', content: toolRead ? 'verified ' + nonce : 'unavailable' } : {
      role: 'assistant', content: '', tool_calls: [{ id: 'read-test', type: 'function',
        function: { name: 'read_file', arguments: JSON.stringify({ file_path: 'proof.txt' }) } }],
    }
    if (pauseResponse && result) { pauseResponse.entered.resolve(); await pauseResponse.resume.promise }
    const finish_reason = result ? 'stop' : 'tool_calls'
    const choice = fields => JSON.stringify({ choices: [{ index: 0, ...fields }] })
    if (body.stream) {
      if (message.tool_calls) message.tool_calls[0].index = 0
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write('data: ' + choice({ delta: message, finish_reason: null }) + '\n\n')
      response.end('data: ' + choice({ delta: {}, finish_reason }) + '\n\ndata: [DONE]\n\n')
    } else {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(choice({ message, finish_reason }))
    }
  } catch { response.writeHead(400); response.end() }
})

async function configureModel(api) {
  const id = 'offline', connectionHints = { protocolIds: ['chat-completions'] }
  const capabilities = { tools: { support: 'supported' }, streaming: { support: 'supported' },
    imageInput: { support: 'unsupported' }, reasoning: { support: 'unsupported' } }
  await api('/models/providers', { id, name: id, connectionHints })
  await api('/models/definitions', { providerId: id, id, name: id, remoteModelId: id, capabilities,
    controls: { temperature: 'unknown' }, modalities: { input: ['text'], output: ['text'] }, limits: {}, connectionHints })
  await api('/models/provider-settings', { providerId: id, name: id, enabled: true, protocolId: 'chat-completions',
    baseUrl: 'http://127.0.0.1:' + model.address().port, auth: 'none', timeoutMs: 15_000 })
  return (await api('/models'))[0].id
}
async function exchange({ api, path, headers, apiUrl }, projectId) {
  const modelId = await configureModel(api)
  const session = await api('/sessions', { projectId, agentId: 'assistant', modelId })
  const changes = await fetch((apiUrl ?? host.url + '/api/client/v1' + path) + '/changes?sessionId=' + session.id,
    { headers, signal: AbortSignal.timeout(90_000) })
  assert.ok(changes.ok && changes.headers.get('content-type').startsWith('text/event-stream'))
  const reader = changes.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  async function event(type, id) {
    for (;;) {
      while (!buffer.includes('\n\n')) {
        const { value, done } = await reader.read()
        assert.ok(!done && buffer.length < 2_000_000)
        buffer += value
      }
      const end = buffer.indexOf('\n\n'), frame = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      if (!frame.includes('event: ' + type + '\n')) continue
      if (!id || JSON.parse(/^data: (.+)$/m.exec(frame)[1]).runId === id) return
    }
  }
  try {
    await event('ready')
    const accepted = await api('/sessions/' + session.id + '/runs', { input: 'Read proof.txt', parentNodeId: null, idempotencyKey: randomUUID() })
    await event('run-changed', accepted.id)
    const { done, run } = await api('/runs/' + accepted.id + '/wait?timeoutMs=25000')
    assert.ok(done && run.status === 'completed', JSON.stringify({ done, status: run.status, code: run.error?.code, requests }))
    assert.ok(toolRead && run.output === 'verified ' + nonce, 'Computer result did not reach the offline model')
    assert.equal(requests, 2)
    return session.id
  } finally { await reader.cancel().catch(() => {}) }
}
const worker = connectLocalComputerWorker({ directory: headless ? join(dir, 'server/server-agent/execution.sqlite.computer-worker')
  : migration ? join(profile, 'data', 'harness.sqlite.computer-worker')
  : join(serviceDirectory(options.path, 'agent', 'agent'), 'service.sqlite.computer-worker'), autoStart: false, requestTimeoutMs: 30_000 })
async function local(appId) {
  const { call } = managedInstaller(host), base = '/apps/' + appId
  const status = await call(base + '/local/retry', {})
  assert.equal(status.state, 'ready', status.error?.code)
  const connection = (await call(base + '/connections')).find(item => item.id === status.connectionId)
  assert.equal(connection.instanceId, status.instanceId)
  assert.equal(connection.revision, status.connectionRevision)
  assert.doesNotMatch(JSON.stringify([connection, status, host.state]), /[a-f0-9-]{36}\.[a-zA-Z0-9_-]{43}/)
  const headers = { 'X-Anybox-Expected-Instance-Id': connection.instanceId, 'X-Anybox-Connection-Revision': String(connection.revision), 'X-Anybox-Product-Id': appId }
  const path = base + '/connections/' + connection.id + '/v1'
  const api = (suffix, body) => call(path + suffix, body, { headers: { ...headers, ...(body ? { Origin: host.url, 'Content-Type': 'application/json' } : {}) } })
  assert.equal((await api('/instance')).instanceId, status.instanceId)
  const product = '/products/' + appId
  const previous = await api(product)
  if (previous.state !== 'running') {
    assert.equal(previous.state, 'disabled')
    const result = await api(product + '/open', {})
    assert.equal(result.state, 'running', result.error?.code)
  }
  assert.equal((await api(product)).state, 'running')
  return { connection, api, path, headers }
}

try {
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  await writeFile(options.trustPolicyPath, JSON.stringify(policy))
  const archives = {}
  if (release) archives['app-harness'] = await readFile(release.harness)
  for (const name of release ? [] : desktop || remote || headless ? ['app-harness'] : ['app-harness', 'app-personal-agent']) {
    const artifact = await buildApplicationArchive(root, join(dir, name), name, { privateKey: keys.privateKey, keyId: 'fixture' })
    console.log('Built signed', name, artifact.manifest.version)
    archives[name] = artifact.bytes
  }
  if (headless) {
    const { exerciseHeadless } = await import('./installed-headless.mjs')
    await exerciseHeadless({ root, dir, trust: options.trustPolicyPath, archive: archives['app-harness'], exchange, nonce })
    assert.equal(requests, 2)
  } else if (desktop) await exerciseDesktop(archives['app-harness'])
  else if (migration) await exerciseMigration(archives)
  else {
    // The installed service must browse a disposable home, never the operator's files.
    if (!remote) process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] = dir
    host = await startManagedApplicationHost(options)
    const { call, install, activate } = managedInstaller(host)
    for (const bytes of Object.values(archives)) await install(bytes)
    await activate()
    if (remote) await exerciseRemote(call, archives['app-harness'])
    else await exerciseApplications(call)
  }
} finally {
  model.closeAllConnections()
  model.close()
  try { if ((await worker.status()).state === 'running') await worker.shutdown() } finally {
    await worker.closeObserver()
    await host?.close()
    await rm(dir, { recursive: true, force: true })
  }
}
async function exerciseApplications(call) {
  for (const id of ['agent', 'personal-agent']) {
    assert.equal((await call('/products/' + id + '/open', {})).state, 'running')
    assert.deepEqual(await call('/apps/' + id + '/connections'), [])
    assert.equal((await call('/apps/' + id + '/local')).status.enabled, true)
  }
  assert.deepEqual(host.state.roles.map(item => item.role), ['client'])
  console.log('Both clients open with no local services')
  const harness = await local('agent')
  assert.equal(host.state.roles.length, 2)
  const personal = await local('personal-agent')
  assert.equal(host.state.roles.length, 3)
  assert.notEqual(harness.connection.instanceId, personal.connection.instanceId)
  console.log('Separate local services ready')
  const project = join(dir, 'workspace')
  await mkdir(project)
  const { capabilities } = await harness.api('/instance')
  assert.ok(capabilities.includes('projects.browse'))
  const browse = '/projects/directories/browse'
  const { browseId, homePath } = await harness.api(browse, { action: 'open' })
  try {
    assert.equal(homePath, dir)
    const page = await harness.api(browse, { action: 'page', browseId, page: 0 })
    assert.equal(page.path, await realpath(dir))
    assert.ok(page.entries.some(entry => entry.kind === 'directory' && entry.name === 'workspace'))
  } finally {
    assert.deepEqual(await harness.api('/projects/directories/close', { browseId }), { ok: true })
  }
  assert.deepEqual(await harness.api('/projects'), [])
  console.log('Verified installed Harness can browse its home without registering a project')
  const created = await harness.api('/projects', { path: project })
  assert.ok(created.id)
  await writeFile(join(project, 'proof.txt'), nonce)
  const sessionId = await exchange(harness, created.id)
  console.log('Verified SSE, offline model and a real Computer file read')
  await host.close()
  host = await startManagedApplicationHost(options)
  assert.deepEqual(host.state.roles.map(item => item.role), ['client'])
  const resumed = await local('agent')
  assert.equal(resumed.connection.instanceId, harness.connection.instanceId)
  assert.equal(resumed.connection.id, harness.connection.id)
  assert.equal((await resumed.api('/projects'))[0].id, created.id)
  const { nodes } = await resumed.api('/sessions/' + sessionId + '/nodes?parentNodeId=root')
  assert.equal(nodes.length, 1)
  assert.equal(nodes[0].output, 'verified ' + nonce)
  assert.equal(requests, 2)
  console.log('Restart preserved connection, instance, project, session and tool result without replay')
  const manager = managedInstaller(host)
  const status = await manager.call('/apps/agent/computer/status')
  assert.equal(status.state, 'running')
  const removal = { kind: 'remove', appIds: ['agent'] }
  await assert.rejects(manager.activate(removal), /version-in-use/)
  assert.equal((await manager.call('/apps/agent/computer/stop', { expectedBootId: status.bootId })).state, 'stopped')
  await manager.activate(removal)
  assert.deepEqual(host.state.roles.map(item => item.role), ['client'])
  console.log('Live Computer blocked removal. Explicit idle stop released its version and uninstall completed')
  await host.close()
}

async function exerciseRemote(call, signedHarness) {
  assert.equal((await call('/products/agent/open', {})).state, 'running')
  const server = await local('agent')
  const peerOptions = { path: join(dir, 'peer.sqlite'), packageDirectory: join(dir, 'peer-apps'), trustPolicyPath: options.trustPolicyPath }
  const control = connectLocalComputerWorker({ directory: join(serviceDirectory(peerOptions.path, 'agent', 'agent'), 'service.sqlite.computer-worker'), autoStart: false, requestTimeoutMs: 30_000 })
  let peer = await startManagedApplicationHost(peerOptions)
  const project = join(dir, 'peer-files')
  await mkdir(project)
  const base = '/apps/agent'
  const { token, record } = await server.api('/access/tokens', { name: 'Temporary remote client' })
  const client = (path, body) => managedInstaller(peer).call(base + path, body)
  try {
    const installer = managedInstaller(peer)
    await installer.install(signedHarness)
    await installer.activate()
    assert.equal((await installer.call('/products/agent/open', {})).state, 'running')
    const connection = await client('/connections', { name: 'Remote', endpoint: server.connection.endpoint, token })
    assert.equal(connection.instanceId, server.connection.instanceId)
    assert.ok(!JSON.stringify(connection).includes(token))
    const api = (suffix, body) => managedInstaller(peer).call(base + '/connections/' + connection.id + '/v1' + suffix, body, { headers: {
      'X-Anybox-Expected-Instance-Id': connection.instanceId, 'X-Anybox-Connection-Revision': String(connection.revision), 'X-Anybox-Product-Id': 'agent',
      ...(body ? { Origin: peer.url, 'Content-Type': 'application/json' } : {}),
    } })
    const modelId = await configureModel(api)
    assert.equal((await client('/computer/status')).state, 'stopped')
    assert.equal((await client('/local')).status.state, 'disabled')
    assert.equal(peer.state.roles.length, 1)
    console.log('Remote connected via isolated system Vault without starting local services')
    async function run(projectId) {
      const session = await api('/sessions', { projectId, agentId: 'assistant', modelId })
      return api('/sessions/' + session.id + '/runs', { input: 'Read proof.txt', parentNodeId: null, idempotencyKey: randomUUID() })
    }
    async function result(id) {
      const { done, run } = await api('/runs/' + id + '/wait?timeoutMs=25000')
      assert.ok(done && run.status === 'completed' && run.output === 'verified ' + nonce, JSON.stringify({ done, status: run.status, code: run.error?.code, requests }))
    }
    const serverFiles = join(dir, 'server-files')
    await mkdir(serverFiles)
    await writeFile(join(serverFiles, 'proof.txt'), nonce)
    const projectOnServer = await api('/projects', { path: serverFiles })
    pauseResponse = { entered: Promise.withResolvers(), resume: Promise.withResolvers() }
    const first = await run(projectOnServer.id)
    await Promise.race([pauseResponse.entered.promise, delay(45_000, undefined, { ref: false }).then(() => assert.fail('Remote model was not reached'))])
    assert.equal((await client('/computer/status')).state, 'stopped')
    assert.equal(peer.state.roles.length, 1)
    assert.equal((await host.inspect()).busy, true)
    await peer.close()
    pauseResponse.resume.resolve(); pauseResponse = undefined
    peer = await startManagedApplicationHost(peerOptions)
    await result(first.id)
    assert.equal(requests, 2)
    console.log('Remote run completed while its client was closed, with no replay on reconnect')
    nonce = randomUUID()
    await writeFile(join(project, 'proof.txt'), nonce)
    const scope = { kind: 'computer', projects: [project], tools: ['read_file'] }
    const { code, attachment } = await api('/units/attach-codes', { unitKind: 'computer', scope })
    assert.equal((await client('/computer/start', {})).state, 'running')
    await client('/computer/attachments', { harnessUrl: connection.endpoint, code, ceiling: scope })
    const attached = attachment.attachmentId
    for (let i = 0; i < 150; i++) {
      const { environments } = await api('/computer-environments')
      if (environments.some(item => item.environmentId === attached && item.connectionState === 'connected')) break
      await delay(100)
    }
    const accessPath = '/agents/assistant/environment-access'
    const { targets, authorization } = await api(accessPath)
    const tool = targets.find(target => target.environmentId === 'computer' && JSON.parse(target.targetId)[0] === attached)?.tools.find(item => item.toolId === 'read_file')
    assert.ok(tool, 'New Computer did not report read_file')
    await api(accessPath + '/grants', { expectedRevision: authorization.revision, requestId: randomUUID(), tools: [...authorization.grants.map(grant => grant.tool), tool] })
    const projectOnPeer = await api('/projects', { path: project, computerAttachmentId: attached })
    assert.equal(projectOnPeer.computerAttachmentId, attached)
    const second = await run(projectOnPeer.id)
    await result(second.id)
    assert.equal(requests, 4)
    assert.equal((await client('/local')).status.state, 'disabled')
    assert.deepEqual(peer.state.roles.map(role => role.role), ['client'])
    await api('/units/attachments/' + attached + '/revoke', {})
    const running = await client('/computer/status')
    assert.equal((await client('/computer/stop', { expectedBootId: running.bootId })).state, 'stopped')
    await client('/connections/' + connection.id + '/delete', { expectedRevision: connection.revision })
    console.log('Remote Agent read a project through the authorized client Computer without a client-side Agent')
  } finally {
    pauseResponse?.resume.resolve()
    await server.api('/access/tokens/' + record.id + '/revoke', {})
    try { if ((await control.status()).state === 'running') await control.shutdown() }
    finally { await control.closeObserver(); await peer.close() }
  }
}

async function legacyDesktop() {
  const { startDesktopClient } = await import('../../packages/distribution/dist/entrypoints/desktop-client.js')
  const { createPrivateRpc } = await import('../../packages/host/dist/desktop/rpc.js')
  const child = fork(new URL('./legacy-desktop-execution.mjs', import.meta.url), [], { env: { PATH: process.env.PATH, HOME: dir } })
  const rpc = createPrivateRpc(message => child.send(message))
  child.on('message', rpc.receive)
  const exited = once(child, 'exit').then(([code]) => { rpc.disconnect(); return code })
  const common = { namespace: 'anybox.desktop.dev', userData: profile }
  let client, closing
  const close = () => closing ??= (async () => {
    try { await client?.prepareClose(); await client?.close() }
    finally {
      await rpc.call('prepareClose')
      await rpc.call('close')
      assert.equal(await exited, 0)
    }
  })()
  try {
    const server = await rpc.call('start', { ...common, kind: 'execution' })
    client = await startDesktopClient({ ...common, kind: 'client' }, {
      handle() {},
      async call(name, value, signal) {
        if (name === 'local.start') return
        if (name === 'local.get') return { endpoint: server.url, instanceId: server.instanceId }
        assert.ok(['local.issue', 'local.reconcile'].includes(name))
        return rpc.call(name.slice(6), value, signal)
      },
    })
    return { url: client.ready.url, close }
  } catch (error) { await close(); throw error }
}

async function exerciseMigration(archives) {
  const harnessFile = join(dir, 'harness.anybox-app'), personalFile = join(dir, 'personal.anybox-app')
  await writeFile(harnessFile, archives['app-harness'])
  await writeFile(personalFile, archives['app-personal-agent'])
  const migrate = async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      join(root, 'packages/distribution/dist/entrypoints/anybox-main.js'), 'migrate-desktop', '--user-data', profile, '--profile', 'development',
      '--trust', options.trustPolicyPath, '--harness', harnessFile, '--personal-agent', personalFile,
    ], { cwd: dir, timeout: 120_000 })
    return JSON.parse(stdout)
  }
  host = await legacyDesktop()
  const { call } = managedInstaller(host)
  for (const appId of ['agent', 'personal-agent']) assert.equal((await call('/products/' + appId + '/open', {})).state, 'running')
  const harness = await local('agent'), personal = await local('personal-agent')
  assert.equal(harness.connection.instanceId, personal.connection.instanceId)
  const workspace = join(dir, 'legacy-project')
  await mkdir(workspace)
  await writeFile(join(workspace, 'proof.txt'), nonce)
  const project = await harness.api('/projects', { path: workspace })
  const session = await exchange(harness, project.id)
  const originalModels = await harness.api('/models')
  await assert.rejects(migrate(), error => !!error.code && /owner|owned|lock|in use/i.test(error.stderr))
  console.log('A live desktop profile refused migration')
  await host.close()
  if ((await worker.status()).state === 'running') await worker.shutdown()
  const receipt = await migrate()
  assert.deepEqual(receipt.applications.map(app => app.state), ['pending', 'pending'])
  assert.deepEqual(await migrate(), receipt)
  console.log('Both signed packages are pending, repeated migration returned the same receipts')
  host = await startManagedApplicationHost(options)
  const installer = managedInstaller(host)
  await installer.activate()
  for (const appId of ['agent', 'personal-agent']) assert.equal((await installer.call('/products/' + appId)).state, 'running')
  const resumed = await local('agent'), resumedPersonal = await local('personal-agent')
  for (const [before, after] of [[harness, resumed], [personal, resumedPersonal]]) {
    assert.equal(after.connection.instanceId, before.connection.instanceId)
    assert.equal(after.connection.id, before.connection.id)
  }
  assert.equal((await resumed.api('/projects'))[0].id, project.id)
  assert.deepEqual(await resumed.api('/models'), originalModels)
  const { nodes } = await resumed.api('/sessions/' + session + '/nodes?parentNodeId=root')
  assert.equal(nodes[0].output, 'verified ' + nonce)
  assert.equal(requests, 2)
  console.log('Original desktop project, session, model, tool result and both connection identities survived activation')
  await host.close()
  assert.deepEqual((await migrate()).applications.map(item => item.state), ['selected', 'selected'])
  host = await startManagedApplicationHost(options)
  const manager = managedInstaller(host)
  await local('agent')
  await manager.activate({ kind: 'remove', appIds: ['agent'] })
  assert.equal((await manager.call('/products/personal-agent')).state, 'running')
  await manager.install(archives['app-harness'])
  await manager.activate()
  assert.equal((await manager.call('/products/agent')).state, 'disabled')
  assert.equal((await manager.call('/products/agent/open', {})).state, 'running')
  const reinstalled = await local('agent')
  assert.equal(reinstalled.connection.id, harness.connection.id)
  assert.equal((await reinstalled.api('/sessions/' + session + '/nodes?parentNodeId=root')).nodes[0].output, 'verified ' + nonce)
  assert.equal(requests, 2)
  console.log('Removal and clean reinstallation preserved the migrated data and left the app disabled until opened')
}
