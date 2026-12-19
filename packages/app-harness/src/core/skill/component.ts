import { resolve } from 'node:path'
import type { Component } from '@nya/core'
import { localStorageServiceKey, type LocalStoragePort } from '@anybox/storage-sqlite/port'
import { describeSkill, parseSkill, skillLimits, validSkillName } from './domain.js'
import { createSkillDirectory, normalizeSkillError } from './directory.js'
import { skillError, skillsServiceKey, type SkillError, type SkillsPort } from './port.js'

function validateTarget(name: string, digest: string) {
  if (!validSkillName(name) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw skillError('skill-invalid')
}

/** The directory belongs to the same exclusively owned server profile as local-storage. */
export function createSkillsComponent(options: { readonly directory?: string }): Component.Object<void, {
  [localStorageServiceKey]: LocalStoragePort
}> {
  if (options.directory !== undefined && (typeof options.directory !== 'string' || !options.directory.trim())) throw skillError('skill-invalid')
  const directory = options.directory && resolve(options.directory)
  return { name: 'harness-skills', inject: [localStorageServiceKey], async apply(ctx, _config, deps) {
    if (!directory) {
      const unavailable = async (): Promise<never> => { throw skillError('skill-unavailable') }
      const empty = async (signal?: AbortSignal) => {
        if (signal?.aborted) throw skillError('skill-cancelled')
        return Object.freeze([])
      }
      ctx.provide(skillsServiceKey, { configured: false, list: empty, snapshot: empty, restore: (_, signal) => empty(signal), get: unavailable, install: unavailable,
        setEnabled: unavailable, remove: unavailable } satisfies SkillsPort)
      return
    }
    const db = deps[localStorageServiceKey]
    await db.migrate('skills', [{ version: 1, up(tx) {
      tx.execute('CREATE TABLE harness_disabled_skills (name TEXT PRIMARY KEY NOT NULL)')
    } }])

    const shutdown = new AbortController()
    let tail = Promise.resolve(), cleanupFailure: SkillError | undefined
    const files = createSkillDirectory(directory, () => {
      cleanupFailure = Object.assign(skillError('skill-unavailable'), { cleanupFailed: true })
      shutdown.abort()
      throw cleanupFailure
    })
    ctx.effect(() => async () => {
      shutdown.abort()
      await tail
      if (cleanupFailure) throw cleanupFailure
    }, 'cancel and join skill directory calls')

    // Serialize scans and publications to keep snapshots consistent with this component's own writes.
    function schedule<T>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
      if (shutdown.signal.aborted) return Promise.reject(skillError('skill-unavailable'))
      const active = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal
      const task = tail.then(async () => {
        try {
          active.throwIfAborted()
          return await work(active)
        } catch (error) {
          throw cleanupFailure ?? (active.aborted ? skillError('skill-cancelled') : normalizeSkillError(error))
        }
      })
      tail = task.then(() => {}, () => {})
      return task
    }
    const disabled = (signal: AbortSignal) => db.read(reader =>
      new Set(reader.all('SELECT name FROM harness_disabled_skills').map(row => String(row.name))), signal)
    const enable = (name: string, signal?: AbortSignal) => db.transaction(tx => {
      tx.execute('DELETE FROM harness_disabled_skills WHERE name = ?', [name])
    }, signal)

    const service: SkillsPort = {
      configured: true,
      list: signal => schedule(signal, async active =>
        Object.freeze((await files.scan(await disabled(active), false, active)).map(describeSkill))),
      get: (name, signal) => schedule(signal, async active => files.get(name, !(await disabled(active)).has(name), active)),
      snapshot: (signal, includeDisabled) => schedule(signal, async active => files.scan(await disabled(active), !includeDisabled, active)),
      restore: (refs, signal) => schedule(signal, async active => {
        // No rescan on recovery: a new, oversized, missing or unreadable directory
        // cannot invalidate a committed observation or an unrelated tool waiting to exit.
        const off = await disabled(active)
        const documents = []
        for (const ref of refs) {
          active.throwIfAborted()
          if (off.has(ref.name)) continue
          try {
            const item = await files.get(ref.name, true, active)
            if (item.digest === ref.digest) documents.push(item)
          } catch {
            // Unavailable revisions are reported by the lookup. Shutdown and
            // handle cleanup failures abort the signal and must still propagate.
            active.throwIfAborted()
          }
        }
        return Object.freeze(documents)
      }),
      install: (source, expectedDigest, signal, enabledTarget) => schedule(signal, async active => {
        const off = await disabled(active)
        const value = parseSkill(source, true)
        if (enabledTarget !== undefined && (value.name !== enabledTarget || off.has(value.name))) throw skillError('skill-conflict')
        if (expectedDigest !== undefined) validateTarget(value.name, expectedDigest)
        else if ((await files.scan(off, false, active)).length >= skillLimits.skills) throw skillError('skill-limit')
        try { await files.publish(value, expectedDigest, active) }
        catch (error) {
          if (expectedDigest !== undefined && normalizeSkillError(error).code === 'skill-missing') throw skillError('skill-conflict')
          throw error
        }
        return describeSkill({ ...value, enabled: !off.has(value.name) })
      }),
      setEnabled: (name, enabled, expectedDigest, signal) => schedule(signal, async active => {
        validateTarget(name, expectedDigest)
        if (typeof enabled !== 'boolean') throw skillError('skill-invalid')
        const value = await files.get(name, enabled, active)
        if (value.digest !== expectedDigest) throw skillError('skill-conflict')
        if (enabled) await enable(name, active)
        else await db.transaction(tx => { tx.execute('INSERT OR IGNORE INTO harness_disabled_skills(name) VALUES (?)', [name]) }, active)
        return describeSkill(value)
      }),
      remove: (name, expectedDigest, signal) => schedule(signal, async active => {
        validateTarget(name, expectedDigest)
        await files.remove(name, expectedDigest, active)
        await enable(name)
      }),
    }
    ctx.provide(skillsServiceKey, service)
  } }
}
