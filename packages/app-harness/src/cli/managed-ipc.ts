import { lstat, mkdir, realpath } from 'node:fs/promises'
import type { Socket } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { cliExit, cliFailure } from '@anybox/application-api/cli'
import type { CliIo } from '@anybox/application-api/cli'

export type Environment = CliIo['env']
export const unavailable = () => cliFailure('local-server-unavailable', 'Cannot verify the managed local server. Check its private directory and server status. No ownership was taken over.', cliExit.unavailable)
export const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT'

/** CWD and a standalone server's environment never select implicit local storage. */
export function managedHome(env: Environment): string {
  if (process.platform === 'win32') throw cliFailure('local-server-unsupported', 'Managed local servers require private Unix sockets on this platform', cliExit.unavailable)
  const home = env.HOME || homedir()
  const root = process.platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : join(home, '.local', 'share')
  const input = env.ANYBOX_HARNESS_CLI_HOME ?? join(root, 'Anybox', 'harness-cli')
  if (!isAbsolute(input)) throw cliFailure('local-server-directory', 'ANYBOX_HARNESS_CLI_HOME must be an absolute private directory', cliExit.usage)
  return resolve(input)
}

export async function managedDirectory(env: Environment, create: boolean): Promise<string | undefined> {
  const directory = managedHome(env)
  try {
    if (create) await mkdir(directory, { recursive: true, mode: 0o700 })
    const info = await lstat(directory)
    if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) throw unavailable()
    return await realpath(directory)
  } catch (error) {
    if (!create && missing(error)) return undefined
    throw unavailable()
  }
}

export function controlPath(directory: string) {
  const path = join(directory, 'server.sock')
  // Some Unix socket implementations silently truncate longer paths, aliasing distinct accounts.
  if (Buffer.byteLength(path) > (process.platform === 'linux' ? 107 : 103)) {
    throw cliFailure('local-server-path', 'Use a shorter absolute ANYBOX_HARNESS_CLI_HOME for the managed Unix socket', cliExit.usage)
  }
  return path
}

/** One bounded request and one reply per connection, each delimited by a write-side EOF. */
export async function readMessage(socket: Socket) {
  const chunks: Buffer[] = []
  let size = 0
  // Keep the write side alive for the reply after the request's EOF.
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 4096) { socket.destroy(); throw unavailable() }
    chunks.push(chunk)
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unavailable()
  return value as Record<string, unknown>
}
