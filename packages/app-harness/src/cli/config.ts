import { constants } from 'node:fs'
import type { Stats } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { cliExit, cliFailure, isCliFailure } from '@anybox/application-api/cli'
import type { CliIo } from '@anybox/application-api/cli'
import { credentialId, unavailable, withVault } from './credentials.js'

export type TargetMetadata = { readonly name: string; readonly endpoint: string; readonly instanceId: string }
export interface HarnessCliTarget extends TargetMetadata { readonly token: string }
interface TargetConfig { readonly schemaVersion: 2; readonly selected: string | null; readonly targets: readonly TargetMetadata[] }
type Stored = TargetConfig & { readonly pendingCleanup?: TargetMetadata }
type Legacy = { readonly schemaVersion: 1; readonly selected: string | null; readonly targets: readonly HarnessCliTarget[] }
const empty: TargetConfig = { schemaVersion: 2, selected: null, targets: [] }
const fail = () => cliFailure('target-config', 'CLI target configuration is unavailable, insecure or invalid', cliExit.unavailable)
export const targetName = (value: string) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value)
export function validateToken(value: string): string {
  const token = value.replace(/\r?\n$/, '')
  if (!/^[\x21-\x7e]{1,16384}$/.test(token)) throw cliFailure('token-input', 'Provide a nonempty token on a single line', cliExit.usage)
  return token
}
export function endpointOrigin(value: string): string {
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error()
    // Remote tokens require TLS; explicit loopback HTTP supports local standalone servers.
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error()
    return url.origin
  } catch { throw cliFailure('invalid-endpoint', 'Use an HTTPS origin, or an HTTP loopback origin, without credentials, path, query or fragment', cliExit.usage) }
}
export function targetConfigPath(io: Pick<CliIo, 'env' | 'cwd'>): string {
  const custom = io.env.ANYBOX_HARNESS_CLI_CONFIG
  if (custom) return resolve(io.cwd, custom)
  const home = io.env.HOME ?? io.env.USERPROFILE ?? homedir()
  const base = process.platform === 'win32' ? io.env.APPDATA ?? join(home, 'AppData', 'Roaming')
    : process.platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : io.env.XDG_CONFIG_HOME && isAbsolute(io.env.XDG_CONFIG_HOME) ? io.env.XDG_CONFIG_HOME : join(home, '.config')
  return join(base, 'Anybox', 'harness-cli', 'targets.json')
}
function secure(stat: Stats, directory: boolean) {
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()) ||
    process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())) throw fail()
}
async function directory(path: string, create = false) {
  if (process.platform === 'win32') throw cliFailure('target-config-unsupported', 'Private CLI target storage requires a Windows ACL adapter; this platform is not yet supported', cliExit.unavailable)
  if (create) await mkdir(path, { recursive: true, mode: 0o700 })
  secure(await lstat(path), true)
}
export function publicTarget(target: TargetMetadata): TargetMetadata {
  return { name: target.name, endpoint: target.endpoint, instanceId: target.instanceId }
}
function fields(value: unknown, keys: readonly string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw fail()
}
function validateTarget(target: TargetMetadata, legacy = false) {
  fields(target, legacy ? ['name', 'endpoint', 'instanceId', 'token'] : ['name', 'endpoint', 'instanceId'])
  if (typeof target.name !== 'string' || !targetName(target.name) || typeof target.endpoint !== 'string' ||
    endpointOrigin(target.endpoint) !== target.endpoint || typeof target.instanceId !== 'string' ||
    !/^[a-zA-Z0-9_.:-]{1,200}$/.test(target.instanceId)) throw fail()
}
function validateSecret(token: unknown, targets: readonly TargetMetadata[]): asserts token is string {
  if (typeof token !== 'string' || validateToken(token) !== token ||
    targets.some(({ name, endpoint, instanceId }) => [name, endpoint, instanceId].some(value => value.includes(token)))) throw fail()
}
function decode(value: unknown): Stored | Legacy {
  const config = value as Stored | Legacy
  fields(config, config?.schemaVersion === 2 ? ['schemaVersion', 'targets', 'selected', 'pendingCleanup'] : ['schemaVersion', 'targets', 'selected'])
  if (config.schemaVersion !== 1 && config.schemaVersion !== 2 || !Array.isArray(config.targets) || config.targets.length > 1000 ||
    config.selected !== null && typeof config.selected !== 'string') throw fail()
  const names = new Set<string>()
  for (const target of config.targets) {
    validateTarget(target, config.schemaVersion === 1)
    if (names.has(target.name)) throw fail()
    names.add(target.name)
  }
  if (config.selected !== null && !names.has(config.selected)) throw fail()
  if (config.schemaVersion === 1) {
    for (const target of config.targets) validateSecret(target.token, config.targets)
  } else if (config.pendingCleanup !== undefined) {
    validateTarget(config.pendingCleanup)
    if (names.has(config.pendingCleanup.name)) throw fail()
  }
  return config
}
async function load(path: string): Promise<Stored | Legacy> {
  try {
    await directory(dirname(path))
    secure(await lstat(path), false)
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const stat = await handle.stat(); secure(stat, false)
      if (stat.size > 2 * 1024 * 1024) throw fail()
      return decode(JSON.parse(await handle.readFile('utf8')))
    } finally { await handle.close() }
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return empty
    if (isCliFailure(error) && error.code === 'target-config-unsupported') throw error
    throw fail()
  }
}

async function locked<T>(path: string, work: () => Promise<T>): Promise<T> {
  let lock: Awaited<ReturnType<typeof open>> | undefined
  try {
    await directory(dirname(path), true)
    try { lock = await open(path + '.lock', 'wx', 0o600) }
    catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') throw cliFailure('target-config-busy', 'CLI target configuration is locked; confirm the previous writer has exited before removing its lock', cliExit.conflict)
      throw error
    }
    return await work()
  } catch (error) { throw isCliFailure(error) ? error : fail() }
  finally { if (lock) { await lock.close(); await unlink(path + '.lock') } }
}

async function commit(path: string, config: Stored) {
  // Never spread a caller's object, including legacy records, into the serialized representation.
  const serialized = JSON.stringify({ schemaVersion: 2, selected: config.selected, targets: config.targets.map(publicTarget),
    ...(config.pendingCleanup ? { pendingCleanup: publicTarget(config.pendingCleanup) } : {}) }) + '\n'
  if (Buffer.byteLength(serialized) > 2 * 1024 * 1024) throw cliFailure('target-config-limit', 'CLI target configuration exceeds its size limit', cliExit.usage)
  const temporary = join(dirname(path), `.targets-${randomUUID()}.tmp`)
  const handle = await open(temporary, 'wx', 0o600)
  try {
    try { await handle.writeFile(serialized); await handle.sync() } finally { await handle.close() }
    await rename(temporary, path)
  } catch (error) { await unlink(temporary).catch(() => {}); throw error }
  const parent = await open(dirname(path), 'r')
  try { await parent.sync() } finally { await parent.close() }
}

async function migrate(path: string, signal?: AbortSignal): Promise<Stored> {
  const current = await load(path) // Always re-read under the exclusive lock.
  if (current.schemaVersion === 2) return current
  const next: TargetConfig = { schemaVersion: 2, selected: current.selected, targets: current.targets.map(publicTarget) }
  if (current.targets.length) await withVault(signal, async vault => {
    for (const target of current.targets) {
      const key = credentialId(path, target)
      const existing = await vault.read(key, signal)
      if (existing === target.token) continue
      if (existing !== undefined) throw unavailable()
      signal?.throwIfAborted()
      await vault.write(key, target.token)
      if (await vault.read(key, signal) !== target.token) throw unavailable()
    }
  })
  signal?.throwIfAborted()
  await commit(path, next)
  return next
}
export async function readTargets(path: string, signal?: AbortSignal): Promise<TargetConfig> {
  const current = await load(path)
  const config = current.schemaVersion === 1 ? await locked(path, () => migrate(path, signal)) : current
  return { schemaVersion: 2, selected: config.selected, targets: config.targets }
}
export function selectTarget(config: TargetConfig, name?: string): TargetMetadata {
  const target = config.targets.find(target => target.name === (name ?? config.selected))
  if (!target) throw cliFailure('target-not-found', 'Configure or select a CLI target first', cliExit.notFound)
  return target
}
export async function authorizeTarget(path: string, target: TargetMetadata, signal?: AbortSignal): Promise<HarnessCliTarget> {
  const token = await withVault(signal, vault => vault.read(credentialId(path, target), signal))
  if (!token || !/^[\x21-\x7e]{1,16384}$/.test(token)) throw unavailable()
  return { ...publicTarget(target), token }
}

// A pending slot is never selected. Query it before cleanup, including after interrupted writes.
async function cleanup(path: string, { pendingCleanup, ...config }: Stored, signal?: AbortSignal): Promise<TargetConfig> {
  if (!pendingCleanup) return config
  await withVault(signal, async vault => {
    const key = credentialId(path, pendingCleanup)
    if (await vault.read(key, signal) !== undefined) {
      signal?.throwIfAborted()
      await vault.delete(key)
      if (await vault.read(key, signal) !== undefined) throw unavailable()
    }
  })
  await commit(path, config)
  return config
}

type Edit = Omit<TargetConfig, 'targets'> & { readonly targets: readonly (TargetMetadata | HarnessCliTarget)[] }
export async function updateTargets(path: string, update: (config: TargetConfig) => Edit, signal?: AbortSignal): Promise<TargetConfig> {
  return locked(path, async () => {
    const current = await cleanup(path, await migrate(path, signal), signal)
    const edit = update(current)
    const next: TargetConfig = { schemaVersion: 2, selected: edit.selected, targets: edit.targets.map(publicTarget) }
    decode(next)
    const added = edit.targets.filter(target => !current.targets.includes(target))
    const removed = current.targets.filter(target => !edit.targets.includes(target))
    if (added.length + removed.length > 1) throw fail()
    signal?.throwIfAborted()
    if (removed[0]) {
      const retiring = { ...next, pendingCleanup: removed[0] }
      await commit(path, retiring)
      return cleanup(path, retiring, signal)
    }
    const target = added[0]
    if (target) {
      if (!('token' in target)) throw fail()
      validateSecret(target.token, next.targets)
      await withVault(signal, async vault => {
        const key = credentialId(path, target)
        if (await vault.read(key, signal) !== undefined) throw unavailable()
        await commit(path, { ...current, pendingCleanup: publicTarget(target) })
        signal?.throwIfAborted()
        await vault.write(key, target.token)
        if (await vault.read(key, signal) !== target.token) throw unavailable()
      })
    }
    signal?.throwIfAborted()
    await commit(path, next)
    return next
  })
}
