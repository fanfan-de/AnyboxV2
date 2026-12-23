import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@nya/core'
import { ScriptCallRejection, checkProgramSyntax, scriptLimits, supportedScriptRuntime } from '../packages/app-harness/dist/core/script/domain.js'
import { createScriptEngine, probeScriptRuntime } from '../packages/app-harness/dist/core/script/engine.js'
import { scriptGlobals } from '../packages/app-harness/dist/core/script/engine-code.js'
import { createScriptsComponent } from '../packages/app-harness/dist/core/script/component.js'

// Set ANYBOX_SCRIPT_TEST_NODE to run the same programs on another Node.js, such as the oldest supported one.
const runtime = { executable: process.env.ANYBOX_SCRIPT_TEST_NODE ?? process.execPath, prefixArgs: [] }
const library = createRequire(new URL('../packages/app-harness/dist/core/script/engine.js', import.meta.url)).resolve('ses')
const sesSource = readFileSync(library, 'utf8')
const sesVersion = JSON.parse(readFileSync(join(dirname(library), '..', 'package.json'), 'utf8')).version
const identity = await probeScriptRuntime(runtime, sesVersion)
assert.ok(identity, 'the test host must have a supported script runtime')

const names = ['list', 'get', 'slow', 'refuse', 'break', 'huge']
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
function host(journal = [], signal) {
  return async (name, args) => {
    journal.push({ name, args })
    if (name === 'list') return { items: [3, 1, 2].map(id => ({ id })) }
    if (name === 'get') return { id: args.id, title: `item ${args.id}`, comments: args.id % 2 }
    if (name === 'slow') {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, args.ms ?? 300)
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('cancelled'), { category: 'cancelled' })) }, { once: true })
      })
      return { waited: args.ms ?? 300 }
    }
    if (name === 'refuse') throw new ScriptCallRejection('Arguments of refuse do not match its schema')
    if (name === 'huge') return { text: 'x'.repeat(args.bytes) }
    throw Object.assign(new Error('tool timed out'), { category: 'timeout' })
  }
}
const engines = new Set()
function engine(limits = {}, extra = {}) {
  const created = createScriptEngine({ runtime, sesSource, identity, limits, ...extra })
  engines.add(created)
  return created
}
const shared = engine()
async function run(code, options = {}) {
  const handle = (options.engine ?? shared).run({ code, tools: names, call: options.call ?? host(options.journal), signal: options.signal })
  const outcome = await handle.result
  await handle.done
  return outcome
}
test.after(async () => { for (const created of engines) await created.close() })

test('a program has no clock, random source, timer, typed array or host object', { timeout: 60000 }, async () => {
  const outcome = await run(`
    const attempt = fn => { try { return String(fn()) } catch (e) { return 'throws ' + e.name } }
    return {
      dateNow: attempt(() => Date.now()), newDate: attempt(() => new Date()), random: attempt(() => Math.random()),
      explicit: new Date(86400000).toISOString(), intl: typeof Intl,
      sorted: ['b', 'a', 'C'].sort((x, y) => x.localeCompare(y)).join(), number: (1234567.891).toLocaleString('en-US'),
      absent: ['WebAssembly', 'SharedArrayBuffer', 'Atomics', 'WeakRef', 'FinalizationRegistry', 'Temporal', 'performance', 'setTimeout', 'setInterval',
        'queueMicrotask', 'structuredClone', 'process', 'require', 'module', 'Buffer', 'fetch', 'ArrayBuffer', 'Uint8Array', 'DataView', 'Float64Array',
        'TextEncoder', 'eval', 'Function', 'Compartment', 'lockdown', 'harden', 'getStackString'].filter(name => typeof globalThis[name] !== 'undefined'),
      // A name that is not provided reads as undefined instead of throwing, and can never be assigned.
      bare: [typeof process, typeof require, typeof Buffer, typeof Uint8Array, typeof setTimeout, typeof WebAssembly, typeof fetch, typeof globalThis.process].join(),
      assign: attempt(() => { process = 1 }),
      routes: [() => Object.getPrototypeOf(Int8Array), () => new ArrayBuffer(8), () => globalThis.Float64Array, () => 'x'.normalize().buffer]
        .map(route => { try { return typeof route() } catch (e) { return e.name } }),
      globals: Object.getOwnPropertyNames(globalThis),
    }`)
  assert.deepEqual({ ...outcome.value, globals: undefined }, {
    dateNow: 'throws TypeError', newDate: 'throws TypeError', random: 'throws TypeError', explicit: '1970-01-02T00:00:00.000Z', intl: 'undefined',
    sorted: 'a,b,C', number: '1,234,567.891', absent: [], bare: Array(8).fill('undefined').join(), assign: 'throws ReferenceError',
    routes: ['TypeError', 'TypeError', 'undefined', 'undefined'], globals: undefined,
  })
  assert.deepEqual(outcome.value.globals.filter(name => !scriptGlobals.includes(name)), [], 'only allowlisted globals remain')
  for (const name of ['Object', 'Array', 'JSON', 'Math', 'Promise', 'Map', 'Set', 'Date', 'tools', 'console']) assert.ok(outcome.value.globals.includes(name), name)
})

test('a program cannot reach the host through any function or promise it is given', { timeout: 60000 }, async () => {
  const outcome = await run(`
    const out = {}
    const attempt = (name, fn) => { try { out[name] = String(fn()) } catch (e) { out[name] = 'throws ' + e.name } }
    attempt('viaTool', () => tools.list.constructor('return typeof process')())
    attempt('viaConsole', () => console.log.constructor('return typeof process')())
    attempt('viaPromise', () => tools.list({}).constructor.constructor('return typeof process')())
    attempt('viaArrow', () => (() => 0).constructor('return 1')())
    attempt('viaReflect', () => Reflect.construct(Object.getPrototypeOf(function () {}).constructor, ['return 1'])())
    attempt('viaAsync', () => Object.getPrototypeOf(async function () {}).constructor('return 1'))
    attempt('viaGenerator', () => Object.getPrototypeOf(function* () {}).constructor('yield 1'))
    attempt('viaAsyncGenerator', () => Object.getPrototypeOf(async function* () {}).constructor('yield 1'))
    attempt('pollute', () => { Object.prototype.polluted = 1; return typeof ({}).polluted })
    attempt('replaceTool', () => { tools.list = 1; return typeof tools.list })
    attempt('ownStack', () => JSON.stringify(new Error('x').stack))
    attempt('caughtStack', () => { try { null.x } catch (e) { return JSON.stringify(e.stack) } })
    attempt('prepareStackTrace', () => { Error.prepareStackTrace = (e, frames) => 'frames ' + frames.length; return JSON.stringify(new Error('y').stack) })
    return out`)
  assert.deepEqual(outcome.value, { viaTool: 'throws TypeError', viaConsole: 'throws TypeError', viaPromise: 'throws TypeError', viaArrow: 'throws TypeError',
    viaReflect: 'throws TypeError', viaAsync: 'throws TypeError', viaGenerator: 'throws TypeError', viaAsyncGenerator: 'throws TypeError',
    pollute: 'throws TypeError', replaceTool: 'throws TypeError', ownStack: '""', caughtStack: '""', prepareStackTrace: '""' })
})

test('ordinary code that the default lockdown would break still runs', { timeout: 60000 }, async () => {
  const outcome = await run(`
    const dictionary = {}
    for (const key of ['constructor', 'toString', 'hasOwnProperty', 'toLocaleString', 'valueOf']) dictionary[key] = 1
    class List extends Array { sum() { return this.reduce((a, b) => a + b, 0) } }
    const error = new Error('x'); error.name = 'Custom'; error.code = 7
    return { keys: Object.keys(dictionary).join(), sum: List.from([1, 2, 3]).sum(), error: error.name + error.code,
      sorted: [3, 1, 2].toSorted().join(), grouped: Object.groupBy([1, 2, 3], x => x % 2 ? 'odd' : 'even').odd.join() }`)
  assert.deepEqual(outcome.value, { keys: 'constructor,toString,hasOwnProperty,toLocaleString,valueOf', sum: 6, error: 'Custom7', sorted: '1,2,3', grouped: '1,3' })
})

test('a program composes tools, and the same tool results always give the same value and call order', { timeout: 60000 }, async () => {
  const code = `
    const { items } = await tools.list({ state: 'open' })
    const stale = []
    for (const item of items.sort((a, b) => a.id - b.id)) {
      const detail = await tools.get({ id: item.id })
      console.log('checked', detail.id, { odd: detail.comments === 1 })
      if (detail.comments === 0) stale.push({ id: detail.id, title: detail.title })
    }
    return { open: items.length, stale }`
  const journal = []
  const first = await run(code, { journal }), second = await run(code)
  assert.deepEqual(first, { value: { open: 3, stale: [{ id: 2, title: 'item 2' }] },
    logs: ['checked 1 {"odd":true}', 'checked 2 {"odd":false}', 'checked 3 {"odd":true}'], calls: ['list', 'get', 'get', 'get'] })
  assert.deepEqual(journal, [{ name: 'list', args: { state: 'open' } }, { name: 'get', args: { id: 1 } }, { name: 'get', args: { id: 2 } }, { name: 'get', args: { id: 3 } }])
  assert.deepEqual(second, first)
})

test('calls started together run one at a time in the order the program started them', { timeout: 60000 }, async () => {
  let active = 0, overlap = false
  const order = []
  const outcome = await run(`return (await Promise.all([3, 1, 2].map(id => tools.get({ id })))).map(item => item.id)`, { call: async (_name, args) => {
    if (active++) overlap = true
    order.push(args.id)
    await sleep(20)
    active--
    return { id: args.id }
  } })
  assert.deepEqual(outcome, { value: [3, 1, 2], logs: [], calls: ['get', 'get', 'get'] })
  assert.deepEqual(order, [3, 1, 2])
  assert.equal(overlap, false)
})

test('a call refused before registration is catchable and is not listed; an unknown name is an ordinary TypeError', { timeout: 60000 }, async () => {
  assert.deepEqual(await run(`try { await tools.refuse({ a: 1 }) } catch (e) { return [e.name, e.message, (await tools.get({ id: 4 })).id] }`),
    { value: ['Error', 'Arguments of refuse do not match its schema', 4], logs: [], calls: ['get'] })
  assert.deepEqual(await run(`try { await tools.nope({}) } catch (e) { return e.name }`), { value: 'TypeError', logs: [], calls: [] })
  assert.deepEqual(await run(`try { await tools.get(function () {}) } catch (e) { return e.message }`), { value: 'Tool arguments must be a JSON object', logs: [], calls: [] })
})

test('an infrastructure failure of a nested call ends the script and rejects its result', { timeout: 60000 }, async () => {
  const handle = shared.run({ code: `try { await tools.break({}) } catch { } return 'the program must not continue'`, tools: names, call: host() })
  await assert.rejects(handle.result, { message: 'tool timed out', category: 'timeout' })
  await handle.done
})

test('execution time is limited while the program occupies its thread, not while it waits for a tool', { timeout: 120000 }, async () => {
  const limited = engine({ runMs: 400 })
  // Returning the next promise keeps the whole chain pending and can exhaust the heap before the timer fires.
  for (const code of ['while (true) {}', 'await tools.list({}); while (true) {}',
    'const spin = () => { Promise.resolve().then(spin) }; spin(); await new Promise(() => {})', `return /(a+)+$/.test('a'.repeat(40) + 'b')`]) {
    const started = performance.now()
    const outcome = await run(code, { engine: limited })
    assert.equal(outcome.error?.code, 'script-limit', code)
    assert.match(outcome.error.message, /400 ms of execution time/)
    assert.ok(performance.now() - started < 20_000)
  }
  assert.deepEqual(await run(`return (await tools.slow({ ms: 900 })).waited`, { engine: limited }), { value: 900, logs: [], calls: ['slow'] })
  assert.equal(limited.processes(), 0)
})

test('a program that exhausts memory ends only its own script process', { timeout: 180000 }, async () => {
  // The first stays within what the thread's heap limit catches; the others make V8 abort the whole script process.
  for (const code of ['const a = []; for (;;) a.push({ i: a.length })', 'return new Array(5e7).fill(1).length', `const o = {}; for (let i = 0; ; i++) o['k' + i] = i`]) {
    const outcome = await run(code)
    assert.deepEqual(outcome, { error: { code: 'script-limit', message: `The program used more memory than its ${scriptLimits.heapMiB} MiB limit` }, logs: [], calls: [] }, code)
  }
  assert.equal(shared.processes(), 0)
  assert.deepEqual(await run('return 1'), { value: 1, logs: [], calls: [] }, 'the service and the engine keep working')
})

test('stack exhaustion is an ordinary error of the program', { timeout: 60000 }, async () => {
  assert.equal((await run(`const f = () => f(); try { f() } catch (e) { return e.name }`)).value, 'RangeError')
  const outcome = await run(`const f = () => f(); f()`)
  assert.equal(outcome.error.code, 'script-exception')
  assert.match(outcome.error.message, /^RangeError: /)
})

test('a program that waits on nothing is stopped, and oversized output is refused', { timeout: 60000 }, async () => {
  assert.equal((await run(`await new Promise(() => {})`)).error.code, 'script-limit')
  assert.equal((await run(`return 'x'.repeat(100000)`)).error.code, 'script-result-too-large')
  assert.equal((await run(`return 'x'.repeat(40000000)`)).error.code, 'script-result-too-large')
  assert.match((await run(`return 10n`)).error.message, /^TypeError: /)
  assert.deepEqual(await run(`return undefined`), { value: null, logs: [], calls: [] })
  assert.deepEqual(await run(`console.log('only this')`), { value: null, logs: ['only this'], calls: [] })
})

test('calls, console output and argument size are bounded before they reach the service', { timeout: 120000 }, async () => {
  const few = engine({ calls: 5 })
  const serial = await run(`for (let i = 0; i < 1000; i++) await tools.get({ id: i }); return 'unreachable'`, { engine: few })
  assert.deepEqual(serial, { error: { code: 'script-limit', message: 'The program made more than 5 tool calls' }, logs: [], calls: ['get', 'get', 'get', 'get', 'get'] })
  const journal = []
  const flood = await run(`for (let i = 0; i < 200000; i++) tools.get({ id: i }); await new Promise(() => {})`, { engine: few, journal })
  assert.equal(flood.error.code, 'script-limit')
  assert.ok(journal.length <= 5, 'calls after the limit never reach the host')
  const noisy = await run(`for (let i = 0; i < 300000; i++) console.log('line ' + i + ' ' + 'x'.repeat(100)); return 'ok'`)
  assert.equal(noisy.value, 'ok')
  assert.equal(noisy.logs.at(-1), '[console output truncated]')
  assert.ok(Buffer.byteLength(noisy.logs.join('')) <= scriptLimits.logBytes + 64)
  assert.deepEqual(await run(`try { await tools.get({ blob: 'x'.repeat(2000000) }) } catch (e) { return e.name + ': ' + e.message }`),
    { value: 'RangeError: Tool arguments are too large', logs: [], calls: [] })
  const small = engine({ toolResultBytes: 1000 })
  const large = await run(`try { await tools.huge({ bytes: 5000 }) } catch (e) { return e.message }`, { engine: small })
  assert.match(large.value, /^The result of huge is larger than 1000 bytes/)
  assert.deepEqual(large.calls, ['huge'], 'the call ran, so it stays listed')
})

test('the isolation library refuses some texts anywhere in a program, and syntax errors are found without a process', { timeout: 60000 }, async () => {
  for (const code of [`return 'call import(x) later'`, `return 'see import.meta'`, `return 'x <!-- y'`, `let i = 3, n = 0; while (i-->0) n++; return n`, `return eval('1 + 1')`]) {
    const outcome = await run(code)
    assert.equal(outcome.error?.code, 'script-syntax', code)
    assert.equal(outcome.error.line, 1, code)
  }
  for (const code of [`return 'the important thing'`, `return 'medieval(x)'`, `let i = 3, n = 0; while (i-- > 0) n++; return n`]) assert.equal((await run(code)).error, undefined, code)
  const before = shared.processes()
  const handle = shared.run({ code: `const a = 1\nconst b = = 2\nreturn a`, tools: names, call: host() })
  assert.equal(shared.processes(), before, 'no process is started for a syntax error')
  assert.deepEqual(await handle.result, { error: { code: 'script-syntax', message: `SyntaxError: Unexpected token '='`, line: 2 }, logs: [], calls: [] })
  assert.equal(checkProgramSyntax('return await tools.x({})'), undefined)
})

test('errors report the line of the program', { timeout: 60000 }, async () => {
  const thrown = await run(`const a = 1\nconst b = 2\nnull.x\nreturn a + b`)
  assert.equal(thrown.error.code, 'script-exception')
  assert.equal(thrown.error.line, 3)
  assert.match(thrown.error.message, /^TypeError: /)
  assert.deepEqual((await run(`throw 'plain'`)).error, { code: 'script-exception', message: 'Error: plain' })
  assert.deepEqual((await run(`throw new SyntaxError('mine')`)).error.code, 'script-exception')
  assert.deepEqual(await run(`Promise.reject(new Error('never handled')); return (await tools.get({ id: 1 })).id`), { value: 1, logs: [], calls: ['get'] })
})

test('cancellation ends the script process and is reported after the in-flight call has settled', { timeout: 60000 }, async () => {
  for (const code of ['await tools.slow({ ms: 30000 }); return 1', 'while (true) {}']) {
    const controller = new AbortController()
    const handle = shared.run({ code, tools: names, call: host([], controller.signal), signal: controller.signal })
    setTimeout(() => controller.abort(), 400)
    await assert.rejects(handle.result, { category: 'cancelled' })
    await handle.done
  }
  const cancelledBeforeStart = shared.run({ code: 'return 1', tools: names, call: host(), signal: AbortSignal.abort() })
  await assert.rejects(cancelledBeforeStart.result, { category: 'cancelled' })
  await cancelledBeforeStart.done
  assert.equal(shared.processes(), 0)
})

test('a script that ends while a call is in flight waits for that call, and its failure outranks the program', { timeout: 60000 }, async () => {
  let settled = false
  const outcome = await run(`tools.slow({ ms: 500 }); tools.get({ id: 1 }); return 'early'`, { call: async name => { await sleep(500); settled = true; return { name } } })
  assert.equal(settled, true)
  assert.deepEqual(outcome, { value: 'early', logs: [], calls: ['slow'] }, 'the queued call is dropped unregistered')
  const failing = shared.run({ code: `tools.break({}); throw new Error('the program failed first')`, tools: names,
    call: async () => { await sleep(300); throw Object.assign(new Error('unknown result'), { category: 'cleanup-failure' }) } })
  await assert.rejects(failing.result, { category: 'cleanup-failure' })
  await failing.done
})

test('script processes are capped and a queued script can be cancelled', { timeout: 120000 }, async () => {
  const two = engine({ processes: 2 })
  let peak = 0
  const call = async () => { peak = Math.max(peak, two.processes()); await sleep(150); return null }
  const handles = Array.from({ length: 5 }, (_, index) => two.run({ code: `await tools.get({}); return ${index}`, tools: names, call }))
  const queued = two.run({ code: 'return 9', tools: names, call })
  queued.cancel()
  await assert.rejects(queued.result, { category: 'cancelled' })
  await queued.done
  assert.deepEqual((await Promise.all(handles.map(handle => handle.result))).map(outcome => outcome.value), [0, 1, 2, 3, 4])
  await Promise.all(handles.map(handle => handle.done))
  assert.equal(peak, 2)
  assert.equal(two.processes(), 0)
})

test('closing the engine ends running scripts and refuses new ones', { timeout: 60000 }, async () => {
  const closing = engine()
  const busy = closing.run({ code: 'while (true) {}', tools: names, call: host() })
  let settled = false
  const waiting = closing.run({ code: 'await tools.slow({ ms: 1500 }); return 1', tools: names, call: async () => { await sleep(1500); settled = true; return null } })
  await sleep(500)
  await closing.close()
  assert.equal(closing.processes(), 0, 'closing waits for the exit of every script process')
  await assert.rejects(busy.result, /closing/)
  assert.equal(settled, false)
  await assert.rejects(waiting.result, /closing/)
  assert.equal(settled, true, 'a result is reported only after the call it handed to the host has settled')
  await assert.rejects(closing.run({ code: 'return 1', tools: names, call: host() }).result, /closing/)
})

test('a missing or changed script runtime fails the call without starting the program', { timeout: 60000 }, async () => {
  const missing = { executable: join(dirname(fileURLToPath(import.meta.url)), 'no-such-node'), prefixArgs: [] }
  assert.equal(await probeScriptRuntime(missing, sesVersion), undefined)
  const reports = []
  const absent = engine({}, { runtime: missing, report: (event, detail) => reports.push({ event, detail }) })
  const outcome = await run('return 1', { engine: absent })
  assert.equal(outcome.error.code, 'script-engine-failed')
  assert.equal(absent.processes(), 0)
  assert.equal(reports[0].event, 'engine-failed')
  const other = engine({}, { identity: { ...identity, v8: '0.0.0' }, report: (event, detail) => reports.push({ event, detail }) })
  assert.equal((await run('return 1', { engine: other })).error.code, 'script-engine-failed')
  assert.ok(reports.some(report => report.event === 'identity-changed'))
  assert.equal(supportedScriptRuntime('22.12.0'), false)
  assert.equal(supportedScriptRuntime('22.13.0'), true)
  assert.equal(supportedScriptRuntime('24.1.0'), true)
})

test('the scripts component reports its engine, runs programs and ends their processes when it is removed', { timeout: 60000 }, async () => {
  const root = new Context()
  try {
    await root.installComponent(createScriptsComponent({ runtime: () => runtime }))
    const scripts = root.get('harness.scripts')
    assert.throws(() => scripts.run({ code: 'return 1', tools: [], call: host() }), /unavailable/, 'the engine is prepared by the first identity request')
    assert.deepEqual(await scripts.identity(), identity)
    const quick = scripts.run({ code: 'return (await tools.get({ id: 7 })).title', tools: names, call: host() })
    assert.deepEqual(await quick.result, { value: 'item 7', logs: [], calls: ['get'] })
    await quick.done
    const busy = scripts.run({ code: 'while (true) {}', tools: names, call: host() })
    await sleep(400)
    await root.fiber.dispose()
    await assert.rejects(busy.result, /closing/)
    await busy.done
    assert.equal(await scripts.identity(), undefined)
  } finally { await root.fiber.dispose().catch(() => {}) }

  const none = new Context()
  try {
    await none.installComponent(createScriptsComponent({ runtime: () => { throw new Error('background-runtime-unavailable') } }))
    assert.equal(await none.get('harness.scripts').identity(), undefined)
    assert.throws(() => none.get('harness.scripts').run({ code: 'return 1', tools: [], call: host() }), /unavailable/)
  } finally { await none.fiber.dispose() }
})

test('a script process exits by itself when the service is killed', { skip: process.platform === 'win32', timeout: 60000 }, async () => {
  const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
  for (const mode of ['busy', 'waiting']) {
    const service = spawn(process.execPath, [fileURLToPath(new URL('./helpers/script-engine-service.mjs', import.meta.url)), mode], { stdio: ['ignore', 'pipe', 'inherit'] })
    try {
      await new Promise((resolve, reject) => {
        service.stdout.on('data', data => { if (String(data).includes('RUNNING')) resolve() })
        service.once('exit', () => reject(new Error('the stand-in service exited early')))
      })
      const children = execFileSync('pgrep', ['-P', String(service.pid)], { encoding: 'utf8' }).trim().split('\n').map(Number)
      assert.equal(children.length, 1)
      await sleep(200)
      assert.equal(alive(children[0]), true)
      service.kill('SIGKILL')
      let gone = false
      for (let attempt = 0; attempt < 500 && !gone; attempt++) { gone = !alive(children[0]); if (!gone) await sleep(10) }
      assert.equal(gone, true, `the script process outlived a killed service while ${mode}`)
    } finally { service.kill('SIGKILL') }
  }
})
