import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createApplicationArchive } from '../dist/package-management/archive.js'

const entry = fileURLToPath(new URL('../dist/main.js', import.meta.url))
const execute = promisify(execFile)
const [major, minor] = process.versions.node.split('.').map(Number)
const supported = process.platform === 'linux' && (major > 22 || major === 22 && minor >= 15)

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'anybox-server-'))
  const directory = join(cwd, 'install'), archive = join(cwd, 'calculator.anybox-app'), policy = join(cwd, 'trust.json')
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const env = { ...process.env, ANYBOX_CLIENT_DATABASE: join(cwd, 'must-not-open.sqlite') }
  delete env.NOTIFY_SOCKET
  const children = new Map()
  t.after(async () => {
    for (const [child, exited] of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited
    }
    await rm(cwd, { recursive: true, force: true })
  })
  const source = `
    export function setupServer({ publicUrl }) {
      if (publicUrl.startsWith('http://remote.invalid')) throw Object.assign(Error('HTTPS required'), { code: 'server-https-required' })
      return { execution: { origin: publicUrl }, checks: [{ id: 'fixture', status: 'ok', detail: publicUrl }] }
    }
    export function createRegistration(context, config) {
      if (context.phase === 'runtime' && context.role !== 'execution') throw Error('unexpected client')
      return { definition: { id: 'calculator', name: 'Calculator', icon: 'calculator' }, createRuntime() {
        let active = false
        return {
          async open() { if (!config?.origin) throw Error('setup data missing'); active = true },
          async retry() { active = true }, async stop() { active = false },
          inspect() { return active ? 'active' : 'disabled' }, closeAdmission() {}, async awaitIdle() {}
        }
      } }
    }`
  const runtime = { profile: 'anybox-node-runtime-1', sharedRuntime: 'nya-runtime-1', node: '>=22.15.0' }
  await writeFile(archive, createApplicationArchive({
    keyId: 'fixture', privateKey,
    manifest: { schemaVersion: 1, lifecycleVersion: 1, appId: 'calculator', version: '1.0.0', publisher: 'fixture',
      displayName: 'Calculator', applicationApi: '^0.1.0', target: { os: process.platform, arch: process.arch },
      entries: { client: 'payload/main.js', execution: 'payload/main.js' }, runtimeRequirements: { client: runtime, execution: runtime } },
    files: [{ path: 'licenses/LICENSE', bytes: Buffer.from('MIT fixture') },
      { path: 'payload/package.json', bytes: Buffer.from('{"type":"module"}') }, { path: 'payload/main.js', bytes: Buffer.from(source) }],
  }))
  await writeFile(policy, JSON.stringify({ schemaVersion: 1, publishers: [{ publisher: 'fixture', keyId: 'fixture',
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }), appIds: ['calculator'] }] }))
  const args = (...command) => ['--no-warnings', entry, ...command, '--directory', directory]
  const cli = (...command) => execute(process.execPath, args(...command), { cwd, env, timeout: 15_000 })
  const run = async () => {
    const child = spawn(process.execPath, args('server', 'run'), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const exited = once(child, 'close')
    children.set(child, exited)
    let stderr = ''
    child.stderr.on('data', bytes => { stderr += bytes })
    const lines = createInterface({ input: child.stdout })
    const ready = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(12_000) }).then(([line]) => JSON.parse(line)),
      exited.then(() => { throw Error('Server exited before readiness: ' + stderr) }),
    ])
    return { ready, async stop() {
      assert.ok(child.kill('SIGTERM'))
      assert.deepEqual(await exited, [0, null], stderr)
      children.delete(child)
    } }
  }
  const installed = await cli('install', archive, '--trust', policy, '--request-id', 'server-fixture')
  assert.equal(JSON.parse(installed.stdout).phase, 'installed')
  const socket = createServer().listen(0, '127.0.0.1')
  t.after(() => { if (socket.listening) socket.close() })
  await once(socket, 'listening')
  const { port } = socket.address()
  return { cli, run, directory, client: env.ANYBOX_CLIENT_DATABASE, port,
    releasePort: () => new Promise(resolve => socket.close(resolve)),
    setup: (...args) => cli('server', 'setup', '--app', 'calculator', '--port', String(port), '--trust', policy, ...args) }
}

const options = { skip: !supported, timeout: 60_000 }
test('failed setup leaves no runnable configuration, and a corrected setup preserves its port and public URL', options, async t => {
  const f = await fixture(t)
  await assert.rejects(f.setup('--url', 'http://remote.invalid'), e => e.code === 1 && e.stderr.includes('server-https-required'))
  await assert.rejects(readFile(join(f.directory, 'server.json')), { code: 'ENOENT' })
  await assert.rejects(f.cli('server', 'run'), e => e.code === 1 && e.stderr.includes('server-setup-required'))
  const publicUrl = 'https://remote.invalid'
  const setup = await f.setup('--url', publicUrl)
  assert.deepEqual(JSON.parse(setup.stdout), { appId: 'calculator', version: '1.0.0', port: f.port, publicUrl,
    checks: [{ id: 'fixture', status: 'ok', detail: publicUrl }], configured: true, running: false })
  const repeated = await f.cli('server', 'setup', '--app', 'calculator')
  assert.deepEqual(JSON.parse(repeated.stdout), JSON.parse(setup.stdout))
  await assert.rejects(f.cli('server', 'setup', '--app', 'different'), e => e.code === 1 && e.stderr.includes('server-root-already-configured'))
  await f.releasePort()
  const server = await f.run()
  assert.equal(server.ready.url, 'http://127.0.0.1:' + f.port)
  await server.stop()
})

test('server CLI starts only installed execution, owns the registry, and restores device access after SIGTERM', options, async t => {
  const f = await fixture(t)
  await assert.rejects(f.cli('server', 'run'), e => e.code === 1 && e.stderr.includes('server-setup-required'))
  const url = 'http://127.0.0.1:' + f.port
  assert.equal(JSON.parse((await f.setup()).stdout).publicUrl, url)
  const device = await f.cli('server', 'issue-token', '--name', 'Laptop')
  const { instanceId } = JSON.parse(device.stderr), token = device.stdout.trim()
  assert.ok(token.length > 40 && !(await readFile(join(f.directory, 'server.json'), 'utf8')).includes(token))
  await assert.rejects(f.cli('server', 'issue-token', '--name', 'Laptop'), e => e.code === 1 && e.stderr.includes('device-name-in-use'))
  const headers = { Authorization: 'Bearer ' + token, 'X-Anybox-Instance-Id': instanceId }
  const request = (path, options = headers) => fetch(url + path, { headers: options, signal: AbortSignal.timeout(5_000) })
  await f.releasePort()
  for (let index = 0; index < 2; index++) {
    const server = await f.run()
    assert.deepEqual(server.ready, { role: 'execution', appId: 'calculator', url, instanceId, ready: true })
    assert.equal((await request('/api/v1/instance', {})).status, 401)
    assert.equal((await (await request('/api/v1/instance')).json()).instanceId, instanceId)
    assert.equal((await request('/api/v1/products/calculator', { ...headers, 'X-Anybox-Instance-Id': 'wrong' })).status, 409)
    assert.equal((await (await request('/api/v1/products/calculator')).json()).state, 'running')
    assert.equal((await request('/api/client/v1/products')).status, 404)
    await assert.rejects(readFile(f.client), { code: 'ENOENT' })
    if (!index) {
      for (const args of [['installations'], ['server', 'issue-token', '--name', 'Other'], ['server', 'run']]) {
        await assert.rejects(f.cli(...args), e => e.code === 1 && e.stderr.includes('"code":"occupied"'))
      }
    }
    await server.stop()
  }
  const facts = JSON.parse((await f.cli('installations')).stdout)
  assert.equal(facts.applications[0].selected.appId, 'calculator')
})
