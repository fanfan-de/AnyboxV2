import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '@anybox/storage-sqlite/sqlite'
import { createHostAccessComponent, hostAccessServiceKey, type HostAccessPort } from '../access.js'
import { createExecutionHost } from '../execution.js'
import { parseApplicationArchiveJson } from './archive.js'
import { readApplicationPackageFile } from './archive-file.js'
import { captureApplicationChannelPayload } from './channel-payload.js'
import { identity, identityKey } from './domain.js'
import { syncPackageDirectory } from './filesystem-platform.js'
import type { PackageIdentity } from './port.js'
import { loadServerCatalog, openServerRegistry, serverFailure } from './server-catalog.js'
import { notifyServerReady, runServerServiceCommand } from './server-service.js'

interface ServerConfiguration {
  readonly schemaVersion: 1
  readonly directory: string
  readonly selected: PackageIdentity
  readonly port: number
  readonly publicUrl: string
  readonly trustPolicyPath?: string
  readonly execution: unknown
}
const limit = 1024 * 1024
const invalid = (): never => serverFailure('invalid-input')
const write = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n')
const isPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535

function parse(args: readonly string[]) {
  const action = args[0]
  const allowed = ['--directory', ...(action === 'setup' ? ['--app', '--port', '--url', '--trust'] : action === 'issue-token' ? ['--name'] : [])]
  const flags = new Map<string, string>()
  for (let i = 1; i < args.length; i += 2) {
    const name = args[i], value = args[i + 1]
    if (!allowed.includes(name) || flags.has(name) || !value?.trim() || value.startsWith('--') || /[\x00-\x1f]/.test(value)) invalid()
    flags.set(name, value)
  }
  const directory = flags.get('--directory') ?? invalid()
  const appId = flags.get('--app'), name = flags.get('--name')?.trim()
  const portText = flags.get('--port') ?? '3001', port = Number(portText)
  if (!isPort(port) || !/^[0-9]+$/.test(portText) || action === 'setup' && (!appId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(appId)) ||
    action === 'issue-token' && (!name || name.length > 100)) invalid()
  return { action, directory: resolve(directory), appId, name, port: flags.has('--port') ? port : undefined,
    publicUrl: flags.get('--url'), trustPolicyPath: flags.has('--trust') ? resolve(flags.get('--trust')!) : undefined }
}
async function readConfig(directory: string): Promise<ServerConfiguration | undefined> {
  const file = join(directory, 'server.json')
  const info = await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (!info) return
  if (!info.isFile() || info.nlink !== 1) serverFailure('server-config-invalid')
  const config = parseApplicationArchiveJson(await readApplicationPackageFile(file, limit)) as ServerConfiguration
  if (config?.schemaVersion !== 1 || config.directory !== directory || !isPort(config.port) || typeof config.publicUrl !== 'string' ||
    (config.trustPolicyPath !== undefined && !isAbsolute(config.trustPolicyPath)) || config.execution === undefined) serverFailure('server-config-invalid')
  return { ...config, selected: identity(config.selected) }
}

async function saveConfig(config: ServerConfiguration) {
  const bytes = Buffer.from(JSON.stringify(config) + '\n')
  if (bytes.length > limit) serverFailure('server-config-invalid')
  const file = join(config.directory, 'server.json'), temp = file + '.' + randomUUID()
  const stream = await open(temp, 'wx', 0o600)
  try {
    try { await stream.writeFile(bytes); await stream.sync() } finally { await stream.close() }
    await rename(temp, file)
    const parent = await open(config.directory, 'r')
    try { await syncPackageDirectory(parent) } finally { await parent.close() }
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error }) }
}

/** A stopped service can issue an owner credential to a local administrator. Never log it on startup. */
async function issueAccess(root: Context, databasePath: string, name: string, signal: AbortSignal) {
  await root.installComponent(createLocalSqliteComponent(databasePath))
  await root.installComponent(createHostAccessComponent('Anybox server'))
  const access = root.get<HostAccessPort>(hostAccessServiceKey)!
  if ((await access.list()).some(item => !item.revokedAt && item.name === name)) serverFailure('device-name-in-use')
  signal.throwIfAborted()
  const issued = await access.issue(name)
  process.stderr.write(JSON.stringify({ instanceId: access.instance.instanceId, deviceId: issued.record.id }) + '\n')
  process.stdout.write(issued.token + '\n')
}

async function serve(args: ReturnType<typeof parse>, signal: AbortSignal) {
  const directory = await realpath(args.directory)
  if (!(await lstat(join(directory, 'registry.sqlite'))).isFile()) serverFailure('server-install-required')
  const root = new Context()
  let catalog: Awaited<ReturnType<typeof loadServerCatalog>> | undefined
  let host: Awaited<ReturnType<typeof createExecutionHost>> | undefined
  try {
    const registry = await openServerRegistry(root, directory)
    const previous = await readConfig(directory)
    const appId = args.appId ?? previous?.selected.appId ?? serverFailure('server-setup-required')
    if (previous && previous.selected.appId !== appId) serverFailure('server-root-already-configured')
    const data = join(directory, 'server-' + appId), databasePath = join(data, 'execution.sqlite')
    if (args.action === 'setup') await mkdir(data, { recursive: true, mode: 0o700 })
    if (await realpath(data) !== data || !(await lstat(data)).isDirectory()) serverFailure('server-data-path-invalid')
    const trustPolicyPath = args.trustPolicyPath ?? previous?.trustPolicyPath
    const input = { registry, directory, appId, signal, trustPolicyPath }
    signal.throwIfAborted()
    if (args.action === 'setup') {
      const port = args.port ?? previous?.port ?? 3001
      const publicUrl = args.publicUrl ?? (previous && previous.publicUrl !== 'http://127.0.0.1:' + previous.port
        ? previous.publicUrl : 'http://127.0.0.1:' + port)
      let execution: unknown, checks: unknown
      catalog = await loadServerCatalog(input, { configure: async setup => {
        signal.throwIfAborted()
        const result = await setup({ directory: data, databasePath, publicUrl, signal })
        execution = captureApplicationChannelPayload(result.execution)
        checks = captureApplicationChannelPayload(result.checks)
        return captureApplicationChannelPayload(execution)
      } })
      signal.throwIfAborted()
      const config = { schemaVersion: 1 as const, directory, selected: catalog.selected, port, publicUrl, trustPolicyPath, execution }
      await saveConfig(config)
      write({ appId, version: config.selected.version, port, publicUrl, checks, configured: true, running: false })
      return
    }
    if (!previous) serverFailure('server-setup-required')
    if (args.action === 'issue-token') {
      const selected = (await registry.inspect()).applications.find(app => app.appId === appId)?.selected
      if (!selected || identityKey(selected) !== identityKey(previous.selected)) serverFailure('server-version-mismatch')
      await issueAccess(root, databasePath, args.name!, signal)
      return
    }
    catalog = await loadServerCatalog(input, previous)
    signal.throwIfAborted()
    host = await createExecutionHost({ root, databasePath, applications: catalog.applications, port: previous.port, host: '127.0.0.1', name: 'Anybox server' })
    await host.ready
    signal.throwIfAborted()
    const restored = host.products.get(appId)
    const product = restored?.state === 'disabled' ? await host.products.open(appId) : restored
    if (product?.state !== 'running') serverFailure('server-app-not-ready')
    signal.throwIfAborted()
    await catalog.ready()
    signal.throwIfAborted()
    await notifyServerReady()
    signal.throwIfAborted()
    write({ role: 'execution', appId, url: host.url, instanceId: host.instance.instanceId, ready: true })
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
  } finally {
    // Join any workers reserving package uses before disposing the sole registry owner.
    const errors: unknown[] = []
    const attempt = async (close: () => Promise<unknown> | undefined) => { try { await close() } catch (error) { errors.push(error) } }
    await attempt(() => host?.prepareClose())
    await attempt(() => catalog?.close())
    await attempt(() => root.fiber.dispose())
    await attempt(() => host?.close())
    if (errors.length) throw Object.assign(new AggregateError(errors, 'Server cleanup failed'), { code: 'server-cleanup-failed' })
  }
}

export async function runServerCommand(args: readonly string[]): Promise<number> {
  if (!['setup', 'run', 'issue-token'].includes(args[0])) return runServerServiceCommand(args)
  const controller = new AbortController()
  const abort = () => controller.abort()
  process.on('SIGTERM', abort); process.on('SIGINT', abort)
  try {
    await serve(parse(args), controller.signal)
    return 0
  } catch (error) {
    const value = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    const code = typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value) ? value : controller.signal.aborted ? 'server-cancelled' : 'server-command-failed'
    process.stderr.write(JSON.stringify({ error: { code } }) + '\n')
    return code === 'server-cancelled' ? 130 : 1
  } finally {
    process.off('SIGTERM', abort); process.off('SIGINT', abort)
  }
}
