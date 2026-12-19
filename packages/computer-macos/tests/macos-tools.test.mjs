import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNativeComputerTools } from '@anybox/tool-api/computer'
import { availableMacosTools, parseMacosBattery, parseMacosDisk, parseMacosVersion, provider } from '../dist/index.js'

test('macOS advertises only queries with installed utilities and gates commands on Bash', () => {
  assert.equal(provider.platform, 'darwin')
  assert.equal(provider.defaultShell, 'bash')
  assert.deepEqual(availableMacosTools(() => false), [])
  assert.deepEqual(availableMacosTools(path => path !== '/usr/bin/pmset').map(tool => tool.toolId),
    ['macos.system_info', 'macos.disk_info'])
  const noBash = provider.resolve({ bashExecutable: '/missing/anybox-test/bash' })
  assert.ok(noBash.accepts('codex.apply_patch'))
  assert.equal(noBash.accepts('codex.exec_command'), false)
  assert.equal(noBash.accepts('codex.write_stdin'), false)
  assert.equal(noBash.accepts('anybox.bash'), false)
})

test('macOS version keeps only the product version and build from sw_vers', () => {
  const info = 'ProductName:\tmacOS\nProductVersion:\t13.3.1\nProductVersionExtra:\t(a)\nBuildVersion:\t22E772610a\n'
  assert.deepEqual(parseMacosVersion(info), { version: '13.3.1', build: '22E772610a' })
  assert.throws(() => parseMacosVersion('ProductVersion: unknown\nBuildVersion: 1'), /version report/)
})

test('macOS power distinguishes desktop Macs and strips device IDs and unrecognized fields', () => {
  const ac = "Now drawing from 'AC Power'\n"
  assert.deepEqual(parseMacosBattery(ac), { source: 'AC Power', battery: null })
  assert.deepEqual(parseMacosBattery(ac + ' -InternalBattery-0 (id=123)\t0%; (no estimate) present: false'),
    { source: 'AC Power', battery: null })
  assert.deepEqual(parseMacosBattery(ac + ' -InternalBattery-0 (id=123)\t68%; charging; 1:50 remaining present: true'),
    { source: 'AC Power', battery: { percent: 68, state: 'charging', estimateMinutes: 110 } })
  assert.deepEqual(parseMacosBattery("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=123)\t73%; discharging; (no estimate)"),
    { source: 'Battery Power', battery: { percent: 73, state: 'discharging', estimateMinutes: null } })
  assert.throws(() => parseMacosBattery(ac + ' -InternalBattery-0\t200%; charging; (no estimate)'), /battery report/)
  assert.throws(() => parseMacosBattery(''), /power source/)
})

test('macOS disk uses the reported APFS available blocks and excludes device names and mount paths', () => {
  const report = available => JSON.stringify({ 'storage-system-information': { filesystem: [{
    name: '/dev/disk3s5', type: 'apfs', 'total-blocks': 1000, 'used-blocks': 300, 'available-blocks': available,
    'mounted-on': '/Volumes/private',
  }] } })
  assert.deepEqual(parseMacosDisk(report(490)), { filesystem: 'apfs', totalKiB: 1000, usedKiB: 300, availableKiB: 490 })
  assert.throws(() => parseMacosDisk(report(null)), /volume capacity/)
  assert.throws(() => parseMacosDisk('{}'), /volume report/)
})

test('macOS tools reject arbitrary command and path arguments before opening an executable', () => {
  const worker = createNativeComputerTools(availableMacosTools(() => true))
  assert.deepEqual(worker.descriptors.map(tool => tool.toolId), ['macos.system_info', 'macos.battery', 'macos.disk_info'])
  for (const tool of worker.descriptors) {
    assert.throws(() => worker.execute(tool.definition.name, { arguments: { path: '/', command: 'anything' }, signal: new AbortController().signal }))
  }
})

test('native macOS queries use the managed process runtime and join real exits', { skip: process.platform !== 'darwin' }, async () => {
  const { accepts, tools } = provider.resolve({ bashExecutable: '/bin/bash' })
  for (const id of ['codex.exec_command', 'codex.write_stdin', 'anybox.bash', 'claude-code.Bash', 'deepseek-harness.bash']) {
    assert.ok(accepts(id))
  }
  const worker = createNativeComputerTools(tools)
  const query = async name => {
    const call = worker.execute(name, { arguments: {}, workspacePath: process.cwd(), operationId: name,
      sessionId: 'session', runId: 'run', signal: new AbortController().signal })
    const [{ result }] = await Promise.all([call.result, call.done])
    return result
  }
  const info = await query('macos_system_info')
  assert.match(info.version, /^\d+\./)
  assert.ok(info.build && info.architecture && info.kernel)
  const power = await query('macos_battery')
  assert.ok(['AC Power', 'Battery Power', 'UPS Power'].includes(power.source))
  assert.ok(power.battery === null || power.battery.percent >= 0 && power.battery.percent <= 100)
  const disk = await query('macos_disk_info')
  assert.ok(disk.filesystem && disk.totalKiB > 0 && disk.availableKiB >= 0)
})
