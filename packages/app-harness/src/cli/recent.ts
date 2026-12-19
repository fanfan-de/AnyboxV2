import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, join } from 'node:path'
import { cliExit, cliFailure } from '@anybox/application-api/cli'

const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const unavailable = () => cliFailure('recent-unavailable', 'Cannot read or update the private CLI session bookmark', cliExit.unavailable)

/** A per-project hint for --continue. Resolve against the live catalog, never replay an input. */
export function recentSession(config: string, instanceId: string, projectId: string) {
  const directory = dirname(config)
  const path = join(directory, 'recent-' + digest(config, instanceId, projectId))
  async function secureDirectory() {
    const info = await lstat(directory)
    if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) throw unavailable()
  }
  return {
    async find() {
      try {
        await secureDirectory()
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const info = await file.stat()
          if (!info.isFile() || info.size !== 129 || info.uid !== process.getuid?.() || info.mode & 0o077) throw unavailable()
          const text = await file.readFile('utf8')
          if (!/^[a-f0-9]{64} [a-f0-9]{64}$/.test(text)) throw unavailable()
          const [session, position] = text.split(' ')
          return { session: (value: string) => digest(value) === session, position: (value: string) => digest(value) === position }
        } finally { await file.close() }
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
        throw unavailable()
      }
    },
    async save(session: string, position: string) {
      const temporary = path + '.' + randomUUID()
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 })
        await secureDirectory()
        await writeFile(temporary, digest(session) + ' ' + digest(position), { flag: 'wx', mode: 0o600 })
        try { await rename(temporary, path) } finally { await rm(temporary, { force: true }) }
      } catch { throw unavailable() }
    },
  }
}
