import assert from 'node:assert/strict'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { validateToolArguments } from '@anybox/tool-api'
import { createNativeComputerTools } from '@anybox/tool-api/computer'
import { availableLinuxTools, memoryGroup, parseLoad, parseMeminfo, parseOsRelease, parseServiceStatus, provider } from '../dist/index.js'

const worker = createNativeComputerTools(availableLinuxTools(() => true, () => true))
const live = createNativeComputerTools(provider.resolve().tools)
const call = (name, args = {}, target = worker) => target.execute(name, {
  arguments: args, workspacePath: tmpdir(), signal: new AbortController().signal,
  operationId: 'op', runId: 'run', sessionId: 'session',
})
async function observe(name, args = {}) {
  const work = call(name, args, live)
  try { return (await work.result).result } finally { await work.done }
}

test('Linux selects procfs and systemd queries independently on each worker', () => {
  assert.equal(provider.platform, 'linux')
  assert.equal(provider.defaultShell, 'bash')
  const noBash = provider.resolve({ bashExecutable: '/missing/anybox-test/bash' })
  assert.ok(noBash.accepts('claude-code.Read'))
  for (const id of ['codex.exec_command', 'codex.write_stdin', 'anybox.bash', 'claude-code.Bash', 'deepseek-harness.bash']) {
    assert.equal(noBash.accepts(id), false)
  }
  const ids = (paths, manager) => availableLinuxTools((path, mode = constants.X_OK) => {
    assert.equal(mode, path.startsWith('/proc/') ? constants.R_OK : constants.X_OK)
    return paths.includes(path)
  }, () => manager).map(tool => tool.toolId)
  const base = ['linux.system_info', 'linux.filesystem']
  assert.deepEqual(ids([], true), base)
  assert.deepEqual(ids(['/proc/loadavg', '/usr/bin/systemctl'], false), base)
  assert.deepEqual(ids(['/usr/bin/systemctl'], true), [...base, 'linux.service_status'])
  assert.deepEqual(ids(['/proc/meminfo'], false), ['linux.system_info', 'linux.memory', 'linux.filesystem'])
  assert.deepEqual(ids(['/proc/loadavg', '/proc/uptime'], false), ['linux.system_info', 'linux.load', 'linux.filesystem'])
})

test('Linux probes accept no paths, flags or commands and service lookup takes a single exact systemd unit', () => {
  const service = worker.descriptors.find(tool => tool.toolId === 'linux.service_status')
  for (const tool of worker.descriptors) {
    assert.throws(() => validateToolArguments(tool.definition, { path: '/other' }), /invalid tool arguments/)
    if (tool !== service) validateToolArguments(tool.definition, {})
  }
  for (const unit of ['nginx.service', 'worker@1.service', 'app.worker-01.service']) {
    validateToolArguments(service.definition, { unit })
  }
  for (const unit of ['*.service', 'ssh.socket', '', 'one.service two.service', 'ssh.service\n', '--help.service',
    '/tmp/a.service', 'abc;id.service', 'x'.repeat(248) + '.service', null]) {
    assert.throws(() => call('linux_service_status', { unit }), /invalid tool arguments/)
  }
  assert.throws(() => call('linux_service_status', { unit: 'a.service', flags: '--all' }), /invalid tool arguments/)
})

test('Linux status parsers select bounded public fields and reject malformed counters', () => {
  assert.deepEqual(parseOsRelease('NAME="Example OS"\nID=example\nVERSION_ID=\'7.4\'\nPRIVATE=hidden\n'), {
    id: 'example', name: 'Example OS', version: '7.4',
  })
  assert.equal(parseOsRelease('NAME=' + 'x'.repeat(400)).name.length, 128)
  assert.deepEqual(parseMeminfo('MemTotal: 4096 kB\nMemFree: 256 kB\nMemAvailable: 1024 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB'), {
    totalBytes: 4194304, freeBytes: 262144, availableBytes: 1048576, swapTotalBytes: 0, swapFreeBytes: 0,
  })
  assert.equal(parseMeminfo('MemTotal: 42 kB').availableBytes, null)
  assert.throws(() => parseMeminfo('MemTotal: 4096 MB'))
  assert.throws(() => parseMeminfo('MemTotal: 999999999999999 kB'))
  assert.equal(memoryGroup('0::/\n'), '/sys/fs/cgroup')
  assert.equal(memoryGroup('7:cpu:/a\n0::/user.slice/session.scope\n'), '/sys/fs/cgroup/user.slice/session.scope')
  for (const path of ['7:cpu:/a', '0::/../../other', '0::relative', '0::/foo/../bar']) assert.equal(memoryGroup(path), undefined)
  assert.deepEqual(parseLoad('0.90 2.34 1.00 1/20 704\n', '100.70 803.76\n'), {
    load1m: 0.9, load5m: 2.34, load15m: 1, uptimeSeconds: 100.7,
  })
  assert.throws(() => parseLoad('1 2', '12'))
  assert.throws(() => parseLoad('1 2 3', '-1'))
  assert.deepEqual(parseServiceStatus('Description=private\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nResult=success\nExecStart=/private/path\n'), {
    loadState: 'loaded', activeState: 'active', subState: 'running', unitFileState: 'enabled', lastResult: 'success',
  })
  assert.throws(() => parseServiceStatus('ActiveState=unknown\nEnvironment=private'))
})

test('Linux filesystem probe uses the provided workspace and observes cancellation before an async read starts', async () => {
  const result = await observe('linux_filesystem')
  assert.ok(Number.isInteger(result.totalMiB) && result.totalMiB >= 0)
  assert.ok(Number.isInteger(result.availableMiB) && result.availableMiB <= result.freeMiB)
  const pending = call('linux_memory')
  pending.cancel('cancelled')
  await assert.rejects(pending.result, { category: 'cancelled' })
  await pending.done
})

test('Linux worker reads real kernel and procfs counters', { skip: process.platform !== 'linux' }, async () => {
  assert.ok((await observe('linux_system_info')).kernelRelease)
  if (live.has('linux_memory')) assert.ok((await observe('linux_memory')).totalBytes > 0)
  if (live.has('linux_load')) assert.ok((await observe('linux_load')).uptimeSeconds >= 0)
})

test('Linux worker queries systemd when a local system manager is present', {
  skip: process.platform !== 'linux' || !live.has('linux_service_status'),
}, async () => {
  const state = await observe('linux_service_status', { unit: 'systemd-journald.service' })
  assert.ok(state.loadState && state.activeState)
})
