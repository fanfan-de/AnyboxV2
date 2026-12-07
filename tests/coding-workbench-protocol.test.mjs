import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, access, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { probeCodex, protocolProbeRequest } from '../scripts/coding-workbench/codex-probe.mjs'
import { parseProbeArguments, runProbes, evaluateProbeScope, probeExitCode } from '../scripts/coding-workbench/run-probes.mjs'
const unix = { skip: process.platform === 'win32' }
const executable = fileURLToPath(new URL('./helpers/coding-probe-codex-fixture.mjs', import.meta.url))
const exec = promisify(execFile)
async function directories(t) {
  const root = await mkdtemp(join(tmpdir(), 'anybox-protocol-test-')), cwd = join(root, 'project'), configDirectory = join(root, 'config')
  await mkdir(cwd); await mkdir(configDirectory)
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, cwd, configDirectory }
}
const passed = provider => ({ provider, sdkVersion: '0.0.0', executable: { available: true }, cleanup: { state: 'exited' },
  checks: ['initialize', 'model-input-not-sent', 'process-exit', ...(provider === 'codex' ? ['thread-scope', 'thread-read'] : [])]
    .map(name => ({ name, status: 'passed' })) })

test('protocol mode rejects model/config/live combinations before native admission', () => {
  const parsed = parseProbeArguments(['--protocol'])
  assert.equal(parsed.protocolOnly, true); assert.equal(parsed.live, false)
  for (const rest of [['--live'], ['--claude-model', 'model'], ['--codex-model', 'model'],
    ['--claude-config', '/tmp/config'], ['--codex-config', '/tmp/config'], ['--protocol']]) {
    assert.throws(() => parseProbeArguments(['--protocol', ...rest]))
  }
})

test('protocol method allowlist refuses model, tool, login and mutation calls before writing', () => {
  const calls = [], rpc = { request(method, params) { calls.push({ method, params }); return 'ok' } }
  for (const method of ['turn/start', 'turn/steer', 'command/exec', 'account/login/start', 'thread/name/set', 'thread/resume']) {
    assert.throws(() => protocolProbeRequest(rpc, method, {}), { code: 'protocol-mode-method-forbidden' })
  }
  assert.deepEqual(calls, [])
  assert.equal(protocolProbeRequest(rpc, 'thread/read', { threadId: 'id' }), 'ok')
  assert.equal(calls.length, 1)
})

test('Codex protocol mode exercises exact thread identities without sending a model or login RPC', unix, async t => {
  const dirs = await directories(t)
  const report = await probeCodex({ protocolOnly: true, executable, ...dirs, timeoutMs: 3000 })
  assert.equal(report.cleanup.state, 'exited')
  assert.ok(['initialize', 'thread-scope', 'thread-read', 'model-input-not-sent', 'process-exit']
    .every(name => report.checks.some(check => check.name === name && check.status === 'passed')))
  assert.ok(['completion', 'resume', 'approval-denial', 'cancel-during-approval']
    .every(name => report.checks.some(check => check.name === name && check.status === 'not-tested')))
  assert.deepEqual((await readFile(join(dirs.cwd, 'methods.txt'), 'utf8')).trim().split('\n'),
    ['initialize', 'initialized', 'thread/start', 'thread/start', 'thread/read', 'thread/read', 'thread/loaded/list'])
})

for (const mode of ['duplicate-thread', 'wrong-read']) {
  test(`Codex ${mode} evidence fails its protocol scope and still closes the native process`, unix, async t => {
    const dirs = await directories(t)
    const report = await probeCodex({ protocolOnly: true, executable, ...dirs, timeoutMs: 3000,
      env: { ...process.env, ANYBOX_PROBE_FIXTURE_MODE: mode } })
    assert.equal(report.cleanup.state, 'exited')
    assert.ok(report.checks.some(check => check.status === 'failed'))
    assert.equal(report.checks.find(check => check.name === 'model-input-not-sent').status, 'not-tested')
  })
}

test('selected protocol scope can pass while P0 remains incomplete and model acceptance stays unclaimed', async () => {
  const observed = []
  const probe = provider => async args => { observed.push(args); return passed(provider) }
  const report = await runProbes(parseProbeArguments(['--protocol']), {
    probeImplementations: { claude: probe('claude'), codex: probe('codex') },
  })
  assert.equal(report.scopeStatus, 'passed'); assert.equal(probeExitCode(report), 0)
  assert.equal(report.p0Status, 'incomplete'); assert.equal(report.evidenceSource, 'controlled')
  assert.equal(report.temporaryDataRemoved, true)
  for (const input of observed) {
    assert.equal(input.live, false); assert.equal(input.protocolOnly, true)
    assert.notEqual(input.cwd, input.configDirectory)
    await assert.rejects(access(input.cwd), { code: 'ENOENT' })
    await assert.rejects(access(input.configDirectory), { code: 'ENOENT' })
  }
})

test('missing proof, failed checks and absent providers cannot produce a passing scope', () => {
  const report = { mode: 'protocol', requestedProviders: ['claude'], providers: [passed('claude')] }
  assert.equal(evaluateProbeScope(report), 'passed')
  report.providers[0].checks.pop()
  assert.equal(evaluateProbeScope(report), 'incomplete')
  report.providers[0].checks[0].status = 'failed'
  assert.equal(evaluateProbeScope(report), 'failed')
  report.providers = []
  assert.equal(evaluateProbeScope(report), 'incomplete')
  assert.equal(probeExitCode({ scopeStatus: 'incomplete' }), 2)
  assert.equal(probeExitCode({ scopeStatus: 'failed' }), 1)
})

test('unknown cleanup preserves its temporary state and stops admission of the next provider', async t => {
  let nextStarted = false, cwd
  const report = await runProbes(parseProbeArguments(['--protocol']), { probeImplementations: {
    claude: async args => { cwd = args.cwd; return { ...passed('claude'), cleanup: { state: 'unknown' } } },
    codex: async () => { nextStarted = true; return passed('codex') },
  } })
  t.after(() => rm(report.retainedDirectory, { recursive: true, force: true }))
  assert.equal(report.scopeStatus, 'failed'); assert.equal(nextStarted, false)
  assert.equal(report.temporaryDataRemoved, undefined)
  await access(cwd)
})

test('unexpected probe exceptions retain potentially owned state without publishing error content', async t => {
  const report = await runProbes(parseProbeArguments(['--protocol', '--provider', 'codex']), { probeImplementations: {
    codex: async () => { throw new Error('private-auth-content') },
  } })
  t.after(() => rm(report.retainedDirectory, { recursive: true, force: true }))
  assert.equal(report.error, 'probe-failed'); assert.equal(report.scopeStatus, 'failed')
  assert.doesNotMatch(JSON.stringify(report), /private-auth-content/)
})

test('cancellation stops further provider admission and cannot turn partial checks into success', async () => {
  const abort = new AbortController(); let starts = 0
  const report = await runProbes(parseProbeArguments(['--protocol']), { signal: abort.signal, probeImplementations: {
    claude: async () => { starts++; abort.abort(); return passed('claude') },
    codex: async () => { starts++; return passed('codex') },
  } })
  assert.equal(starts, 1); assert.equal(report.scopeStatus, 'incomplete')
  assert.equal(report.cancelled, true); assert.equal(report.temporaryDataRemoved, true)
})

test('explicit test configuration is preserved when automatically created projects are removed', async t => {
  const dirs = await directories(t), marker = join(dirs.configDirectory, 'owned-by-user.txt')
  await writeFile(marker, 'preserve')
  const report = await runProbes(parseProbeArguments(['--live', '--provider', 'codex', '--codex-config', dirs.configDirectory]), {
    probeImplementations: { codex: async args => {
      assert.equal(args.configDirectory, dirs.configDirectory)
      return passed('codex')
    } },
  })
  assert.equal(await readFile(marker, 'utf8'), 'preserve')
  assert.equal(report.temporaryDataRemoved, true); assert.equal(report.scopeStatus, 'incomplete')
})

test('protocol CLI reports machine-readable scope and exits successfully without model calls', unix, async () => {
  const { stdout } = await exec(process.execPath,
    ['scripts/coding-workbench/run-probes.mjs', '--protocol', '--provider', 'codex', '--codex', executable, '--timeout-ms', '3000'],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), timeout: 10000, maxBuffer: 1024 * 1024 })
  const report = JSON.parse(stdout)
  assert.equal(report.mode, 'protocol'); assert.equal(report.scopeStatus, 'passed')
  assert.equal(report.p0Status, 'incomplete'); assert.equal(report.temporaryDataRemoved, true)
})
