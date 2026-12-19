import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { controlPath, managedDirectory, readMessage } from '../cli/managed-ipc.js'
import { parseHarnessServerConfig } from '../server-config.js'

const launcher = 'anybox.harness.local'
async function open(directory: string) {
  const { createStandaloneHarnessServer } = await import('../server.js')
  const config = parseHarnessServerConfig({
    ANYBOX_HARNESS_DATABASE: join(directory, 'harness.sqlite'),
    ANYBOX_MODELS_DATABASE: join(directory, 'models.sqlite'),
    ANYBOX_MODELS_NAMESPACE: 'anybox.harness.local.' + createHash('sha256').update(directory).digest('hex'),
  })
  const server = await createStandaloneHarnessServer(config, { host: '127.0.0.1', models: { catalogAutoRefresh: false } })
  try {
    // A new boot retires every previous launcher credential, including disconnected clients.
    await server.access.reconcileManaged(launcher, undefined)
    const { token } = await server.access.issueManaged(launcher, 'Harness CLI')
    return { server, token, generation: randomUUID() }
  } catch (error) {
    await server.close()
    throw error
  }
}

/** Launcher-private process. Acquire the rendezvous socket before installing the single application root. */
async function main() {
  if (!process.send) throw new Error()
  const directory = await managedDirectory({ ANYBOX_HARNESS_CLI_HOME: process.cwd() }, false)
  if (!directory) throw new Error()
  let ready: ReturnType<typeof open>
  let closing: Promise<void> | undefined
  // Only token IDs are needed to isolate each client's reconciliation within the current boot.
  const clients = new Map<string, Set<string>>()
  const stop = () => closing ??= (async () => {
    const { server } = await ready
    await server.close()
    // Don't unpublish or acknowledge a stop until admission, retained Runs and Nya resources have exited.
    control.close()
  })()
  const dispatch = async (request: Record<string, unknown>) => {
    const { server, token, generation } = await ready
    if (request.action === 'stop' && request.generation === generation) {
      await stop()
      return { ok: true, generation }
    }
    if (closing) throw new Error()
    if (request.action === 'target' || request.action === 'status') {
      return { ok: true, endpoint: server.url, instanceId: server.instance.instanceId, generation,
        ...(request.action === 'target' ? { token } : {}) }
    }
    if (request.generation !== generation || typeof request.owner !== 'string' || !/^[0-9a-f]{64}$/.test(request.owner)) throw new Error()
    if (request.action === 'issue') {
      const issued = await server.access.issueManaged(launcher, 'Anybox Harness 本机连接')
      const ids = clients.get(request.owner) ?? new Set<string>()
      ids.add(issued.record.id)
      clients.set(request.owner, ids)
      return { ok: true, token: issued.token }
    }
    if (request.action !== 'reconcile' || request.token !== undefined && typeof request.token !== 'string') throw new Error()
    const ids = clients.get(request.owner)
    let retained: string | undefined
    if (request.token !== undefined) {
      try { retained = server.access.authenticate('Bearer ' + request.token) }
      catch { return { error: 'invalid-managed-token' } }
      if (!ids?.has(retained)) return { error: 'invalid-managed-token' }
    }
    if (ids) {
      for (const id of [...ids]) {
        if (id === retained) continue
        await server.access.revoke(id)
        ids.delete(id)
      }
      if (!ids.size) clients.delete(request.owner)
    }
    return { ok: true }
  }
  const control = createServer({ allowHalfOpen: true }, socket => {
    socket.on('error', () => socket.destroy())
    socket.setTimeout(5_000, () => socket.destroy())
    void readMessage(socket).then(request => {
      socket.setTimeout(0)
      return dispatch(request)
    }).then(result => socket.end(JSON.stringify(result)), () => socket.end('{"error":"unavailable"}'))
  })
  const previous = process.umask(0o077)
  try {
    control.listen(controlPath(directory))
    await once(control, 'listening')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EADDRINUSE') {
      process.send('occupied', () => {})
      return
    }
    throw error
  } finally { process.umask(previous) }
  ready = open(directory)
  const shutdown = () => { void stop().catch(() => { process.exitCode = 1 }) }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  if (process.connected) process.send('bound', () => {})
  try { await ready } catch (error) { control.close(); throw error }
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  void main().catch(() => { process.exitCode = 1 })
}
