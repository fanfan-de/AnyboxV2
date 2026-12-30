import { spawn } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { finished } from 'node:stream/promises'
import type { ManagedRoleChild } from '../package-management/managed-process.js'
import { rpcFailure, type RpcMessage } from './rpc.js'
interface Utility {
  readonly stdout: NodeJS.ReadableStream | null
  readonly stderr: NodeJS.ReadableStream | null
  postMessage(message: unknown): void
  on(event: string, handler: (...args: any[]) => void): unknown
  once(event: string, handler: (...args: any[]) => void): unknown
}
/** Adapts only an already-created fixed utility process, never a package-selected entry. */
export function adaptManagedDesktopUtility(utility: Utility): ManagedRoleChild {
  const events = new EventEmitter()
  let connected = true
  Object.defineProperty(events, 'connected', { get: () => connected })
  Object.assign(events, { stdout: utility.stdout, stderr: utility.stderr,
    send(message: RpcMessage, callback?: (error: Error | null) => void) {
      if (!connected) { queueMicrotask(() => callback?.(new Error('worker-unavailable'))); return false }
      try { utility.postMessage(message); queueMicrotask(() => callback?.(null)); return true }
      catch { queueMicrotask(() => callback?.(new Error('worker-unavailable'))); return false }
    },
  })
  utility.on('message', message => events.emit('message', message))
  // Electron may attach an unredacted native report; do not relay its arguments.
  utility.on('error', () => events.emit('error', new Error('managed-role-start-failed')))
  utility.once('exit', (code: number) => {
    connected = false
    events.emit('exit', code, null)
    events.emit('disconnect')
    // The process has actually exited. Its stdio streams must also finish before
    // the supervisor receives the equivalent of ChildProcess.close.
    void Promise.allSettled([utility.stdout, utility.stderr].flatMap(stream => stream ? [finished(stream, { cleanup: true })] : [])).then(() => events.emit('close', code, null))
  })
  return events as unknown as ManagedRoleChild
}

/** Fix the runtime at launcher startup. Neither the renderer nor an app may choose an executable. */
export function createDesktopNodeLauncher(executable: string, cwd: string) {
  if (!isAbsolute(executable)) throw rpcFailure('invalid-startup')
  const execPath = realpathSync(executable)
  if (!statSync(execPath).isFile() || process.versions.electron && execPath === realpathSync(process.execPath)) throw rpcFailure('invalid-startup')
  accessSync(execPath, constants.X_OK)
  // The two processes may embed different V8 versions. The private role protocol uses JSON values.
  const env = { ...process.env }
  delete env.NODE_OPTIONS; delete env.NODE_PATH; delete env.ELECTRON_RUN_AS_NODE
  // Electron's RunAsNode fuse stays disabled. Launch the fixed standalone
  // binary with a private IPC descriptor, including for detached workers.
  return Object.assign((entry: URL) => spawn(execPath, [fileURLToPath(entry)], {
    cwd, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'json',
  }), {
    independent: (entry: URL) => spawn(execPath, [fileURLToPath(entry)], {
      cwd, env, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'json',
    }),
  })
}
