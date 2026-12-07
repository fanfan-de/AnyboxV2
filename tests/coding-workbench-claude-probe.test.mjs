import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, chmod, access, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inspectClaude, probeClaude, runClaudeProbeSession } from '../scripts/coding-workbench/claude-probe.mjs'

const unix = { skip: process.platform === 'win32' }
const pending = () => new Promise(() => {})
const fakeQuery = (body, state = {}, code = "process.stdout.write('ready'); setInterval(() => {}, 1000)") => options => {
  state.options = options.options
  return {
    close() { state.closed = true },
    async *[Symbol.asyncIterator]() {
      const child = options.options.spawnClaudeCodeProcess({ command: process.execPath, args: ['-e', code], cwd: process.cwd(), env: process.env })
      state.pid = child.pid
      await once(child.stdout, 'data')
      yield* body(options.options, child)
    },
  }
}
const argumentsFor = queryFactory => ({ queryFactory, executable: process.execPath, cwd: tmpdir(), configDirectory: tmpdir(), prompt: 'probe', expectedText: 'fixture', approval: 'none', timeoutMs: 2_000, cleanupTimeoutMs: 2_000 })
const absentGroup = pid => assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' })

test('Claude static probe reads metadata without starting even an explicitly executable file', unix, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-p0-static-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const marker = join(directory, 'started'), executable = join(directory, 'claude')
  await writeFile(executable, `#!/bin/sh\ntouch '${marker}'\n`); await chmod(executable, 0o700)
  const report = await probeClaude({ executable })
  assert.equal(report.executable.available, true)
  assert.equal(report.cleanup.state, 'not-started')
  assert.ok(report.checks.filter(item => item.name !== 'sdk-package').every(item => item.status === 'not-tested'))
  await assert.rejects(access(marker), { code: 'ENOENT' })
  assert.ok(!JSON.stringify(report).includes(directory))
})

test('Claude explicit missing binary never silently falls back to a different native instance', async () => {
  const report = await inspectClaude({ executable: '/anybox-probe-missing/binary', env: { PATH: '' } })
  assert.equal(report.path, null)
  assert.equal(report.source, 'explicit')
})

test('Claude live probe requires explicit isolated native storage and rejects ordinary HOME config', unix, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-p0-isolation-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const report = await probeClaude({ live: true, executable: process.execPath, cwd: directory, env: { HOME: directory, PATH: '' } })
  assert.equal(report.cleanup.state, 'not-started')
  assert.ok(report.checks.filter(item => item.name !== 'sdk-package').every(item => item.status === 'blocked' && item.reason === 'isolated-directories-required'))
  const ordinaryConfig = join(directory, '.claude'); await mkdir(ordinaryConfig)
  const ordinary = await probeClaude({ live: true, executable: process.execPath, cwd: directory, configDirectory: ordinaryConfig, env: { HOME: directory, PATH: '' } })
  assert.equal(ordinary.cleanup.state, 'not-started')
  assert.ok(ordinary.checks.some(item => item.reason === 'isolated-directories-required'))
})

test('Claude does not equate SDK result or iterator completion with actual process exit', unix, async () => {
  const state = {}
  const result = await runClaudeProbeSession(argumentsFor(fakeQuery(async function* () {
    yield { type: 'system', subtype: 'init', session_id: 'private-session', claude_code_version: '2.1.301' }
    yield { type: 'result', subtype: 'success', result: 'fixture' }
  }, state)))
  assert.equal(result.resultSuccess, true)
  assert.equal(result.matchedText, true)
  assert.equal(result.cleanup, 'exited')
  assert.equal(result.processCount, 1)
  assert.equal(state.closed, true)
  absentGroup(state.pid)
  assert.equal(state.options.env.HOME, process.env.HOME)
  assert.equal(state.options.permissionMode, 'default')
  assert.deepEqual(state.options.settingSources, [])
  assert.deepEqual(state.options.tools, [])
})

test('Claude timeout terminates the owned group even when SDK iteration and close never cooperate', unix, async () => {
  const state = {}
  const started = Date.now()
  const result = await runClaudeProbeSession({ ...argumentsFor(fakeQuery(async function* () { await pending() }, state)), timeoutMs: 250 })
  assert.equal(result.timedOut, true)
  assert.equal(result.resultSeen, false)
  assert.equal(result.cleanup, 'exited')
  assert.ok(Date.now() - started < 5_000)
  absentGroup(state.pid)
})

test('Claude reaps owned group descendants after the direct native child already exited', unix, async () => {
  const state = {}
  const query = fakeQuery(async function* (_options, child) {
    if (child.exitCode === null && child.signalCode === null) await once(child, 'close')
    yield { type: 'result', subtype: 'success', result: 'fixture' }
  }, state, "const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(() => {}, 1000)'],{stdio:'ignore'}); child.unref(); process.stdout.write('ready');")
  const result = await runClaudeProbeSession(argumentsFor(query))
  assert.equal(result.resultSuccess, true)
  assert.equal(result.cleanup, 'exited')
  absentGroup(state.pid)
})

test('Claude abort before query admission does not start or import a native process', unix, async () => {
  const controller = new AbortController(); controller.abort()
  let queried = false
  const result = await runClaudeProbeSession({ ...argumentsFor(() => { queried = true; throw Error('unexpected') }), signal: controller.signal })
  assert.equal(queried, false)
  assert.equal(result.cancelled, true)
  assert.equal(result.cleanup, 'not-started')
})

test('Claude approval denial preserves the native request and never grants a permission', unix, async () => {
  let decision; const fixture = join(tmpdir(), 'fixture')
  const result = await runClaudeProbeSession({ ...argumentsFor(fakeQuery(async function* (options) {
    decision = await options.canUseTool('Write', { file_path: fixture, content: 'not returned' }, { signal: new AbortController().signal })
    yield { type: 'result', subtype: 'success', result: 'denied' }
  })), approval: 'deny', expectedWritePath: fixture })
  assert.equal(decision.behavior, 'deny')
  assert.equal(result.approvals, 1)
  assert.equal(result.answeredDenials, 1)
  assert.equal(result.cleanup, 'exited')
  assert.ok(!JSON.stringify(result).includes('/private/fixture'))
})

test('Claude approval cancellation settles the held original callback and joins its process', unix, async () => {
  const state = {}, fixture = join(tmpdir(), 'fixture'); let decision
  const result = await runClaudeProbeSession({ ...argumentsFor(fakeQuery(async function* (options) {
    decision = await options.canUseTool('Write', { file_path: fixture }, { signal: new AbortController().signal })
  }, state)), approval: 'cancel', expectedWritePath: fixture })
  assert.equal(result.approvals, 1)
  assert.equal(result.approvalAborted, true)
  assert.equal(decision.behavior, 'deny')
  assert.equal(result.cleanup, 'exited')
  absentGroup(state.pid)
})

test('Claude does not count another tool or file as the fixture approval', unix, async () => {
  const fixture = join(tmpdir(), 'fixture'), decisions = []
  const result = await runClaudeProbeSession({ ...argumentsFor(fakeQuery(async function* (options) {
    const context = { signal: new AbortController().signal }
    decisions.push(await options.canUseTool('Bash', { file_path: fixture }, context))
    decisions.push(await options.canUseTool('Write', { file_path: `${fixture}-other` }, context))
    yield { type: 'result', subtype: 'success', result: 'denied' }
  })), approval: 'deny', expectedWritePath: fixture })
  assert.equal(result.approvals, 0)
  assert.equal(result.answeredDenials, 0)
  assert.equal(result.unexpectedApprovals, 2)
  assert.ok(decisions.every(value => value.behavior === 'deny'))
})

const fakeProtocolQuery = (state, initialize = async () => ({ models: [], commands: [], claude_code_version: '2.1.301' })) => input => {
  state.options = input.options
  state.input = input.prompt[Symbol.asyncIterator]().next()
  return {
    close() { state.closed = true },
    async initializationResult() {
      const child = input.options.spawnClaudeCodeProcess({ command: process.execPath,
        args: ['-e', "process.stdout.write('ready'); process.stdin.resume(); setInterval(() => {}, 1000)"], cwd: process.cwd(), env: process.env })
      state.pid = child.pid
      await once(child.stdout, 'data')
      child.stdin.write(JSON.stringify({ type: 'control_request', request: { subtype: 'initialize' } }) + '\n')
      return initialize(child, input)
    },
    async *[Symbol.asyncIterator]() { throw Error('protocol probe must use only initializationResult') },
  }
}

test('Claude protocol handshake never yields or sends a user message and closes the owned process', unix, async () => {
  const state = {}
  const result = await runClaudeProbeSession({ ...argumentsFor(fakeProtocolQuery(state)), protocolOnly: true })
  assert.equal(result.initializationConfirmed, true)
  assert.equal(result.nativeVersion, '2.1.301')
  assert.equal(result.submittedMessages, 0)
  assert.equal(result.protocolCommandRejected, false)
  assert.equal(result.resultSeen, false)
  assert.equal(result.cleanup, 'exited')
  assert.equal(state.options.persistSession, false)
  assert.deepEqual(state.options.tools, [])
  assert.deepEqual(await state.input, { value: undefined, done: true })
  absentGroup(state.pid)
})

test('Claude protocol transport rejects a user frame even if a broken SDK attempts it', unix, async () => {
  const state = {}
  const result = await runClaudeProbeSession({ ...argumentsFor(fakeProtocolQuery(state, async child => {
    child.stdin.write(JSON.stringify({ type: 'user', message: { content: 'must-not-send-secret' } }) + '\n')
    return { models: [], commands: [] }
  })), protocolOnly: true })
  assert.equal(result.protocolCommandRejected, true)
  assert.equal(result.initializationConfirmed, false)
  assert.equal(result.submittedMessages, 0)
  assert.equal(result.cleanup, 'exited')
  assert.doesNotMatch(JSON.stringify(result), /must-not-send-secret/)
  absentGroup(state.pid)
})

test('Claude protocol transport refuses model-capable control commands', unix, async () => {
  const state = {}
  const result = await runClaudeProbeSession({ ...argumentsFor(fakeProtocolQuery(state, async child => {
    child.stdin.write(JSON.stringify({ type: 'control_request', request: { subtype: 'mcp_call', params: { secret: 'not-for-report' } } }) + '\n')
  })), protocolOnly: true })
  assert.equal(result.protocolCommandRejected, true)
  assert.equal(result.cleanup, 'exited')
  assert.doesNotMatch(JSON.stringify(result), /not-for-report/)
})

test('Claude protocol transport refuses user input terminated by EOF or passed to end', unix, async () => {
  for (const write of [child => {
    child.stdin.write('{"type":"us')
    child.stdin.write('er","message":{"content":"must-not-send"}}')
    child.stdin.end()
  }, child => child.stdin.end('{"type":"user","message":{"content":"must-not-send"}}\n')]) {
    const state = {}
    const result = await runClaudeProbeSession({ ...argumentsFor(fakeProtocolQuery(state, async child => {
      write(child)
      return { models: [], commands: [] }
    })), protocolOnly: true })
    assert.equal(result.protocolCommandRejected, true)
    assert.equal(result.initializationConfirmed, false)
    assert.equal(result.submittedMessages, 0)
    assert.equal(result.cleanup, 'exited')
    absentGroup(state.pid)
  }
})

test('Claude protocol initialization timeout drains its child and closes the empty input stream', unix, async () => {
  const state = {}
  const result = await runClaudeProbeSession({ ...argumentsFor(fakeProtocolQuery(state, pending)), protocolOnly: true, timeoutMs: 250 })
  assert.equal(result.timedOut, true)
  assert.equal(result.initializationConfirmed, false)
  assert.equal(result.submittedMessages, 0)
  assert.equal(result.cleanup, 'exited')
  assert.deepEqual(await state.input, { value: undefined, done: true })
  absentGroup(state.pid)
})

test('Claude protocol probe rejects mixed modes and default config before starting', unix, async () => {
  await assert.rejects(probeClaude({ live: true, protocolOnly: true }), /Choose one probe mode/)
  const report = await probeClaude({ protocolOnly: true, executable: process.execPath })
  assert.equal(report.cleanup.state, 'not-started')
  assert.equal(report.checks.find(check => check.name === 'initialize').reason, 'isolated-directories-required')
  assert.ok(report.checks.filter(check => ['completion', 'resume', 'approval-denial', 'approval-cancel'].includes(check.name))
    .every(check => check.status === 'not-tested' && check.reason === 'model-probe-required'))
})

test('Claude SDK startup failure returns a bounded outcome without native error content', unix, async () => {
  const result = await runClaudeProbeSession(argumentsFor(() => ({
    close() {},
    async *[Symbol.asyncIterator]() {
      // A native adapter may fail after query() accepted its options.
      throw Error('example-token-must-not-be-returned')
    },
  })))
  assert.equal(result.iteratorFailed, true)
  assert.equal(result.cleanup, 'not-started')
  assert.equal(result.processCount, 0)
  assert.ok(!JSON.stringify(result).includes('example-token'))
})

test('Claude authentication evidence uses only the native error enum', unix, async () => {
  const result = await runClaudeProbeSession(argumentsFor(fakeQuery(async function* () {
    yield { type: 'assistant', error: 'authentication_failed', message: { content: 'secret-not-for-report' } }
    yield { type: 'result', subtype: 'success', is_error: true, result: 'secret-not-for-report' }
  })))
  assert.equal(result.authenticationRequired, true)
  assert.equal(result.resultSuccess, false)
  assert.equal(result.cleanup, 'exited')
  assert.doesNotMatch(JSON.stringify(result), /secret-not-for-report/)
})

test('Claude OS spawn error reports no started process and does not wait forever for exit', unix, async () => {
  const result = await runClaudeProbeSession(argumentsFor(input => ({
    close() {},
    async *[Symbol.asyncIterator]() {
      input.options.spawnClaudeCodeProcess({ command: '/anybox-probe-missing/native', args: [], env: process.env })
      await pending()
    },
  })))
  assert.equal(result.processError, true)
  assert.equal(result.processCount, 0)
  assert.equal(result.cleanup, 'not-started')
})

test('Claude rejects late SDK spawning after cancellation', unix, async () => {
  let options
  const result = await runClaudeProbeSession({ ...argumentsFor(input => {
    options = input.options
    return { close() {}, async *[Symbol.asyncIterator]() { await pending() } }
  }), timeoutMs: 100 })
  assert.equal(result.cleanup, 'not-started')
  assert.throws(() => options.spawnClaudeCodeProcess({ command: process.execPath, args: [] }), /probe-spawn-closed/)
})

test('Claude bounds protocol output and discards native output from evidence', unix, async () => {
  const state = {}
  const query = fakeQuery(async function* () { await pending() }, state, "process.stdout.write('x'.repeat(2 * 1024 * 1024)); setInterval(() => {}, 1000)")
  const result = await runClaudeProbeSession(argumentsFor(query))
  assert.equal(result.protocolOverflow, true)
  assert.equal(result.cleanup, 'exited')
  assert.ok(JSON.stringify(result).length < 1_000)
  absentGroup(state.pid)
})
