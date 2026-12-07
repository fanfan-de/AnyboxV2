import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

// Development probe transport, not a production Provider. Never expose native payloads in errors.
export const probeError = code => Object.assign(new Error(code), { code })

export function openJsonRpcProcess({ command, args = [], cwd, env, signal, timeoutMs = 15_000,
  maxFrameBytes = 1024 * 1024, maxEvents = 256, shutdownMs = 1000,
  maxServerRequests = 32, maxServerRequestIds = 1024, maxPendingRequests = 128, maxWatchers = 128 }) {
  for (const limit of [timeoutMs, maxFrameBytes, maxEvents, shutdownMs, maxServerRequests, maxServerRequestIds, maxPendingRequests, maxWatchers]) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw probeError('invalid-limit')
  }
  if (process.platform === 'win32') throw probeError('process-groups-unavailable')
  if (signal?.aborted) throw probeError('aborted')
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let ended = false, fault, closing, nextId = 1, sequence = 0, buffer = ''
  const pending = new Map(), watchers = new Set(), events = [], serverJobs = new Set(), serverIds = new Set()
  const callbacks = new AbortController()
  let onRequest = () => ({ error: { code: -32601, message: 'Unsupported probe request' } })
  const fail = error => {
    fault ??= error
    for (const entry of pending.values()) entry.reject(fault)
    for (const entry of [...watchers]) entry.reject(fault)
    callbacks.abort()
  }
  const aborted = () => fail(probeError('aborted'))
  signal?.addEventListener('abort', aborted, { once: true })
  child.on('error', () => fail(probeError('spawn-failed')))
  child.on('close', () => { ended = true; fail(probeError('process-exited')) })
  child.stdin.on('error', () => fail(probeError('transport-closed')))
  child.stdout.on('error', () => fail(probeError('transport-closed')))
  // Drain diagnostics without retaining or printing credentials, paths or arbitrary native output.
  child.stderr.on('data', () => {})
  child.stderr.on('error', () => {})

  function send(value) {
    if (fault || closing) throw fault ?? probeError('transport-closed')
    let frame
    try { frame = JSON.stringify(value) + '\n' } catch { throw probeError('invalid-frame') }
    if (Buffer.byteLength(frame) > maxFrameBytes || child.stdin.writableLength > maxFrameBytes) throw probeError('frame-limit')
    child.stdin.write(frame)
  }
  function accept(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw probeError('invalid-frame')
    const hasId = Object.hasOwn(message, 'id')
    if (hasId && !(typeof message.id === 'string' && message.id.length > 0 && message.id.length <= 256 ||
      typeof message.id === 'number' && Number.isSafeInteger(message.id))) throw probeError('invalid-frame')
    if (typeof message.method === 'string') {
      if (!message.method || Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error')) throw probeError('invalid-frame')
      if (hasId) {
        if (serverIds.has(message.id)) throw probeError('server-request-reused')
        if (serverJobs.size >= maxServerRequests || serverIds.size >= maxServerRequestIds) throw probeError('server-request-limit')
        serverIds.add(message.id)
        const handler = onRequest
        const job = Promise.resolve().then(() => {
          // Faults in the same input chunk close admission before queued handlers run.
          if (!fault && !closing) return handler(message, callbacks.signal)
        }).then(reply => {
          if (fault || closing) return
          if (!reply || typeof reply !== 'object' || Array.isArray(reply) ||
            Object.hasOwn(reply, 'result') === Object.hasOwn(reply, 'error')) throw probeError('server-request-failed')
          // The callback may supply a result or error, never a different request identity.
          send(Object.hasOwn(reply, 'result') ? { id: message.id, result: reply.result } : { id: message.id, error: reply.error })
        }).catch(() => fail(probeError('server-request-failed'))).finally(() => serverJobs.delete(job))
        serverJobs.add(job)
      } else {
        const event = { sequence: ++sequence, method: message.method, params: message.params }
        events.push(event)
        if (events.length > maxEvents) events.shift()
        for (const watcher of [...watchers]) watcher.inspect(event)
      }
    } else if (hasId) {
      if (Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error')) throw probeError('invalid-frame')
      const entry = pending.get(message.id)
      if (!entry) return // Late responses never re-send an uncertain request.
      if (Object.hasOwn(message, 'error')) entry.reject(probeError('rpc-error'))
      else if (Object.hasOwn(message, 'result')) entry.resolve(message.result)
      else throw probeError('invalid-frame')
    } else throw probeError('invalid-frame')
  }
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    if (fault || closing) return
    buffer += chunk
    try {
      let end
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1)
        if (Buffer.byteLength(line) > maxFrameBytes) throw probeError('frame-limit')
        if (line.trim()) accept(JSON.parse(line))
      }
      if (Buffer.byteLength(buffer) > maxFrameBytes) throw probeError('frame-limit')
    } catch (error) {
      const codes = new Set(['frame-limit', 'server-request-reused', 'server-request-limit'])
      fail(probeError(codes.has(error.code) ? error.code : 'invalid-frame'))
    }
  })

  function request(method, params = {}) {
    if (fault || closing) return Promise.reject(fault ?? probeError('transport-closed'))
    if (pending.size >= maxPendingRequests) return Promise.reject(probeError('request-limit'))
    const id = nextId++
    return new Promise((resolve, reject) => {
      const finish = callback => value => { clearTimeout(timer); pending.delete(id); callback(value) }
      const timer = setTimeout(() => entry.reject(probeError('request-timeout')), timeoutMs)
      const entry = { resolve: finish(resolve), reject: finish(reject) }
      pending.set(id, entry)
      try { send({ id, method, params }) } catch (error) { entry.reject(error) }
    })
  }
  function waitEvent(method, predicate = () => true, after = sequence) {
    if (fault || closing) return Promise.reject(fault ?? probeError('transport-closed'))
    if (watchers.size >= maxWatchers) return Promise.reject(probeError('watcher-limit'))
    if (events.length && after < events[0].sequence - 1) return Promise.reject(probeError('event-cursor-expired'))
    return new Promise((resolve, reject) => {
      const finish = callback => value => { clearTimeout(timer); watchers.delete(watcher); callback(value) }
      const timer = setTimeout(() => watcher.reject(probeError('event-timeout')), timeoutMs)
      const watcher = { reject: finish(reject), inspect: event => {
        try { if (event.sequence > after && event.method === method && predicate(event.params)) finish(resolve)(event.params) }
        catch { watcher.reject(probeError('invalid-event')) }
      } }
      watchers.add(watcher)
      for (const event of events) { watcher.inspect(event); if (!watchers.has(watcher)) break }
    })
  }
  function groupGone() {
    if (!child.pid) return ended
    try { process.kill(-child.pid, 0); return false } catch (error) { return error.code === 'ESRCH' }
  }
  function killGroup(kind) {
    if (!child.pid || groupGone()) return
    try { process.kill(-child.pid, kind) } catch (error) { if (error.code !== 'ESRCH') throw probeError('exit-unknown') }
  }
  async function waitGone() {
    const deadline = Date.now() + shutdownMs
    while (!(ended && groupGone()) && Date.now() < deadline) await delay(10)
    return ended && groupGone()
  }
  function close() {
    if (closing) return closing
    closing = (async () => {
      fail(probeError('transport-closed'))
      try { child.stdin.end() } catch { /* Still terminate and prove ownership below. */ }
      let forced = false
      try {
        if (!(await waitGone())) { forced = true; killGroup('SIGTERM') }
        if (!(await waitGone())) killGroup('SIGKILL')
        if (!(await waitGone())) return { state: 'unknown', forced }
        const callbacksDeadline = Date.now() + shutdownMs
        while (serverJobs.size && Date.now() < callbacksDeadline) await delay(10)
        if (serverJobs.size) return { state: 'unknown', forced }
        return { state: child.pid ? 'exited' : 'not-started', forced }
      } catch { return { state: 'unknown', forced } }
      finally { signal?.removeEventListener('abort', aborted); buffer = ''; events.length = 0; serverIds.clear() }
    })()
    return closing
  }
  return { request, notify: (method, params = {}) => send({ method, params }), waitEvent, close,
    get sequence() { return sequence }, setRequestHandler: handler => { onRequest = handler } }
}
