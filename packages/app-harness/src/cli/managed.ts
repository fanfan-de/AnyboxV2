import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { resolve } from 'node:path'
import { cliExit, cliFailure, isCliFailure } from '@anybox/application-api/cli'
import type { CliContext } from '@anybox/application-api/cli'
import type { DesktopLocalPairingOptions } from '../client/connections.js'
import { resolveBackgroundEntrypoint, resolveBackgroundRuntime } from '../core/platform/runtime-path.js'
import type { HarnessCliTarget } from './config.js'
import { createHarnessCliHttp } from './http.js'
import { controlPath, managedDirectory, missing, readMessage, unavailable } from './managed-ipc.js'
import type { Environment } from './managed-ipc.js'

/** Only the winning child's Unix bind admits startup. Losing children never open any business storage. */
async function launch(directory: string, signal: AbortSignal) {
  signal.throwIfAborted()
  try {
    const runtime = resolveBackgroundRuntime()
    const child = fork(resolveBackgroundEntrypoint('managed-server.js'), [], {
      execPath: runtime.executable, execArgv: [...runtime.prefixArgs], detached: true, cwd: directory,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    // The launch is a hand-off. Closing the client never signals an independent service.
    try {
      await new Promise<void>((accept, reject) => {
        const fail = () => reject(unavailable())
        const cancel = () => reject(signal.reason)
        child.once('error', fail)
        child.once('exit', fail)
        child.once('message', message => message === 'bound' || message === 'occupied' ? accept() : fail())
        child.once('disconnect', () => { signal.removeEventListener('abort', cancel); fail() })
        signal.addEventListener('abort', cancel, { once: true })
        if (signal.aborted) cancel()
      })
    } finally {
      if (child.connected) child.disconnect()
      child.unref()
    }
  } catch { signal.throwIfAborted(); throw unavailable() }
}

type Action = { action: 'status' | 'target' } | { action: 'stop'; generation: string } |
  { action: 'issue' | 'reconcile'; owner: string; generation: string; token?: string }
async function control(env: Environment, signal: AbortSignal, message: Action, start = false) {
  signal.throwIfAborted()
  const directory = await managedDirectory(env, start)
  if (!directory) return
  const path = controlPath(directory)
  // Bound the caller's wait only. Stop must observe actual cleanup, even for long-running tools.
  const waiting = message.action === 'stop' ? signal : AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  // Absence alone permits launch. A stale, untrusted or unresponsive socket is never replaced.
  try {
    let info = await lstat(path).catch(error => { if (missing(error)) return; throw error })
    if (!info && start) {
      await launch(directory, waiting)
      info = await lstat(path)
    }
    if (!info) return
    if (!info.isSocket() || info.uid !== process.getuid?.() || info.mode & 0o077) throw unavailable()
    waiting.throwIfAborted()
    const socket = createConnection({ path, signal: waiting, allowHalfOpen: true })
    try {
      socket.end(JSON.stringify(message))
      const result = await readMessage(socket)
      signal.throwIfAborted()
      if (result.error === 'invalid-managed-token') throw cliFailure('invalid-managed-token', 'The managed connection must be paired again', cliExit.conflict)
      if (result.ok !== true) throw unavailable()
      return result
    } finally { socket.destroy() }
  } catch (error) {
    signal.throwIfAborted()
    if (isCliFailure(error)) throw error
    throw unavailable()
  }
}
async function local(env: Environment, signal: AbortSignal, start: boolean, action: 'target' | 'status' = 'status') {
  const reply = await control(env, signal, { action }, start)
  if (!reply && !start) return
  const { endpoint, instanceId, token, generation } = reply ?? {}
  if (typeof endpoint !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(endpoint) ||
    typeof instanceId !== 'string' || !/^[0-9a-f-]{36}$/.test(instanceId) ||
    typeof generation !== 'string' || !/^[0-9a-f-]{36}$/.test(generation)) throw unavailable()
  return { endpoint, instanceId, token, generation }
}
export async function ensureLocalTarget(context: CliContext): Promise<HarnessCliTarget> {
  const { endpoint, instanceId, token } = (await local(context.env, context.signal, true, 'target'))!
  if (typeof token !== 'string' || !/^[0-9a-f-]{36}\.[a-zA-Z0-9_-]{43}$/.test(token)) throw unavailable()
  const target = { name: 'local', endpoint, instanceId, token }
  await createHarnessCliHttp(target, context.signal).check()
  return target
}
export async function manageLocalServer(action: string, context: CliContext): Promise<void> {
  if (!['start', 'status', 'restart', 'stop'].includes(action)) throw cliFailure('invalid-arguments', 'Unknown local server action', cliExit.usage)
  const { env, signal } = context
  if (action === 'stop' || action === 'restart') {
    const current = await local(env, signal, false)
    if (current) {
      const stopped = await control(env, signal, { action: 'stop', generation: current.generation })
      if (stopped?.generation !== current.generation) throw unavailable()
    }
  }
  const result = action === 'stop' ? undefined : await local(env, signal, action !== 'status')
  if (!result) return context.emit({ status: 'stopped' })
  const { endpoint, instanceId } = result
  await context.emit({ status: 'running', endpoint, instanceId })
}

/** Explicit launcher opt-in. Owner and per-boot identity keep clients independent across restarts. */
export function managedLocalPairing(clientDatabasePath: string, env: Environment = process.env): DesktopLocalPairingOptions {
  const owner = createHash('sha256').update(resolve(clientDatabasePath)).digest('hex')
  let generation: string | undefined
  async function pair(action: 'issue' | 'reconcile', signal: AbortSignal, token?: string) {
    if (!generation) throw unavailable()
    const result = await control(env, signal, { action, generation, owner, token })
    if (!result) throw unavailable()
    return result
  }
  return {
    async getLocal(signal) {
      const server = await local(env, signal, false)
      generation = server?.generation
      if (server) return { endpoint: server.endpoint, instanceId: server.instanceId }
    },
    async start(signal) { await local(env, signal, true) },
    async issue(signal) {
      const { token } = await pair('issue', signal)
      if (typeof token !== 'string') throw unavailable()
      return token
    },
    async reconcile(token, signal) { await pair('reconcile', signal, token) },
  }
}
