import type { JsonValue } from '@anybox/models'
import { nativeComputerToolLimits, parseNativeComputerToolManifest } from '@anybox/computer-protocol'
import { validateUnitId } from './domain.js'

/** Unit dial-out transport: the unit long-polls for requests and posts replies. Rules here are pure. */
export interface UnitRequest { readonly requestId: string; readonly kind: string; readonly payload: JsonValue }
export interface UnitReplyError { readonly code: string; readonly name?: string; readonly message?: string; readonly category?: string }
export type UnitReply = { readonly requestId: string; readonly value: JsonValue } | { readonly requestId: string; readonly error: UnitReplyError }
/** What a unit declares on every poll; the harness server answers `info` from it without a round trip. */
export interface UnitRegistration {
  readonly unitId: string
  readonly bootId: string
  readonly platform: string
  readonly architecture: string
  readonly waitMs: number
  /** Bounded opaque metadata; transport does not interpret or grant capabilities. */
  readonly capabilities?: JsonValue
}
export interface UnitConnection extends Omit<UnitRegistration, 'waitMs'> {
  readonly attachmentId: string
  readonly lastSeenAt: string
  readonly polling: boolean
}
export type UnitTransportErrorCode = 'unit-transport-invalid' | 'unit-unavailable' | 'unit-claimed-unavailable' | 'unit-reply-timeout' | 'unit-request-aborted' | 'unit-transport-closed'
export function transportError(code: UnitTransportErrorCode): Error & { readonly code: UnitTransportErrorCode } {
  return Object.assign(new Error(code), { name: 'UnitTransportError', code })
}
export function isTransportError(error: unknown): error is Error & { readonly code: UnitTransportErrorCode } {
  return error instanceof Error && error.name === 'UnitTransportError' && 'code' in error
}
export const transportLimits = Object.freeze({
  /** A poll returns an empty batch after this long without requests. */
  maxWaitMs: 30_000, defaultWaitMs: 20_000,
  /** A request nobody claimed within this window is reported unavailable; the caller's own retry policy applies. */
  claimTimeoutMs: 10_000,
  /** A claimed request whose reply never arrives; unit-side waits are shorter than this. */
  replyTimeoutMs: 60_000,
  /** A unit that neither polls nor has polled within this window counts as disconnected. */
  staleAfterMs: 45_000,
  maxRepliesPerPost: 256, maxRequestsPerPoll: 64,
  maxCapabilityBytes: 8_192,
  maxPollBodyBytes: nativeComputerToolLimits.maxBytes + 64,
  maxAttachBodyBytes: nativeComputerToolLimits.maxBytes + 65_536,
})
export const unitCapabilitiesHeader = 'x-anybox-unit-capabilities'

function capabilities(value: unknown): JsonValue {
  // Larger native directories are allowed only as one validated, data-only field.
  if (value && typeof value === 'object' && 'computerTools' in value) {
    const native = value.computerTools
    if (native && typeof native === 'object' && 'schemaVersion' in native && native.schemaVersion === 2) {
      const directory = parseNativeComputerToolManifest(native)
      if (!directory || Object.keys(value).length !== 1) throw transportError('unit-transport-invalid')
      return Object.freeze({ computerTools: directory }) as unknown as JsonValue
    }
  }
  let remaining = 2_048
  const copy = (input: unknown, depth: number): JsonValue => {
    if (--remaining < 0 || depth > 16) throw transportError('unit-transport-invalid')
    if (input === null || typeof input === 'boolean') return input
    if (typeof input === 'string' && input.length <= transportLimits.maxCapabilityBytes) return input
    if (typeof input === 'number' && Number.isFinite(input)) return input
    if (Array.isArray(input) && input.length <= 256) return Object.freeze(input.map(item => copy(item, depth + 1))) as JsonValue
    if (input && typeof input === 'object' && Object.getPrototypeOf(input) === Object.prototype) {
      const entries = Object.entries(input)
      if (entries.length <= 256 && entries.every(([key]) => key.length <= 256)) return Object.freeze(Object.fromEntries(entries.map(([key, item]) => [key, copy(item, depth + 1)])))
    }
    throw transportError('unit-transport-invalid')
  }
  const result = copy(value, 0)
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > transportLimits.maxCapabilityBytes) throw transportError('unit-transport-invalid')
  return result
}
/** Optional header keeps new workers compatible with hosts that ignore capability reports. */
export function parseUnitCapabilitiesHeader(value: string | readonly string[] | undefined): JsonValue | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > transportLimits.maxCapabilityBytes) throw transportError('unit-transport-invalid')
  try { return capabilities(JSON.parse(value)) } catch { throw transportError('unit-transport-invalid') }
}
function text(value: unknown, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\0-\x1f\x7f]/.test(value)) throw transportError('unit-transport-invalid')
  return value
}
export function validateUnitRegistration(value: unknown): UnitRegistration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw transportError('unit-transport-invalid')
  const input = value as Record<string, unknown>
  if (Object.keys(input).some(key => !['unitId', 'bootId', 'platform', 'architecture', 'waitMs', 'capabilities'].includes(key))) throw transportError('unit-transport-invalid')
  let unitId: string
  try { unitId = validateUnitId(input.unitId) } catch { throw transportError('unit-transport-invalid') }
  const waitMs = input.waitMs === undefined ? transportLimits.defaultWaitMs : input.waitMs
  if (!Number.isSafeInteger(waitMs) || (waitMs as number) < 0 || (waitMs as number) > transportLimits.maxWaitMs) throw transportError('unit-transport-invalid')
  return Object.freeze({ unitId, bootId: text(input.bootId), platform: text(input.platform, 64), architecture: text(input.architecture, 64), waitMs: waitMs as number,
    ...(input.capabilities === undefined ? {} : { capabilities: capabilities(input.capabilities) }) })
}
export function validateUnitReply(value: unknown): UnitReply {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw transportError('unit-transport-invalid')
  const reply = value as Record<string, unknown>, requestId = text(reply.requestId)
  const keys = Object.keys(reply)
  if ('error' in reply) {
    if (keys.some(key => key !== 'requestId' && key !== 'error')) throw transportError('unit-transport-invalid')
    const error = reply.error
    if (!error || typeof error !== 'object' || Array.isArray(error)) throw transportError('unit-transport-invalid')
    const detail = error as Record<string, unknown>
    if (Object.keys(detail).some(key => !['code', 'name', 'message', 'category'].includes(key))) throw transportError('unit-transport-invalid')
    const optional = (key: 'name' | 'message' | 'category') => detail[key] === undefined ? {} : { [key]: text(detail[key], 4096) }
    return Object.freeze({ requestId, error: Object.freeze({ code: text(detail.code, 128), ...optional('name'), ...optional('message'), ...optional('category') }) })
  }
  if (keys.some(key => key !== 'requestId' && key !== 'value') || !('value' in reply)) throw transportError('unit-transport-invalid')
  return Object.freeze({ requestId, value: reply.value as JsonValue })
}
export function validateUnitReplies(value: unknown): readonly UnitReply[] {
  if (!Array.isArray(value) || value.length > transportLimits.maxRepliesPerPost) throw transportError('unit-transport-invalid')
  const replies = value.map(validateUnitReply)
  if (new Set(replies.map(reply => reply.requestId)).size !== replies.length) throw transportError('unit-transport-invalid')
  return Object.freeze(replies)
}
/** Connectivity is a derived view of the last poll, never a durable fact. */
export function unitConnected(connection: UnitConnection | undefined, now: string, staleAfterMs = transportLimits.staleAfterMs): boolean {
  if (!connection) return false
  if (connection.polling) return true
  const seen = Date.parse(connection.lastSeenAt), current = Date.parse(now)
  return !Number.isNaN(seen) && !Number.isNaN(current) && current - seen < staleAfterMs
}
