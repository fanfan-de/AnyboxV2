import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '@anybox/storage-sqlite/sqlite'
import { createConnectionsComponent, connectionsServiceKey } from '@anybox/app-harness/client/connections'
import { ensureLocalTarget, managedLocalPairing, manageLocalServer } from '@anybox/app-harness/cli/managed'
import { managedHome } from '@anybox/app-harness/cli/managed-ipc'
import { applicationBase, createHarnessCliHttp } from '@anybox/app-harness/cli/http'

const posix = { skip: process.platform === 'win32' }
const executable = fileURLToPath(new URL('../dist/entrypoints/cli-main.js', import.meta.url))
const temporary = () => mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'anybox-cli-home-'))
const context = (directory, signal = AbortSignal.timeout(30_000)) => ({
  env: { ANYBOX_HARNESS_CLI_HOME: directory }, signal, emit: async () => {},
})
async function fixture(t) {
  const directory = await temporary()
  const io = context(directory)
  const invoke = async (...args) => {
    const result = await promisify(execFile)(process.execPath, [executable, ...args, '--json'], {
      cwd: directory, env: { ...process.env, ...io.env, ANYBOX_HARNESS_CLI_CONFIG: join(directory, 'targets.json') },
    })
    const row = JSON.parse(result.stdout)
    assert.equal(row.type, 'result')
    return row.data
  }
  const roots = []
  t.after(async () => {
    for (const root of roots) await root.fiber.dispose()
    await manageLocalServer('stop', context(directory))
    await rm(directory, { recursive: true, force: true })
  })
  return { directory, io, invoke, roots }
}

test('concurrent CLI launchers share one private server that outlives its clients and reopens the same data', posix, async t => {
  const { directory, io, invoke } = await fixture(t)
  assert.deepEqual(await invoke('server', 'status'), { status: 'stopped' })
  assert.deepEqual(await readdir(directory), [])
  const [first, second, agents] = await Promise.all([invoke('server', 'start'), invoke('server', 'start'), invoke('--local', 'agents', 'list')])
  assert.deepEqual(first, second)
  assert.equal(first.status, 'running')
  assert.deepEqual(Object.keys(first).sort(), ['endpoint', 'instanceId', 'status'])
  assert.equal(agents[0].id, 'assistant')
  assert.deepEqual(await invoke('server', 'status'), first)
  const socket = await lstat(join(directory, 'server.sock'))
  assert.ok(socket.isSocket())
  assert.equal(socket.mode & 0o077, 0)
  const target = await ensureLocalTarget(io)
  const http = createHarnessCliHttp(target, io.signal)
  const project = await http.request(applicationBase + '/projects', { path: directory })
  const restarted = await invoke('server', 'restart')
  assert.equal(restarted.instanceId, first.instanceId)
  const next = await ensureLocalTarget(io)
  assert.ok(next.token !== target.token)
  const oldToken = createHarnessCliHttp({ ...next, token: target.token }, io.signal)
  await assert.rejects(oldToken.check(), { exitCode: 3 })
  assert.equal((await invoke('--local', 'projects', 'list'))[0].id, project.id)
  assert.deepEqual(await invoke('server', 'stop'), { status: 'stopped' })
  assert.deepEqual(await invoke('server', 'status'), { status: 'stopped' })
  assert.equal((await readdir(directory)).includes('server.sock'), false)
  const bytes = await readFile(join(directory, 'harness.sqlite'))
  assert.ok(!bytes.includes(target.token) && !bytes.includes(next.token))
})

test('managed pairing is passive until asked and isolates Web and Desktop credentials from each other and the CLI', posix, async t => {
  const { directory, io, roots } = await fixture(t)
  const create = async name => {
    const path = join(directory, name)
    const root = new Context()
    roots.push(root)
    await root.installComponent(createLocalSqliteComponent(path))
    const localPairing = managedLocalPairing(path, io.env)
    await root.installComponent(createConnectionsComponent({ localPairing,
      openEntry() { throw new Error('local managed tokens must never require a persisted credential') },
    }))
    return { path, connections: root.get(connectionsServiceKey), localPairing }
  }
  const desktop = await create('desktop.sqlite')
  assert.equal(await desktop.localPairing.getLocal(io.signal), undefined)
  assert.equal((await readdir(directory)).includes('harness.sqlite'), false)
  const paired = await desktop.connections.retryLocal()
  assert.equal(paired.state, 'ready')
  const cli = await ensureLocalTarget(io)
  assert.equal(paired.instanceId, cli.instanceId)
  const web = await create('web.sqlite')
  const webStatus = await web.connections.retryLocal()
  assert.equal(webStatus.instanceId, cli.instanceId)
  const { token } = await desktop.connections.acquire(paired.connectionId)
  const webToken = (await web.connections.acquire(webStatus.connectionId)).token
  assert.ok(token !== webToken && token !== cli.token && webToken !== cli.token)
  await assert.rejects(web.localPairing.reconcile(token, io.signal), { code: 'invalid-managed-token' })
  assert.ok(!JSON.stringify(await desktop.connections.list()).includes(token))
  const http = createHarnessCliHttp(cli, io.signal)
  await http.request('/api/v1/access/tokens/' + token.split('.')[0] + '/revoke', {})
  assert.equal((await desktop.connections.retryLocal()).state, 'ready')
  assert.ok((await desktop.connections.acquire(paired.connectionId)).token !== token)
  assert.equal((await web.connections.check(webStatus.connectionId)).instanceId, cli.instanceId)
  assert.equal(await http.check(), cli.instanceId)
  await manageLocalServer('restart', io)
  const restarted = await ensureLocalTarget(io)
  const oldPairing = createHarnessCliHttp({ ...restarted, token: webToken }, io.signal)
  await assert.rejects(oldPairing.check(), { exitCode: 3 })
  await assert.rejects(web.localPairing.issue(io.signal), { code: 'local-server-unavailable' })
  assert.equal((await web.connections.retryLocal()).state, 'ready')
  assert.equal((await web.connections.check(webStatus.connectionId)).instanceId, cli.instanceId)
})

test('local control rejects untrusted directories, stale endpoints and cancelled discovery without taking ownership', posix, async t => {
  const directory = await temporary(), path = join(directory, 'server.sock')
  t.after(() => rm(directory, { recursive: true, force: true }))
  const io = context(directory)
  assert.equal(managedHome({ HOME: directory, XDG_DATA_HOME: 'relative' }),
    join(directory, process.platform === 'darwin' ? 'Library/Application Support' : '.local/share', 'Anybox', 'harness-cli'))
  assert.throws(() => managedHome({ ANYBOX_HARNESS_CLI_HOME: 'project' }), { exitCode: 2 })
  await assert.rejects(ensureLocalTarget(context(directory, AbortSignal.abort())), { name: 'AbortError' })
  await chmod(directory, 0o755)
  await assert.rejects(ensureLocalTarget(io), { code: 'local-server-unavailable' })
  assert.equal((await lstat(directory)).mode & 0o777, 0o755)
  await chmod(directory, 0o700)
  await symlink(directory, join(directory, 'alias'))
  await assert.rejects(ensureLocalTarget(context(join(directory, 'alias'))), { code: 'local-server-unavailable' })
  await writeFile(path, 'unknown owner', { mode: 0o600 })
  for (const action of ['status', 'start', 'stop', 'restart']) await assert.rejects(manageLocalServer(action, io), { code: 'local-server-unavailable' })
  assert.equal(await readFile(path, 'utf8'), 'unknown owner')
  assert.equal((await readdir(directory)).includes('harness.sqlite'), false)
})

test('restart requires a matching private service generation before it can stop or launch', posix, async t => {
  const directory = await temporary(), path = join(directory, 'server.sock')
  const requests = []
  const server = createServer({ allowHalfOpen: true }, socket => {
    let body = ''
    socket.on('data', bytes => { body += bytes })
    socket.on('end', () => { requests.push(JSON.parse(body)); socket.end('{"ok":true}') })
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(path, resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  await chmod(path, 0o600)
  await assert.rejects(manageLocalServer('restart', context(directory)), { code: 'local-server-unavailable' })
  assert.deepEqual(requests, [{ action: 'status' }])
  assert.deepEqual(await readdir(directory), ['server.sock'])
})

test('cancellation interrupts an in-flight IPC read without unlinking the endpoint or starting another server', posix, async t => {
  const directory = await temporary(), path = join(directory, 'server.sock')
  const started = Promise.withResolvers()
  const pending = createServer({ allowHalfOpen: true }, socket => {
    socket.once('data', () => started.resolve(socket))
  })
  await new Promise((resolve, reject) => pending.once('error', reject).listen(path, resolve))
  let client
  t.after(async () => {
    client?.destroy()
    await new Promise(resolve => pending.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  await chmod(path, 0o600)
  const abort = new AbortController()
  const waiting = ensureLocalTarget(context(directory, abort.signal))
  client = await started.promise
  abort.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  assert.ok((await lstat(path)).isSocket())
  assert.deepEqual(await readdir(directory), ['server.sock'])
})
