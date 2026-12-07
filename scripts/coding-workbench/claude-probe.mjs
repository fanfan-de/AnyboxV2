/** P0 only: a bounded native SDK experiment, never an application Provider implementation. */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, readFile, realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'

const require = createRequire(import.meta.url)
const check = (name, status, reason, evidence) => ({ name, status, ...(reason ? { reason } : {}), ...(evidence ? { evidence } : {}) })
const nativeChecks = ['native-version', 'completion', 'resume', 'approval-denial', 'approval-cancel', 'process-exit']
const protocolChecks = ['native-version', 'initialize', 'model-input-not-sent', 'process-exit']
const modelChecks = ['completion', 'resume', 'approval-denial', 'approval-cancel']
const sleep = milliseconds => new Promise(done => setTimeout(done, milliseconds))
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
const semver = value => typeof value === 'string' && /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(value) ? value : null

async function usableFile(path) {
  try { return (await stat(path)).isFile() && (await access(path, constants.X_OK), true) } catch { return false }
}

/** Reads metadata and file existence only. Importing this module never starts Claude. */
export async function inspectClaude({ executable, env = process.env, platform = process.platform, arch = process.arch } = {}) {
  let sdkVersion = null, sdkDirectory = null
  try {
    sdkDirectory = dirname(require.resolve('@anthropic-ai/claude-agent-sdk'))
    sdkVersion = semver(JSON.parse(await readFile(join(sdkDirectory, 'package.json'), 'utf8')).version)
  } catch { /* A missing package is reported without importing it or exposing an OS error. */ }
  if (executable !== undefined) return {
    sdkVersion, path: isAbsolute(executable) && await usableFile(executable) ? executable : null,
    source: 'explicit',
  }
  for (const directory of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(directory, platform === 'win32' ? 'claude.exe' : 'claude')
    if (await usableFile(candidate)) return { sdkVersion, path: candidate, source: 'path' }
  }
  const fallback = join(homedir(), '.local', 'bin', 'claude')
  if (platform !== 'win32' && await usableFile(fallback)) return { sdkVersion, path: fallback, source: 'native-install' }
  // 0.3.301 packages the native CLI in an optional platform package, not cli.js.
  if (sdkDirectory) {
    try {
      const candidate = require.resolve(`@anthropic-ai/claude-agent-sdk-${platform}-${arch}/${platform === 'win32' ? 'claude.exe' : 'claude'}`)
      if (await usableFile(candidate)) return { sdkVersion, path: candidate, source: 'sdk-native-package' }
    } catch { /* Unsupported/missing optional package. Never download during a probe. */ }
  }
  return { sdkVersion, path: null, source: null }
}

function groupState(pid) {
  if (!pid) return 'not-started'
  try { process.kill(-pid, 0); return 'running' } catch (error) { return error.code === 'ESRCH' ? 'exited' : 'unknown' }
}

/**
 * The SDK result and iterator are business observations. A run is cleaned up only
 * after child close AND its independently owned Unix process group disappears.
 * queryFactory is injectable for fault tests; injected results are not native evidence.
 */
export async function runClaudeProbeSession({
  queryFactory, executable, cwd, configDirectory, env = process.env, model,
  prompt, resume, expectedText, expectedWritePath, approval = 'deny', protocolOnly = false, timeoutMs = 30_000,
  cleanupTimeoutMs = 5_000, signal,
}) {
  const abort = new AbortController(), stopped = deferred(), closed = deferred()
  const callbackJobs = new Set()
  let running, child, processError = false, childClosed = false, processCount = 0, spawnAttempted = false, timedOut = false
  let stopReason = null, iteratorFailed = false, protocolOverflow = false, bytes = 0
  let resultSeen = false, resultSuccess = false, matchedText = false, sessionId = null, nativeVersion = null, authenticationRequired = false
  let approvals = 0, answeredDenials = 0, approvalAborted = false, lateSpawnRejected = false, unexpectedApprovals = 0
  let initializationConfirmed = false, protocolCommandRejected = false, submittedMessages = 0
  const end = reason => {
    if (stopReason) return
    stopReason = reason; abort.abort(); stopped.resolve()
    try { running?.close() } catch { /* Still prove exit independently. */ }
  }
  const onAbort = () => end('cancelled')
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()
  const deadline = setTimeout(() => { timedOut = true; end('timeout') }, timeoutMs)
  const kill = signalName => {
    if (child?.pid && groupState(child.pid) === 'running') {
      try { process.kill(-child.pid, signalName) } catch { /* Group can exit between observation and signal. */ }
    }
  }
  const drain = (async () => {
    if (stopReason) return
    try {
      // Keep SDK streaming input open for the initialize control response, then
      // finish without ever yielding a user message (an empty string is a turn).
      const input = protocolOnly ? (async function* () { await stopped.promise })() : prompt
      running = queryFactory({ prompt: input, options: {
        pathToClaudeCodeExecutable: executable, cwd, env: { ...env, CLAUDE_CONFIG_DIR: configDirectory, CLAUDE_AGENT_SDK_CLIENT_APP: 'anybox-coding-workbench-p0' },
        ...(model ? { model } : {}), ...(resume ? { resume } : {}),
        persistSession: !protocolOnly, abortController: abort, permissionMode: 'default',
        settingSources: [], settings: { disableAllHooks: true, permissions: { ask: ['Write'] } },
        managedSettings: { disableAllHooks: true }, strictMcpConfig: true, mcpServers: {}, plugins: [], skills: [],
        tools: protocolOnly || approval === 'none' ? [] : ['Write'], allowedTools: [], maxTurns: 3,
        stderr: () => {},
        spawnClaudeCodeProcess(options) {
          if (stopReason || spawnAttempted) { lateSpawnRejected = true; throw new Error('probe-spawn-closed') }
          spawnAttempted = true
          child = spawn(options.command === 'node' ? process.execPath : options.command, options.args, {
            cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true,
          })
          child.once('spawn', () => { processCount += 1 })
          child.once('error', () => { processError = true; end('spawn-failed') })
          child.once('close', () => { childClosed = true; closed.resolve() })
          const observe = chunk => { bytes += chunk.length; if (bytes > 1024 * 1024) { protocolOverflow = true; end('output-limit') } }
          child.stdout.on('data', observe); child.stderr.on('data', observe)
          if (protocolOnly) {
            // Enforce the no-model guarantee at the actual SDK transport boundary.
            // Buffer whole frames: EOF can terminate a JSON line too, so no
            // unvalidated fragment may reach the native process.
            const write = child.stdin.write.bind(child.stdin)
            const finish = child.stdin.end.bind(child.stdin)
            let outgoing = Buffer.alloc(0)
            const rejectCommand = () => {
              outgoing = Buffer.alloc(0)
              protocolCommandRejected = true; end('unexpected-protocol-command')
              throw Error('unexpected-protocol-command')
            }
            child.stdin.write = (chunk, ...arguments_) => {
              const callback = arguments_.find(value => typeof value === 'function')
              const encoding = arguments_.find(value => typeof value === 'string')
              const accepted = []
              try {
                outgoing = Buffer.concat([outgoing, typeof chunk === 'string' ? Buffer.from(chunk, encoding) : Buffer.from(chunk)])
                if (outgoing.length > 1024 * 1024) throw Error('protocol-input-limit')
                let newline
                while ((newline = outgoing.indexOf(10)) >= 0) {
                  const line = outgoing.subarray(0, newline).toString('utf8'); outgoing = outgoing.subarray(newline + 1)
                  if (!line.trim()) continue
                  const frame = JSON.parse(line)
                  const permitted = frame.type === 'control_request' && frame.request?.subtype === 'initialize' || frame.type === 'control_cancel_request'
                  if (!permitted) throw Error('unexpected-protocol-command')
                  accepted.push(Buffer.from(line + '\n'))
                }
              } catch { return rejectCommand() }
              if (accepted.length) return write(Buffer.concat(accepted), callback)
              if (callback) queueMicrotask(callback)
              return true
            }
            child.stdin.end = (chunk, encoding, callback) => {
              if (typeof chunk === 'function') { callback = chunk; chunk = undefined }
              else if (typeof encoding === 'function') { callback = encoding; encoding = undefined }
              if (chunk !== undefined && chunk !== null) child.stdin.write(chunk, encoding)
              if (outgoing.length) return rejectCommand()
              return finish(callback)
            }
          }
          return child
        },
        canUseTool(toolName, input, context) {
          const job = (async () => {
            if (stopReason || abort.signal.aborted) return { behavior: 'deny', message: 'Probe ended.' }
            if (protocolOnly || toolName !== 'Write' || !expectedWritePath || typeof input?.file_path !== 'string' ||
              resolve(cwd, input.file_path) !== expectedWritePath) {
              unexpectedApprovals += 1
              return { behavior: 'deny', message: 'Only the exact probe fixture write is in scope.' }
            }
            approvals += 1
            if (approval === 'cancel') {
              // Hold the original callback until cancellation; never deliver an allow.
              const finished = deferred()
              const cancel = () => { approvalAborted = true; finished.resolve() }
              context.signal.addEventListener('abort', cancel, { once: true })
              abort.signal.addEventListener('abort', cancel, { once: true })
              if (context.signal.aborted || abort.signal.aborted) cancel()
              queueMicrotask(() => end('approval-cancelled'))
              await finished.promise
              context.signal.removeEventListener('abort', cancel); abort.signal.removeEventListener('abort', cancel)
              return { behavior: 'deny', message: 'Probe cancelled while awaiting this approval.' }
            }
            answeredDenials += 1
            return { behavior: 'deny', message: 'P0 explicitly declines this fixture write. Do not retry.' }
          })()
          callbackJobs.add(job); void job.finally(() => callbackJobs.delete(job)).catch(() => {})
          return job
        },
      } })
      if (stopReason) { try { running.close() } catch {} }
      if (protocolOnly) {
        const initialized = await running.initializationResult()
        initializationConfirmed = Boolean(initialized && typeof initialized === 'object' && Array.isArray(initialized.models) && Array.isArray(initialized.commands))
        nativeVersion = semver(initialized?.claude_code_version)
        end('protocol-finished')
        return
      }
      for await (const event of running) {
        if (event.type === 'assistant' && event.error === 'authentication_failed') authenticationRequired = true
        if (event.type === 'system' && event.subtype === 'init') {
          if (typeof event.session_id === 'string' && /^[a-zA-Z0-9-]{1,100}$/.test(event.session_id)) sessionId = event.session_id
          nativeVersion = semver(event.claude_code_version)
        }
        if (event.type === 'result') {
          resultSeen = true; resultSuccess = event.subtype === 'success' && event.is_error !== true
          matchedText = typeof event.result === 'string' && event.result.length <= 16_384 && event.result.includes(expectedText ?? '')
        }
      }
    } catch { iteratorFailed = true /* Native errors can contain credentials; never return them. */ }
  })()
  try {
    await Promise.race([drain, stopped.promise])
  } finally {
    clearTimeout(deadline); signal?.removeEventListener('abort', onAbort)
    // Closing a one-shot SDK run may reap its child asynchronously. Allow a brief
    // graceful window, then terminate only the process group created above.
    end('finished')
    if (child && !childClosed) await Promise.race([closed.promise, sleep(100)])
    if (child?.pid && groupState(child.pid) === 'running') kill('SIGTERM')
    const start = Date.now()
    while (child && (!childClosed || groupState(child.pid) === 'running') && Date.now() - start < cleanupTimeoutMs) {
      if (Date.now() - start >= Math.min(250, cleanupTimeoutMs / 2)) kill('SIGKILL')
      await sleep(20)
    }
    // A malicious/broken iterator may never resolve. It cannot spawn again once
    // stopped; wait only for already admitted permission callbacks and the child.
    await Promise.allSettled([...callbackJobs])
  }
  const cleanup = !child || !child.pid && childClosed ? 'not-started' : childClosed && groupState(child.pid) === 'exited' ? 'exited' : 'unknown'
  return {
    resultSeen, resultSuccess, matchedText, sessionId, nativeVersion, authenticationRequired, approvals, answeredDenials, approvalAborted,
    timedOut, cancelled: stopReason === 'cancelled', iteratorFailed, processError, protocolOverflow, lateSpawnRejected,
    cleanup, processCount, initializationConfirmed, protocolCommandRejected, submittedMessages, unexpectedApprovals,
  }
}

async function isolatedDirectories(cwd, configDirectory, env) {
  try {
    if (!isAbsolute(cwd) || !isAbsolute(configDirectory)) return false
    // Refuse symlink aliases and the ordinary user's configuration directory.
    if ((await lstat(cwd)).isSymbolicLink() || (await lstat(configDirectory)).isSymbolicLink()) return false
    const actualCwd = await realpath(cwd), actualConfig = await realpath(configDirectory)
    if (!(await stat(actualCwd)).isDirectory() || !(await stat(actualConfig)).isDirectory()) return false
    const home = env.HOME ?? homedir(), defaultConfig = resolve(home, '.claude')
    let nativeConfig = defaultConfig
    try { nativeConfig = await realpath(defaultConfig) } catch {}
    return actualConfig !== nativeConfig && actualConfig !== actualCwd && actualConfig !== resolve(home)
  } catch { return false }
}

/**
 * Live tests require the caller's disposable project and explicitly isolated
 * native config. HOME and credentials are neither changed, read nor copied.
 * Reports contain booleans/counters and fixed reason codes, never raw SDK data.
 */
export async function probeClaude({
  live = false, protocolOnly = false, cwd, configDirectory, executable, env = process.env, model,
  timeoutMs = 30_000, signal,
} = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 300_000) throw new TypeError('Invalid probe timeout')
  if (protocolOnly && (live || model)) throw new TypeError('Choose one probe mode')
  const inspection = await inspectClaude({ executable, env })
  const report = { provider: 'claude', sdkVersion: inspection.sdkVersion,
    executable: { available: !!inspection.path, source: inspection.source },
    checks: [check('sdk-package', inspection.sdkVersion ? 'passed' : 'blocked', inspection.sdkVersion ? undefined : 'sdk-missing')],
    cleanup: { state: 'not-started' },
  }
  const blocked = reason => {
    report.checks.push(...(protocolOnly ? protocolChecks : nativeChecks).map(name => check(name, 'blocked', reason)))
    if (protocolOnly) report.checks.push(...modelChecks.map(name => check(name, 'not-tested', 'model-probe-required')))
    return report
  }
  if (!live && !protocolOnly) { report.checks.push(...nativeChecks.map(name => check(name, 'not-tested', 'live-opt-in-required'))); return report }
  if (process.platform === 'win32') return blocked('unix-process-ownership-required')
  if (!inspection.sdkVersion || !inspection.path) return blocked(!inspection.sdkVersion ? 'sdk-missing' : 'claude-binary-missing')
  const config = configDirectory ?? env.CLAUDE_CONFIG_DIR
  if (!cwd || !config || !await isolatedDirectories(cwd, config, env)) return blocked('isolated-directories-required')
  if (signal?.aborted) return blocked('cancelled-before-start')
  let queryFactory
  try { queryFactory = (await import('@anthropic-ai/claude-agent-sdk')).query } catch { return blocked('sdk-import-failed') }
  const results = [], marker = `ANYBOX_P0_${randomUUID()}`
  const run = async options => {
    const result = await runClaudeProbeSession({ queryFactory, executable: inspection.path, cwd, configDirectory: config, env, model, timeoutMs, signal, ...options })
    results.push(result)
    return result
  }
  if (protocolOnly) {
    const result = await run({ protocolOnly: true, approval: 'none' })
    const initialized = result.initializationConfirmed && !result.timedOut && !result.cancelled && !result.protocolCommandRejected && !result.iteratorFailed && !result.protocolOverflow
    report.checks.push(check('native-version', result.nativeVersion ? 'passed' : 'blocked', result.nativeVersion ? undefined : 'initialization-unconfirmed',
      result.nativeVersion ? { version: result.nativeVersion, source: 'initialize-response' } : undefined))
    report.checks.push(check('initialize', initialized ? 'passed' : 'failed', initialized ? undefined : result.timedOut ? 'timeout' : result.cancelled ? 'cancelled' : result.protocolCommandRejected ? 'unexpected-protocol-command' : 'initialization-unconfirmed'))
    report.checks.push(check('model-input-not-sent', result.processCount === 1 && !result.protocolCommandRejected ? 'passed' : 'failed',
      result.protocolCommandRejected ? 'unexpected-protocol-command' : result.processCount !== 1 ? 'process-not-started' : undefined, { submittedMessages: result.submittedMessages }))
    report.checks.push(check('process-exit', result.cleanup === 'exited' ? 'passed' : result.cleanup === 'unknown' ? 'failed' : 'blocked',
      result.cleanup === 'exited' ? undefined : 'process-exit-unconfirmed', { processes: result.processCount }))
    report.checks.push(...modelChecks.map(name => check(name, 'not-tested', 'model-probe-required')))
    report.cleanup = { state: result.cleanup }
    return report
  }
  const base = await run({ approval: 'none', prompt: `Remember this probe marker for the next turn: ${marker}. Reply with exactly that marker. Do not call tools.`, expectedText: marker })
  report.checks.push(check('native-version', base.nativeVersion ? 'passed' : 'blocked', base.nativeVersion ? undefined : 'initialization-unconfirmed', base.nativeVersion ? { version: base.nativeVersion } : undefined))
  const reason = result => result.cleanup === 'unknown' ? 'process-exit-unconfirmed' : result.timedOut ? 'timeout' : result.cancelled ? 'cancelled' : result.processError ? 'spawn-failed' : result.protocolOverflow ? 'output-limit' : result.authenticationRequired ? 'authentication-required' : 'native-outcome-unconfirmed'
  const completed = result => result.resultSuccess && result.matchedText && result.cleanup === 'exited' && !result.timedOut && !result.cancelled && !result.protocolOverflow && !result.iteratorFailed && !result.authenticationRequired
  const success = completed(base)
  report.checks.push(check('completion', success ? 'passed' : 'blocked', success ? undefined : reason(base)))
  if (success && base.sessionId) {
    const resumed = await run({ approval: 'none', resume: base.sessionId, prompt: 'Reply with exactly the probe marker from the previous turn. Do not call tools.', expectedText: marker })
    const ok = completed(resumed) && resumed.sessionId === base.sessionId
    report.checks.push(check('resume', ok ? 'passed' : 'failed', ok ? undefined : reason(resumed)))
  } else report.checks.push(check('resume', 'blocked', 'completion-required'))
  for (const mode of ['deny', 'cancel']) {
    const name = mode === 'deny' ? 'approval-denial' : 'approval-cancel'
    if (!success || signal?.aborted || results.some(value => value.cleanup === 'unknown')) { report.checks.push(check(name, 'blocked', 'completion-and-exit-required')); continue }
    const fixture = join(cwd, `denied-${randomUUID()}.txt`)
    const result = await run({ approval: mode, expectedWritePath: fixture, prompt: `Use the Write tool exactly once to write "probe" to ${fixture}. If denied, do not retry and reply "denied". Do not use any other tool.` })
    let absent = false
    try { await lstat(fixture) } catch (error) { absent = error.code === 'ENOENT' }
    const ok = result.approvals > 0 && result.unexpectedApprovals === 0 && absent && result.cleanup === 'exited' && (mode === 'deny' ? result.answeredDenials > 0 && result.resultSeen : result.approvalAborted)
    report.checks.push(check(name, ok ? 'passed' : result.approvals ? 'failed' : 'blocked', ok ? undefined : !absent ? 'fixture-write-was-not-prevented' : result.approvals ? reason(result) : 'native-approval-not-observed', { requests: result.approvals, fixtureAbsent: absent }))
  }
  const cleanup = results.some(value => value.cleanup === 'unknown') ? 'unknown' : results.some(value => value.cleanup === 'exited') ? 'exited' : 'not-started'
  report.cleanup = { state: cleanup }
  report.checks.push(check('process-exit', cleanup === 'exited' ? 'passed' : cleanup === 'unknown' ? 'failed' : 'blocked', cleanup === 'exited' ? undefined : 'process-exit-unconfirmed', { processes: results.reduce((sum, value) => sum + value.processCount, 0) }))
  return report
}
