/**
 * The three texts that run inside a script process. The process reads nothing from disk: its entry is a
 * command-line argument, and the thread entry and the isolation library arrive over the IPC channel.
 *
 * Bump the version whenever a change here alters what a program can observe; it is part of the engine identity.
 */
export const scriptBootVersion = 1

/** Language built-ins a program keeps, next to `tools` and `console`. Every other global is deleted. */
export const scriptGlobals: readonly string[] = Object.freeze([
  'Object', 'Array', 'Number', 'parseFloat', 'parseInt', 'Infinity', 'NaN', 'undefined', 'Boolean', 'String', 'Symbol', 'Date', 'Promise', 'RegExp',
  'Error', 'AggregateError', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError', 'globalThis', 'JSON', 'Math',
  'Map', 'BigInt', 'Set', 'WeakMap', 'WeakSet', 'Proxy', 'Reflect', 'Iterator', 'decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent',
  'escape', 'unescape', 'isFinite', 'isNaN', 'tools', 'console',
])

/**
 * Evaluated in the bare vm context after the isolation library. The three host functions stay in this closure,
 * never throw and never return a value; only strings, numbers and booleans cross in either direction.
 */
const bootSource = String.raw`(function (hostCall, hostLog, hostDone, namesJson, allowJson, argumentLimit) {
  'use strict'
  // The context has no console: the library must neither wrap one nor report through it.
  lockdown({ overrideTaming: 'severe', localeTaming: 'unsafe', errorTaming: 'safe', consoleTaming: 'unsafe', reporting: 'none' })
  const stackOf = typeof globalThis.getStackString === 'function' ? globalThis.getStackString : () => ''
  const names = JSON.parse(namesJson), allow = JSON.parse(allowJson)
  const pending = new Map()
  let nextId = 0
  const call = (name, args) => new Promise((resolve, reject) => {
    let text
    try { text = JSON.stringify(args === undefined ? {} : args) } catch { reject(new TypeError('Tool arguments must be JSON-serializable')); return }
    if (typeof text !== 'string') { reject(new TypeError('Tool arguments must be a JSON object')); return }
    if (text.length > argumentLimit) { reject(new RangeError('Tool arguments are too large')); return }
    const id = nextId++
    pending.set(id, { resolve, reject })
    hostCall(id, name, text)
  })
  const show = value => {
    if (typeof value === 'string') return value
    try { const text = JSON.stringify(value); return text === undefined ? String(value) : text } catch { return String(value) }
  }
  const tools = Object.create(null)
  for (const name of names) Object.defineProperty(tools, name, { value: args => call(name, args), enumerable: true })
  const log = (...parts) => { let text; try { text = parts.map(show).join(' ') } catch { text = '[unprintable]' } hostLog(text) }
  const scriptConsole = { log, info: log, warn: log, error: log, debug: log }
  const compartment = new Compartment({ __options__: true, globals: harden({ tools, console: scriptConsole }) })
  const kept = []
  for (const name of Object.getOwnPropertyNames(compartment.globalThis)) {
    if (allow.includes(name)) continue
    let gone = false
    try { gone = delete compartment.globalThis[name] } catch {}
    if (!gone) kept.push(name)
  }
  // Fail closed when a newer engine or library adds a global this allowlist cannot remove.
  if (kept.length) throw new Error('globals could not be removed: ' + kept.join(', '))
  const describe = (phase, error) => {
    try {
      const stack = error !== null && typeof error === 'object' ? stackOf(error) : ''
      return JSON.stringify({ phase, name: String(error?.name ?? 'Error').slice(0, 200), message: String(error?.message ?? error).slice(0, 2000), stack: String(stack || '').slice(0, 8000) })
    } catch { return JSON.stringify({ phase, name: 'Error', message: 'The program threw a value that could not be described', stack: '' }) }
  }
  const run = code => {
    let completion
    try { completion = compartment.evaluate('(async () => {\n' + code + '\n})()\n//# sourceURL=script.js') } catch (error) { hostDone(false, describe('evaluate', error)); return }
    Promise.resolve(completion).then(value => {
      let text
      try { text = JSON.stringify(value === undefined ? null : value) } catch (error) { hostDone(false, describe('run', error)); return }
      hostDone(true, text === undefined ? 'null' : text)
    }, error => hostDone(false, describe('run', error)))
  }
  const settle = (id, ok, text) => {
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    if (ok) entry.resolve(JSON.parse(text)); else entry.reject(new Error(text))
  }
  return harden({ run, settle })
})`

/**
 * Entry of the thread the program runs in. It builds the bare context, loads the library, and bounds what one
 * program can send: calls, console output and the returned text are capped here, before they reach the service.
 */
export const scriptThreadSource = `import { parentPort, workerData } from 'node:worker_threads'
import vm from 'node:vm'
// A rejection the program never handles must not end the thread; the program's own result decides the outcome.
process.on('unhandledRejection', () => {})
const { names, sesSource, globals, limits } = workerData
const BOOT = ${JSON.stringify(bootSource)}
const post = message => parentPort.postMessage(message)
const quiet = work => (...args) => { try { work(...args) } catch {} }
let calls = 0, logChars = 0, logsOpen = true, finished = false
const context = vm.createContext(vm.constants.DONT_CONTEXTIFY)
new vm.Script(sesSource, { filename: 'ses.js' }).runInContext(context)
const api = new vm.Script(BOOT, { filename: 'boot.js' }).runInContext(context)(
  quiet((id, name, text) => {
    if (finished || ++calls > limits.calls + 1) return
    post({ type: 'call', id: Number(id), name: String(name), text: String(text) })
  }),
  quiet(value => {
    if (finished || !logsOpen) return
    const text = String(value)
    if (logChars + text.length > limits.logBytes) { logsOpen = false; post({ type: 'log-overflow' }); return }
    logChars += text.length
    post({ type: 'log', text })
  }),
  quiet((ok, value) => {
    if (finished) return
    finished = true
    const text = String(value)
    if (ok === true && text.length > limits.resultBytes) post({ type: 'done', ok: true, large: text.length })
    else post({ type: 'done', ok: ok === true, text })
  }),
  JSON.stringify(names), JSON.stringify(globals), Number(limits.argumentBytes))
parentPort.on('message', message => {
  try {
    if (message.type === 'run') api.run(String(message.code))
    else if (message.type === 'settle') api.settle(Number(message.id), message.ok === true, String(message.text))
  } catch {}
  // Reported once the program has nothing left to run in this turn; the service stops its clock here.
  setImmediate(() => post({ type: 'idle' }))
})
const zone = Intl.DateTimeFormat().resolvedOptions()
post({ type: 'ready', node: process.versions.node, v8: process.versions.v8, icu: String(process.versions.icu), locale: zone.locale, timeZone: zone.timeZone })
`

/**
 * Entry of the script process, passed as a command-line argument. Its main thread only relays messages,
 * so it always notices a closed channel and ends the whole process, even while the program spins.
 */
export const scriptProcessSource = `import { Worker } from 'node:worker_threads'
const send = message => { try { process.send(message) } catch {} }
const die = () => process.kill(process.pid, 'SIGKILL')
process.on('disconnect', die)
const init = await new Promise(resolve => process.once('message', resolve))
const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(init.thread)), { workerData: init.data, resourceLimits: init.resourceLimits })
worker.on('message', send)
worker.on('error', error => send({ type: 'thread-error', code: String(error?.code ?? ''), message: String(error?.message ?? error).slice(0, 2000) }))
worker.on('exit', () => send({ type: 'thread-exit' }))
process.on('message', message => worker.postMessage(message))
`

/** The expression a plain start of the script runtime prints, used to learn its identity before any Run is admitted. */
export const scriptRuntimeProbe = `(() => { const zone = Intl.DateTimeFormat().resolvedOptions(); return JSON.stringify({ node: process.versions.node, v8: process.versions.v8, icu: String(process.versions.icu), locale: zone.locale, timeZone: zone.timeZone }) })()`
