import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, opendir, realpath, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { parseSkill, skillLimits, validSkillName } from './domain.js'
import { isSkillError, skillError, type SkillDocument } from './port.js'

const hasCode = (error: unknown, code: string) => error instanceof Error && 'code' in error && error.code === code
export function normalizeSkillError(error: unknown) {
  if (isSkillError(error)) return error
  if (hasCode(error, 'ENOENT')) return skillError('skill-missing')
  if (hasCode(error, 'EEXIST')) return skillError('skill-conflict')
  if (hasCode(error, 'ENOTDIR') || hasCode(error, 'ELOOP')) return skillError('skill-invalid')
  return skillError('skill-unavailable')
}

/** All paths below the configured server directory are derived from validated skill names. */
export function createSkillDirectory(directory: string, cleanupFailed: () => never) {
  async function rootPath(create = false) {
    if (create) await mkdir(directory, { recursive: true, mode: 0o700 })
    const root = join(await realpath(dirname(directory)), basename(directory))
    if (!(await lstat(root)).isDirectory() || await realpath(root) !== root) throw skillError('skill-invalid')
    return root
  }
  async function folder(root: string, name: string, create = false) {
    if (!validSkillName(name)) throw skillError('skill-invalid')
    const path = join(root, name)
    if (create) {
      try { await mkdir(path, { mode: 0o700 }) } catch (error) { if (!hasCode(error, 'EEXIST')) throw error }
    }
    if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw skillError('skill-invalid')
    return path
  }
  const close = async (handle: { close(): Promise<void> }) => {
    try { await handle.close() } catch { cleanupFailed() }
  }
  async function read(root: string, name: string, enabled: boolean, signal: AbortSignal) {
    signal.throwIfAborted()
    const path = join(await folder(root, name), 'SKILL.md')
    const prior = await lstat(path, { bigint: true })
    if (!prior.isFile() || prior.nlink !== 1n) throw skillError('skill-invalid')
    if (prior.size > BigInt(skillLimits.bytes)) throw skillError('skill-too-large')
    const buffer = Buffer.alloc(Number(prior.size))
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const before = await handle.stat({ bigint: true })
      if (before.dev !== prior.dev || before.ino !== prior.ino || !before.isFile()) throw skillError('skill-conflict')
      let offset = 0
      while (offset < buffer.length) {
        signal.throwIfAborted()
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (!bytesRead) throw skillError('skill-conflict')
        offset += bytesRead
      }
      await folder(root, name)
      const after = await lstat(path, { bigint: true })
      if (after.dev !== prior.dev || after.ino !== prior.ino || after.ctimeNs !== prior.ctimeNs ||
        after.mtimeNs !== prior.mtimeNs || after.size !== prior.size || after.nlink !== 1n) throw skillError('skill-conflict')
    } finally { await close(handle) }
    signal.throwIfAborted()
    let source: string
    try { source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer) }
    catch { throw skillError('skill-invalid') }
    const value = parseSkill(source, enabled)
    if (name !== value.name) throw skillError('skill-invalid')
    return value
  }

  async function scan(disabled: ReadonlySet<string>, enabledOnly: boolean, signal: AbortSignal) {
    signal.throwIfAborted()
    let root: string
    try { root = await rootPath() }
    catch (error) {
      signal.throwIfAborted()
      if (hasCode(error, 'ENOENT')) return Object.freeze([])
      throw error
    }
    const dir = await opendir(root)
    const documents: SkillDocument[] = []
    try {
      for (let i = 0; ; i++) {
        signal.throwIfAborted()
        const entry = await dir.read()
        if (!entry) break
        if (i >= skillLimits.directoryEntries) throw skillError('skill-limit')
        if (!entry.isDirectory() || !validSkillName(entry.name)) continue
        const enabled = !disabled.has(entry.name)
        if (enabledOnly && !enabled) continue
        try { documents.push(await read(root, entry.name, enabled, signal)) }
        catch (error) {
          // An invalid, incomplete or concurrently edited manual installation doesn't hide its siblings.
          signal.throwIfAborted()
          if (hasCode(error, 'EACCES') || hasCode(error, 'EPERM')) continue
          if (!['skill-missing', 'skill-invalid', 'skill-too-large', 'skill-conflict'].includes(normalizeSkillError(error).code)) throw error
        }
        if (documents.length > skillLimits.skills) throw skillError('skill-limit')
      }
    } finally { await close(dir) }
    signal.throwIfAborted()
    return Object.freeze(documents.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  }

  async function publish(document: SkillDocument, expectedDigest: string | undefined, signal: AbortSignal) {
    signal.throwIfAborted()
    const { name, source } = document
    const create = expectedDigest === undefined
    const root = await rootPath(create)
    const path = await folder(root, name, create)
    signal.throwIfAborted()
    const target = join(path, 'SKILL.md'), temp = join(path, `.skill-${randomUUID()}.tmp`)
    const handle = await open(temp, 'wx', 0o600)
    let staged = true
    try {
      try {
        await handle.writeFile(source, { signal })
        await handle.sync()
      } finally { await close(handle) }
      await folder(root, name)
      if (!create && (await read(root, name, true, signal)).digest !== expectedDigest) throw skillError('skill-conflict')
      signal.throwIfAborted()
      // Publish a complete file without overwriting a competing first install.
      if (create) await link(temp, target)
      else { await rename(temp, target); staged = false }
    } finally {
      if (staged) {
        try { await unlink(temp) } catch { cleanupFailed() }
      }
    }
  }

  return {
    scan, publish,
    async get(name: string, enabled: boolean, signal: AbortSignal) {
      if (!validSkillName(name)) throw skillError('skill-invalid')
      return read(await rootPath(), name, enabled, signal)
    },
    async remove(name: string, digest: string, signal: AbortSignal) {
      const root = await rootPath()
      if ((await read(root, name, true, signal)).digest !== digest) throw skillError('skill-conflict')
      signal.throwIfAborted()
      // The surrounding folder may contain manually authored resources.
      await unlink(join(root, name, 'SKILL.md'))
    },
  }
}
