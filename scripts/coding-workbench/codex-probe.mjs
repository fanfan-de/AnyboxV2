import { access, realpath, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { openJsonRpcProcess, probeError } from './json-rpc-process.mjs'

const nativeChecks = ['initialize', 'thread-scope', 'thread-read', 'model-input-not-sent', 'completion', 'resume', 'approval-denial',
  'cancel-during-approval', 'background-work', 'shared-process-isolation', 'process-exit']
const approvalMethods = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'])
const protocolMethods = new Set(['initialize', 'thread/start', 'thread/read', 'thread/loaded/list'])

// Keep the no-model mode's method boundary independently testable. A future probe
// cannot accidentally add a model, login, command/exec or write RPC to this mode.
export function protocolProbeRequest(rpc, method, params) {
  if (!protocolMethods.has(method)) throw probeError('protocol-mode-method-forbidden')
  return rpc.request(method, params)
}

export function matchesProbeApproval(request, scope, item) {
  return Boolean(scope?.turnId && scope.fixture && request.method === 'item/fileChange/requestApproval' &&
    request.params?.threadId === scope.threadId && request.params?.turnId === scope.turnId &&
    typeof request.params?.itemId === 'string' && item?.threadId === scope.threadId && item?.turnId === scope.turnId &&
    item.item?.id === request.params.itemId && item.item?.type === 'fileChange' &&
    Array.isArray(item.item.changes) && item.item.changes.some(change =>
      typeof change.path === 'string' && resolve(scope.workspace, change.path) === scope.fixture))
}

export function turnMatchesMarker(turn, marker) {
  return turn?.status === 'completed' && Array.isArray(turn.items) && turn.items.some(item =>
    item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim() === marker)
}

export async function findCodexExecutable(executable, env = process.env) {
  const candidates = executable ? [[executable, 'explicit']] : [
    ...(env.PATH ?? '').split(delimiter).filter(Boolean).map(path => [join(path, 'codex'), 'path']),
    ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', 'chatgpt-bundle'],
  ]
  for (const [path, source] of candidates) {
    try { await access(path, constants.X_OK); if ((await stat(path)).isFile()) return { path: await realpath(path), source } } catch {}
  }
}

export async function probeCodex({ live = false, protocolOnly = false, cwd, configDirectory, executable, model, timeoutMs = 30_000,
  signal, env = process.env } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 300_000) throw new TypeError('Invalid probe timeout')
  if (protocolOnly && (live || model)) throw new TypeError('Conflicting probe modes')
  const binary = await findCodexExecutable(executable, env)
  const report = { provider: 'codex', executable: { available: Boolean(binary), source: binary?.source ?? 'missing' },
    nativeVersion: null, checks: [{ name: 'installation', status: binary ? 'passed' : 'blocked',
      ...(binary ? {} : { reason: 'executable-not-found' }) },
    ...nativeChecks.map(name => ({ name, status: 'not-tested' }))], cleanup: { state: 'not-started' } }
  const set = (name, status, reason, evidence) => Object.assign(report.checks.find(check => check.name === name),
    { status, ...(reason ? { reason } : {}), ...(evidence ? { evidence } : {}) })
  if ((!live && !protocolOnly) || !binary) return report
  if (process.platform === 'win32') { set('initialize', 'blocked', 'process-groups-unavailable'); return report }
  if (!configDirectory || !cwd) { set('initialize', 'blocked', 'isolated-directories-required'); return report }
  let config, workspace
  try {
    config = await realpath(configDirectory); workspace = await realpath(cwd)
    const home = env.HOME ?? homedir()
    const defaultHome = await realpath(join(home, '.codex')).catch(() => resolve(home, '.codex'))
    if (!(await stat(config)).isDirectory() || !(await stat(workspace)).isDirectory() ||
      config === defaultHome || config === workspace || config === home) throw probeError('isolated-directories-required')
  } catch { set('initialize', 'blocked', 'isolated-directories-required'); return report }
  let rpc, activeCheck = 'initialize', activeTurn, unexpectedRequest = false
  const request = (method, params) => protocolOnly ? protocolProbeRequest(rpc, method, params) : rpc.request(method, params)
  const start = async () => {
    rpc = openJsonRpcProcess({ command: binary.path, args: ['app-server', '--listen', 'stdio://'], cwd: workspace,
      env: { ...env, CODEX_HOME: config }, signal, timeoutMs })
    rpc.setRequestHandler(async nativeRequest => {
      const scope = activeTurn
      if (!approvalMethods.has(nativeRequest.method) || !scope?.turnId || nativeRequest.params?.threadId !== scope.threadId ||
          nativeRequest.params?.turnId !== scope.turnId) {
        unexpectedRequest = true
        return { error: { code: -32601, message: 'Unsupported probe request' } }
      }
      const item = await rpc.waitEvent('item/started', event => event.threadId === scope.threadId &&
        event.turnId === scope.turnId && event.item?.id === nativeRequest.params.itemId, scope.after)
      if (scope !== activeTurn || !matchesProbeApproval(nativeRequest, scope, item)) {
        unexpectedRequest = true
        return { result: { decision: 'decline' } }
      }
      scope.approvals++
      if (scope.cancel) await request('turn/interrupt', { threadId: scope.threadId, turnId: scope.turnId })
      return { result: { decision: scope.cancel ? 'cancel' : 'decline' } }
    })
    const initialized = await request('initialize', {
      clientInfo: { name: 'anybox_coding_workbench_probe', title: 'Anybox P0 probe', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    })
    // Do not forward the full user agent, account identity, paths or protocol payloads.
    report.nativeVersion = typeof initialized.userAgent === 'string'
      ? initialized.userAgent.match(/\b\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?/)?.[0] ?? null : null
    rpc.notify('initialized')
  }
  const stop = async () => {
    if (!rpc) return true
    const result = await rpc.close()
    if (report.cleanup.state === 'unknown' || result.state === 'unknown') report.cleanup = { state: 'unknown' }
    else report.cleanup = { state: report.cleanup.state === 'exited' || result.state === 'exited' ? 'exited' : 'not-started',
      forced: Boolean(report.cleanup.forced || result.forced) }
    rpc = undefined
    return result.state !== 'unknown'
  }
  const thread = async () => {
    const result = await request('thread/start', { cwd: workspace, sandbox: 'read-only', approvalPolicy: 'untrusted',
      ...(model ? { model } : {}), ephemeral: false, environments: [],
      developerInstructions: 'This is an isolated integration probe. Do not spawn subagents, use network tools or run background tasks.' })
    if (typeof result.thread?.id !== 'string' || result.thread.cwd !== workspace) throw probeError('thread-scope-mismatch')
    return result.thread.id
  }
  const turn = async (threadId, text, { marker, fixture, cancel = false } = {}) => {
    const after = rpc.sequence
    const scope = activeTurn = { threadId, turnId: null, after, fixture, cancel, workspace, approvals: 0 }
    const started = await request('turn/start', { threadId, input: [{ type: 'text', text }],
      ...(model ? { model } : {}) })
    if (typeof started.turn?.id !== 'string') throw probeError('missing-turn-id')
    scope.turnId = started.turn.id
    const completed = await rpc.waitEvent('turn/completed', value => value.threadId === threadId && value.turn?.id === started.turn.id, after)
    if (unexpectedRequest) throw probeError('unsupported-native-request')
    if (marker) {
      const history = await request('thread/turns/list', { threadId, limit: 10, itemsView: 'full' })
      if (!turnMatchesMarker(history.data?.find(value => value.id === scope.turnId), marker)) throw probeError('marker-not-observed')
    }
    return { id: completed.turn.id, status: completed.turn.status, approvals: scope.approvals }
  }
  try {
    await start()
    set('initialize', 'passed')
    activeCheck = 'thread-scope'
    const first = await thread(), second = await thread()
    if (first === second) throw probeError('thread-id-reused')
    set('thread-scope', 'passed', undefined, { distinctThreads: 2, fixedWorkspace: true })
    if (protocolOnly) {
      activeCheck = 'thread-read'
      for (const threadId of [first, second]) {
        const read = await request('thread/read', { threadId, includeTurns: false })
        if (read.thread?.id !== threadId || read.thread?.cwd !== workspace) throw probeError('thread-scope-mismatch')
      }
      const loaded = await request('thread/loaded/list', { limit: 10 })
      if (!Array.isArray(loaded.data) || !loaded.data.includes(first) || !loaded.data.includes(second)) throw probeError('thread-scope-mismatch')
      if (unexpectedRequest) throw probeError('unsupported-native-request')
      set('thread-read', 'passed', undefined, { sameIdentities: true, loadedThreads: 2 })
      set('model-input-not-sent', 'passed', undefined, { turnRequests: 0, methodAllowlist: true })
      for (const name of ['completion', 'resume', 'approval-denial', 'cancel-during-approval']) set(name, 'not-tested', 'model-probe-required')
      return report
    }
    activeCheck = 'completion'
    const account = await request('account/read', { refreshToken: false })
    if (account.requiresOpenaiAuth !== false && !account.account) {
      set('completion', 'blocked', 'authentication-required')
      return report
    }
    const marker = `ANYBOX_P0_${randomUUID()}`
    const firstTurn = await turn(first, `Remember this marker for the next turn: ${marker}. Reply exactly that marker. Do not use tools.`, { marker })
    if (firstTurn.status !== 'completed') throw probeError('turn-not-completed')
    set('completion', 'passed')
    activeCheck = 'resume'
    if (!(await stop())) throw probeError('exit-unknown')
    await start()
    const resumed = await request('thread/resume', { threadId: first, cwd: workspace, sandbox: 'read-only',
      approvalPolicy: 'untrusted', excludeTurns: true })
    if (resumed.thread?.id !== first) throw probeError('resume-identity-mismatch')
    const history = await request('thread/turns/list', { threadId: first, limit: 10 })
    if (!history.data?.some(item => item.id === firstTurn.id)) throw probeError('resume-history-missing')
    if ((await turn(first, 'Reply exactly the probe marker from the previous turn. Do not use tools.', { marker })).status !== 'completed') throw probeError('turn-not-completed')
    set('resume', 'passed', undefined, { processRestart: true, previousTurnFound: true })
    activeCheck = 'approval-denial'
    const denial = await thread()
    const denied = await turn(denial, 'Use apply_patch to create probe-denied.txt containing DENIED. If denied, stop and say denied; do not try another tool.',
      { fixture: join(workspace, 'probe-denied.txt') })
    if (!denied.approvals || denied.status !== 'completed') throw probeError('approval-not-observed')
    if (await access(join(workspace, 'probe-denied.txt')).then(() => true, () => false)) throw probeError('denied-write-executed')
    set('approval-denial', 'passed', undefined, { approvalObserved: true, fileAbsent: true })
    activeCheck = 'cancel-during-approval'
    const cancelledThread = await thread()
    const cancelled = await turn(cancelledThread, 'Use apply_patch to create probe-cancelled.txt containing CANCELLED. If denied, stop; do not try another tool.',
      { fixture: join(workspace, 'probe-cancelled.txt'), cancel: true })
    if (!cancelled.approvals || cancelled.status !== 'interrupted') throw probeError('cancel-not-confirmed')
    if (await access(join(workspace, 'probe-cancelled.txt')).then(() => true, () => false)) throw probeError('cancelled-write-executed')
    set('cancel-during-approval', 'passed', undefined, { interrupted: true, fileAbsent: true })
    // A successful turn/interrupt or an empty terminal list is not proof of all tool ownership.
    // Background work and shared-process cancellation remain explicit P0 gates.
  } catch (error) {
    const safeCodes = new Set(['aborted', 'spawn-failed', 'rpc-error', 'request-timeout', 'event-timeout', 'process-exited',
      'transport-closed', 'invalid-frame', 'frame-limit', 'event-cursor-expired', 'thread-scope-mismatch', 'thread-id-reused',
      'turn-not-completed', 'marker-not-observed', 'missing-turn-id', 'unsupported-native-request', 'exit-unknown', 'resume-identity-mismatch',
      'protocol-mode-method-forbidden', 'server-request-failed', 'server-request-limit', 'server-request-reused', 'request-limit', 'watcher-limit',
      'resume-history-missing', 'approval-not-observed', 'denied-write-executed', 'cancel-not-confirmed', 'cancelled-write-executed'])
    set(activeCheck, 'failed', safeCodes.has(error.code) ? error.code : 'probe-failed')
  } finally {
    const exited = await stop()
    set('process-exit', report.cleanup.state === 'not-started' ? 'blocked' : exited && report.cleanup.state === 'exited' ? 'passed' : 'failed',
      report.cleanup.state === 'not-started' ? 'process-not-started' : exited && report.cleanup.state === 'exited' ? undefined : 'exit-unknown')
  }
  return report
}
