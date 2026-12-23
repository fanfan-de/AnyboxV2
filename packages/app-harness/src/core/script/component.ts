import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Component } from '@nya/core'
import { resolveBackgroundRuntime } from '../platform/runtime-path.js'
import type { ScriptEngineIdentity, ScriptLimits } from './domain.js'
import { createScriptEngine, probeScriptRuntime, type ScriptEngine, type ScriptRuntime } from './engine.js'
import { scriptsServiceKey, type ScriptsPort } from './port.js'
import { createWaiters } from '../run/waiters.js'

export interface ScriptsOptions {
  /** Defaults to the deployment's independent Node.js, the one the local Computer worker also starts on. */
  readonly runtime?: () => ScriptRuntime
  readonly limits?: Partial<ScriptLimits>
}

/** Owns the isolation library text and every script process until each has actually exited. */
export function createScriptsComponent(options: ScriptsOptions = {}): Component.Object<void> {
  return { name: 'harness-scripts', inject: [], apply(ctx) {
    const closing = new AbortController()
    let prepared: Promise<{ readonly engine: ScriptEngine; readonly identity: ScriptEngineIdentity } | undefined> | undefined
    let current: { readonly engine: ScriptEngine; readonly identity: ScriptEngineIdentity } | undefined
    let changed = false
    const waitFor = createWaiters<{ readonly engine: ScriptEngine; readonly identity: ScriptEngineIdentity } | undefined>()

    const prepare = async () => {
      let runtime: ScriptRuntime
      try { runtime = (options.runtime ?? resolveBackgroundRuntime)() } catch { return undefined }
      // The library is read by this service; a script process never opens a file.
      const library = createRequire(import.meta.url).resolve('ses')
      const [sesSource, manifest] = await Promise.all([readFile(library, 'utf8'), readFile(join(dirname(library), '..', 'package.json'), 'utf8')])
      const version: unknown = (JSON.parse(manifest) as { version?: unknown }).version
      if (typeof version !== 'string') throw new Error('unreadable isolation library version')
      const identity = await probeScriptRuntime(runtime, version, closing.signal)
      if (!identity || closing.signal.aborted) return undefined
      const engine = createScriptEngine({ runtime, sesSource, identity, ...(options.limits ? { limits: options.limits } : {}),
        report(event, detail) {
          if (event === 'identity-changed') changed = true
          ctx.logger.warn(event === 'identity-changed' ? 'Script runtime changed while the service was running; scripts are unavailable until restart' : 'Script engine failed', detail)
        } })
      current = { engine, identity }
      return current
    }

    ctx.effect(() => async () => {
      closing.abort()
      await prepared?.catch(() => {})
      await current?.engine.close()
    }, 'refuse new scripts, end script processes and join their exits')

    const service: ScriptsPort = {
      async identity(signal) {
        if (closing.signal.aborted || changed) return undefined
        prepared ??= prepare().catch(error => {
          ctx.logger.warn('Script engine is unavailable', { error: String(error) })
          return undefined
        })
        const ready = await waitFor(prepared, signal)
        return changed ? undefined : ready?.identity
      },
      run(input) {
        if (!current || changed || closing.signal.aborted) throw new Error('script engine is unavailable')
        return current.engine.run(input)
      },
    }
    ctx.provide(scriptsServiceKey, service)
  } }
}
