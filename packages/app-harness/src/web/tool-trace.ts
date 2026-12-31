import type { RunView, RunEventView, ToolTrace, LibraryToolTrace } from './client-types.js'
import { isBashTrace, isApplyPatchTrace, isLibraryToolTrace } from './client-types.js'
import type { JsonValue } from '@anybox/models'
import type { ApplyPatchResult } from '@anybox/computer-tools/apply-patch-types'
import { computerToolIdentities } from './vendor/computer-tool-identities.js'

const resultObject = (value: JsonValue | undefined): Readonly<Record<string, JsonValue>> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Readonly<Record<string, JsonValue>> : {}

/** Only events predating environment bindings need name-only recognition. */
export function isBuiltinLibraryTool(name: string, call?: ToolTrace): boolean {
  const binding = call?.environmentTool
  return computerToolIdentities.some(tool => tool.name === name && (!binding ||
    binding.environmentId === 'computer' && binding.toolId === tool.toolId && binding.version === tool.version))
}

export function isSkillTool(call: ToolTrace): boolean {
  return !call.environmentTool && ['read_skill', 'create_skill', 'update_skill'].includes(call.name)
}

function libraryState(call: ToolTrace, result: JsonValue): ToolTrace['state'] {
  // Arbitrary environment JSON is business data. Its successful observation is authoritative.
  const originalName = call.workspace?.originalName
  const value = resultObject(result)
  if (isSkillTool(call)) {
    const code = resultObject(value.error).code
    if (typeof code === 'string' && code.startsWith('skill-')) return 'failed'
  }
  if (!isBuiltinLibraryTool(originalName ?? call.name, call)) return 'completed'
  if (originalName === 'bash' && typeof value.exitCode === 'number') return value.exitCode === 0 ? 'completed' : 'failed'
  if (originalName === 'apply_patch' && isPatchResult(result)) return result.status
  if (value.status === 'applied' || value.status === 'partial' || value.status === 'rejected' || value.status === 'cancelled') return value.status
  if (value.status === 'error' || value.error || value.timed_out === true || typeof value.exit_code === 'number' && value.exit_code !== 0 || value.signal) return 'failed'
  return 'completed'
}

export function isPatchResult(value: unknown): value is ApplyPatchResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const result = value as Record<string, unknown>
  if (!['applied', 'rejected', 'partial', 'cancelled'].includes(String(result.status)) || !Array.isArray(result.changes) || !Array.isArray(result.pending)) return false
  const entry = (item: unknown, kinds: readonly string[]) => item !== null && typeof item === 'object' && !Array.isArray(item) &&
    'kind' in item && kinds.includes(String(item.kind)) && 'path' in item && typeof item.path === 'string'
  return result.changes.every(item => entry(item, ['added', 'updated', 'deleted'])) && result.pending.every(item => entry(item, ['add', 'update', 'delete']))
}

function genericTrace(call: ToolTrace, result: JsonValue): LibraryToolTrace {
  return { id: call.id, name: call.name, state: libraryState(call, result), result,
    ...(call.operationId === undefined ? {} : { operationId: call.operationId }),
    arguments: isBashTrace(call) ? { command: call.command } : isApplyPatchTrace(call) ? { patch: call.patch } : call.arguments,
    ...(call.workspace ? { workspace: call.workspace } : {}),
    ...(call.environmentTool ? { environmentTool: call.environmentTool } : {}),
    ...(call.category === undefined ? {} : { category: call.category }),
    ...(call.eventIndex === undefined ? {} : { eventIndex: call.eventIndex }),
    ...(call.startedAt === undefined ? {} : { startedAt: call.startedAt }),
    ...(call.finishedAt === undefined ? {} : { finishedAt: call.finishedAt }) }
}

/** Event order identifies batches; request IDs may be reused by later model calls. */
export function toolTrace(run: Pick<RunView, 'status'>, events: readonly RunEventView[]): readonly ToolTrace[] {
  const calls: ToolTrace[] = []
  const timestamp = (at: unknown): string | undefined => typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at : undefined
  // Only starts written before the upgrade need matching by event order.
  const latest = (event: Extract<RunEventView, { kind: 'tool-started' | 'tool-observed' | 'tool-failed' }>) => {
    for (let i = calls.length - 1; i >= 0; i--) {
      const call = calls[i]!
      if (call.id === event.requestId && call.name === event.name &&
        (call.operationId === undefined || call.operationId === event.operationId)) return call
    }
  }
  for (const [eventIndex, event] of events.entries()) {
    if (event.kind === 'model-tool-calls') {
      for (const call of event.calls) calls.push({ ...call, state: 'queued', eventIndex })
    } else if (event.kind === 'tool-skipped') {
      // A skipped request never owned resources or a process. Keep it out of start/finish timing.
      const { kind: _kind, at: _at, seq: _seq, requestId: _requestId, ...call } = event
      calls.push({ ...call, state: 'skipped', skipReason: 'steer', eventIndex })
    } else if (event.kind === 'tool-started') {
      const call = latest(event)
      if (call?.state === 'queued') {
        if (event.operationId !== undefined) call.operationId = event.operationId
        if (event.workspace) call.workspace = event.workspace
        if (event.environmentTool) call.environmentTool = event.environmentTool
        call.state = 'running'
        call.startedAt = timestamp(event.at)
      }
      else if (call?.state !== 'running') {
        const started = { id: event.requestId, state: 'running' as const, eventIndex, startedAt: timestamp(event.at),
          ...(event.operationId === undefined ? {} : { operationId: event.operationId }),
          ...(event.workspace ? { workspace: event.workspace } : {}), ...(event.environmentTool ? { environmentTool: event.environmentTool } : {}) }
        calls.push('command' in event ? { ...started, name: 'bash', command: event.command } : 'patch' in event
          ? { ...started, name: 'apply_patch', patch: event.patch, patchTruncated: event.patchTruncated }
          : { ...started, name: event.name, arguments: event.arguments, ...(event.patchTruncated ? { patchTruncated: true } : {}) })
      }
    } else if (event.kind === 'tool-observed') {
      const call = latest(event)
      if (!call || call.state !== 'running') continue
      call.finishedAt = timestamp(event.at)
      if (isBashTrace(call) && 'stdout' in event) {
        call.state = event.exitCode === 0 ? 'completed' : 'failed'
        call.exitCode = event.exitCode
        call.signal = event.signal
        call.stdout = event.stdout
        call.stderr = event.stderr
        call.truncated = event.truncated
      } else if (isApplyPatchTrace(call) && 'result' in event && isPatchResult(event.result)) {
        call.state = event.result.status
        call.result = event.result
      } else if (isLibraryToolTrace(call) && 'result' in event) {
        const result = event.result as unknown as JsonValue
        call.state = libraryState(call, result); call.result = result; call.images = 'images' in event ? event.images : undefined
      } else if ('result' in event) {
        const generic = genericTrace(call, event.result as unknown as JsonValue)
        if ('images' in event) generic.images = event.images
        calls[calls.indexOf(call)] = generic
      }
    } else if (event.kind === 'tool-failed') {
      const call = latest(event)
      if (!call || event.operationId !== undefined && call.state !== 'running') continue
      call.state = 'failed'
      call.category = event.category
      call.finishedAt = timestamp(event.at) ?? call.finishedAt
      if (isApplyPatchTrace(call) && isPatchResult(event.result)) call.result = event.result
      else if (isLibraryToolTrace(call)) {
        if (event.result !== undefined) call.result = event.result as unknown as JsonValue
        if ('images' in event && event.images !== undefined) call.images = event.images
      } else if (event.result !== undefined) {
        const generic = genericTrace(call, event.result as unknown as JsonValue)
        generic.state = 'failed'
        if ('images' in event) generic.images = event.images
        calls[calls.indexOf(call)] = generic
      }
    } else if ((event.kind === 'operation-observed' || event.kind === 'operation-failed') && event.processes) {
      for (const closed of event.processes) {
        for (const call of calls) {
          if (call.state === 'skipped' || !isLibraryToolTrace(call) || closed.targetId && closed.targetId !== call.environmentTool?.targetId) continue
          const name = call.workspace?.originalName ?? call.name
          const stdin = name === 'write_stdin'
          if (!isBuiltinLibraryTool(name, call) || !stdin && name !== 'exec_command') continue
          const value = resultObject(call.result)
          const sessionId = stdin ? call.arguments.session_id : value.session_id
          if (sessionId !== closed.sessionId) continue
          call.result = { ...value, output: [typeof value.output === 'string' ? value.output : '', closed.output].filter(Boolean).join(''),
            exit_code: closed.exitCode, signal: closed.signal, truncated: value.truncated === true || closed.truncated,
            terminated: closed.terminated, timed_out: closed.timedOut, closed: true, ...(closed.error ? { error: closed.error } : {}) }
          call.finishedAt = timestamp(event.at) ?? call.finishedAt
          if (closed.timedOut || closed.error || closed.exitCode !== 0 && !closed.terminated) call.state = 'failed'
        }
      }
    }
  }
  for (const call of calls) {
    if (run.status === 'cancelled' || run.status === 'interrupted') {
      if (call.state === 'queued' || call.state === 'running') {
        call.state = run.status
      }
    } else if (run.status === 'failed') {
      if (call.state === 'queued') call.state = 'skipped'
      else if (call.state === 'running') call.state = 'failed'
    }
  }
  return calls
}
