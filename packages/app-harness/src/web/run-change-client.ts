import { decodeProtocolView } from '../core/view/decode.js'
import { protocolViewSchemaVersion, type ProtocolViewSnapshot } from '../core/view/types.js'
import type { RunChange } from '../core/run/notifications.js'

export type RunHint = Pick<RunChange, 'runId' | 'revision'>

export interface ChangeConnection { close(): void }
export interface ChangeHandlers { ready(): void; change(data: string): void; view(data: string): void; inbox?(data: string): void; compaction?(data: string): void; error(): void }
export interface ChangeEnvironment {
  open(url: string, handlers: ChangeHandlers): ChangeConnection
  refresh(sessionId: string, hint?: RunHint): void
  connected(value: boolean): void
  view?(snapshot: ProtocolViewSnapshot): void
  incompatibleView?(sessionId: string, runId: string): void
  /** A hint that one node's compaction state changed; the status route holds the facts. */
  compaction?(sessionId: string, nodeId: string, state: string): void
}

/** One connection per workspace. Ready always reconciles, including after EventSource reconnects. */
export function createRunChangeClient(env: ChangeEnvironment) {
  let connection: ChangeConnection | undefined, generation = 0, disposed = false, key = ''
  let subscribed = new Set<string>(), connected = false
  const status = (value: boolean) => {
    if (connected === value) return
    connected = value
    env.connected(value)
  }
  return {
    update(sessionIds: readonly string[]) {
      if (disposed) return
      const ids = [...new Set(sessionIds)].sort()
      if (ids.length > 4) throw new TypeError('at most four sessions can subscribe')
      const next = JSON.stringify(ids)
      if (next === key) return
      key = next
      const version = ++generation
      connection?.close()
      connection = undefined
      subscribed = new Set(ids)
      status(false)
      if (!ids.length) return
      const current = () => !disposed && generation === version
      const incompatibleRuns = new Set<string>()
      const query = new URLSearchParams(ids.map(id => ['sessionId', id]))
      try {
        connection = env.open(`/api/v1/changes?${query}`, {
          ready() {
            if (!current()) return
            status(true)
            for (const id of subscribed) env.refresh(id)
          },
          inbox(data) {
            if (!current()) return
            let value: unknown
            try { value = JSON.parse(data) } catch { return }
            if (value && typeof value === 'object' && 'sessionId' in value && typeof value.sessionId === 'string' &&
              subscribed.has(value.sessionId)) env.refresh(value.sessionId)
          },
          change(data) {
            if (!current()) return
            let value: unknown
            try { value = JSON.parse(data) } catch { return }
            if (!value || typeof value !== 'object') return
            const change = value as Record<string, unknown>
            if (typeof change.sessionId !== 'string' || !subscribed.has(change.sessionId) ||
                typeof change.runId !== 'string' || !change.runId ||
                !Number.isSafeInteger(change.revision) || Number(change.revision) < 0) return
            env.refresh(change.sessionId, { runId: change.runId, revision: Number(change.revision) })
          },
          view(data) {
            if (!current() || (!env.view && !env.incompatibleView)) return
            let value: unknown
            try { value = JSON.parse(data) } catch { return }
            if (!value || typeof value !== 'object') return
            const message = value as Record<string, unknown>
            const raw = message.snapshot
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
            const candidate = raw as Record<string, unknown>
            if (typeof message.sessionId !== 'string' || !subscribed.has(message.sessionId) ||
              typeof message.runId !== 'string' || !message.runId || candidate.sessionId !== message.sessionId || candidate.runId !== message.runId) return
            if (candidate.envelopeVersion === 1 && Number.isSafeInteger(candidate.viewSchemaVersion) &&
              Number(candidate.viewSchemaVersion) >= 0 && candidate.viewSchemaVersion !== protocolViewSchemaVersion) {
              const key = JSON.stringify([message.sessionId, message.runId])
              if (!incompatibleRuns.has(key)) { incompatibleRuns.add(key); env.incompatibleView?.(message.sessionId, message.runId) }
              return
            }
            const snapshot = decodeProtocolView(raw)
            if (snapshot) env.view?.(snapshot)
          },
          compaction(data) {
            if (!current() || !env.compaction) return
            let value: unknown
            try { value = JSON.parse(data) } catch { return }
            if (!value || typeof value !== 'object') return
            const change = value as Record<string, unknown>
            if (typeof change.sessionId !== 'string' || !subscribed.has(change.sessionId) || typeof change.nodeId !== 'string' || !change.nodeId ||
                !['none', 'running', 'completed', 'failed'].includes(String(change.state))) return
            env.compaction(change.sessionId, change.nodeId, String(change.state))
          },
          error() { if (current()) status(false) },
        })
      } catch { status(false) }
    },
    dispose() {
      disposed = true
      generation++
      connection?.close()
      connection = undefined
      subscribed.clear()
      status(false)
    },
  }
}
