import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { stageMinimalHost } from '../../scripts/application-artifacts.mjs'
import { stageNodeRuntime } from '../../scripts/portable-host.mjs'

export async function exerciseHeadless({ root, dir, trust, archive, exchange, nonce }) {
  const host = join(dir, 'host'), path = join(host, 'anybox'), directory = join(dir, 'server')
  await stageMinimalHost(root, host)
  await stageNodeRuntime(host)
  const file = join(dir, 'harness.anybox-app')
  await writeFile(file, archive)
  const env = { HOME: dir, PATH: '' }
  const cli = (...args) => promisify(execFile)(path, [...args, '--directory', directory], { cwd: dir, env, timeout: 90_000 })
  await cli('install', file, '--trust', trust, '--request-id', 'server-harness')
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  const setup = await cli('server', 'setup', '--app', 'agent', '--trust', trust, '--port', String(port))
  assert.equal(JSON.parse(setup.stdout).configured, true)
  const { stdout, stderr } = await cli('server', 'issue-token', '--name', 'Smoke')
  const token = stdout.trim(), { instanceId } = JSON.parse(stderr.trim().split('\n').at(-1))
  const headers = { Authorization: 'Bearer ' + token, 'X-Anybox-Instance-Id': instanceId, 'X-Anybox-Product-Id': 'agent' }
  const apiUrl = 'http://127.0.0.1:' + port + '/api/v1'
  const api = async (suffix, body) => {
    const response = await fetch(apiUrl + suffix, { method: body ? 'POST' : 'GET', redirect: 'error',
      headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000) })
    const value = await response.json()
    assert.ok(response.ok, JSON.stringify({ suffix, status: response.status, code: value.error?.code }))
    return value
  }
  const run = async work => {
    const child = spawn(path, ['server', 'run', '--directory', directory], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const exited = once(child, 'close')
    child.stderr.resume()
    const lines = createInterface({ input: child.stdout })
    try {
      const output = await Promise.race([once(lines, 'line', { signal: AbortSignal.timeout(60_000) }),
        exited.then(() => { throw new Error('Server exited before ready') })])
      const ready = JSON.parse(output[0])
      assert.ok(ready.ready && ready.role === 'execution' && ready.instanceId === instanceId)
      assert.equal((await api('/instance')).instanceId, instanceId)
      return await work()
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM')
      const [code, signal] = await exited
      assert.ok(code === 0 && !signal)
    }
  }
  const project = join(dir, 'project')
  await mkdir(project)
  await writeFile(join(project, 'proof.txt'), nonce)
  const session = await run(async () => {
    const { id } = await api('/projects', { path: project })
    return exchange({ api, apiUrl, headers }, id)
  })
  await run(async () => {
    const { nodes } = await api('/sessions/' + session + '/nodes?parentNodeId=root')
    assert.equal(nodes[0].output, 'verified ' + nonce)
  })
  console.log('Headless install, server-only run, Computer, SSE and restart passed with an empty PATH and no desktop session')
}
