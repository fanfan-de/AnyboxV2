import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNativeComputerTools } from '@anybox/tool-api/computer'
import { createWindowsTools, provider, resolveWindowsTools } from '../dist/index.js'

test('Windows checks PowerShell once per catalog and keeps both Codex command dependencies together', () => {
  assert.equal(provider.platform, 'win32')
  assert.equal(provider.defaultShell, 'pwsh')
  const options = { runtimeDirectory: 'C:/Anybox' }
  let probes = 0
  const ready = resolveWindowsTools(options, received => {
    probes++
    assert.equal(received, options)
    return 'C:/Anybox/powershell/pwsh.exe'
  })
  const missing = provider.resolve({ powershellExecutable: 'C:/missing/anybox-test/pwsh.exe' })
  assert.equal(ready.tools.length, 4)
  assert.deepEqual(missing.tools, [])
  for (const id of ['codex.exec_command', 'codex.write_stdin']) {
    assert.ok(ready.accepts(id))
    assert.equal(missing.accepts(id), false)
  }
  for (const { accepts } of [ready, missing]) {
    assert.ok(accepts('codex.apply_patch'))
    for (const id of ['anybox.bash', 'claude-code.Bash', 'deepseek-harness.bash']) assert.equal(accepts(id), false)
  }
  assert.equal(probes, 1)
})

function input(args = {}) {
  return {
    workspacePath: process.cwd(), operationId: 'op', sessionId: 'session', runId: 'run',
    signal: new AbortController().signal, arguments: args,
  }
}

function recordingWorker() {
  const calls = []
  const tools = createWindowsTools((context, script, env = {}) => {
    calls.push({ script, env, workspacePath: context.workspacePath })
    return { result: Promise.resolve({ result: null }), done: Promise.resolve(), cancel() {} }
  })
  return { calls, worker: createNativeComputerTools(tools) }
}

async function invoke(worker, name, args = {}) {
  const call = worker.execute(name, input(args))
  const [observation] = await Promise.all([call.result, call.done])
  return observation.result
}

test('Windows exposes four read-only queries and rejects invalid arguments before PowerShell starts', () => {
  const { worker, calls } = recordingWorker()
  assert.deepEqual(worker.descriptors.map(tool => tool.toolId), ['windows.system_info', 'windows.drives', 'windows.services', 'windows.processes'])
  for (const { definition, shell } of worker.descriptors) {
    assert.equal(shell, undefined)
    assert.throws(() => worker.execute(definition.name, input({ command: 'Get-Date' })), /invalid tool arguments/)
  }
  for (const [name, args] of [
    ['windows_drives', { letter: 'C:\\Temp' }],
    ['windows_services', { status: 'restart' }],
    ['windows_services', { limit: 101 }],
    ['windows_services', { name: 'a'.repeat(257) }],
    ['windows_processes', { name: 'abc\0def' }],
    ['windows_processes', { pid: -1 }],
    ['windows_processes', { pid: 1.5 }],
    ['windows_processes', { pid: 2 ** 32 }],
    ['windows_processes', { offset: -1 }],
    ['windows_processes', { limit: 0 }],
  ]) assert.throws(() => worker.execute(name, input(args)), TypeError)
  assert.equal(calls.length, 0)
})

test('Windows filters travel as data and all projections omit command lines, account names and binary paths', async () => {
  const { worker, calls } = recordingWorker()
  const literal = "字面量 * ' $(Get-Date) [abc]"
  await invoke(worker, 'windows_system_info')
  await invoke(worker, 'windows_drives', { letter: 'd' })
  await invoke(worker, 'windows_drives', { letter: 'E:' })
  await invoke(worker, 'windows_services', { name: literal, status: 'running' })
  await invoke(worker, 'windows_services')
  await invoke(worker, 'windows_processes', { name: literal, pid: 0, limit: 100, offset: 25 })
  await invoke(worker, 'windows_processes')
  for (const { script, workspacePath } of calls) {
    assert.equal(workspacePath, process.cwd())
    assert.match(script, /Get-CimInstance -ClassName Win32_\w+ .*-Property /)
    assert.doesNotMatch(script, /CommandLine|ExecutablePath|PathName|StartName|UserName|SerialNumber|CSName|Invoke-Expression/i)
    assert.ok(!script.includes(literal))
  }
  const [system, driveD, driveE, service, allServices, processPage, allProcesses] = calls
  assert.deepEqual(system.env, {})
  assert.equal(driveD.script, driveE.script)
  assert.equal(driveD.env.ANYBOX_TOOL_DRIVE, 'D:')
  assert.equal(driveE.env.ANYBOX_TOOL_DRIVE, 'E:')
  assert.equal(service.script, allServices.script)
  assert.equal(processPage.script, allProcesses.script)
  for (const call of [service, processPage]) assert.match(call.script, /\.Name -eq \$env:ANYBOX_TOOL_NAME/)
  assert.deepEqual(service.env, { ANYBOX_TOOL_NAME: literal, ANYBOX_TOOL_LIMIT: '25', ANYBOX_TOOL_OFFSET: '0', ANYBOX_TOOL_STATUS: 'running' })
  assert.deepEqual(processPage.env, { ANYBOX_TOOL_NAME: literal, ANYBOX_TOOL_LIMIT: '100', ANYBOX_TOOL_OFFSET: '25', ANYBOX_TOOL_PID: '0' })
})

test('native Windows queries return bounded structured data from PowerShell 7', { skip: process.platform !== 'win32' }, async t => {
  const { tools } = provider.resolve()
  if (!tools.length) return t.skip('PowerShell 7 is unavailable')
  const worker = createNativeComputerTools(tools)
  const system = await invoke(worker, 'windows_system_info')
  assert.ok(system.version && system.totalMemoryKiB > 0 && Number.isFinite(Date.parse(system.lastBootUtc)))
  const letter = process.env.SystemDrive ?? 'C:'
  const { drives } = await invoke(worker, 'windows_drives', { letter })
  assert.equal(drives.length, 1)
  assert.equal(drives[0].drive.toUpperCase(), letter.toUpperCase())
  assert.ok(drives[0].sizeBytes >= drives[0].freeBytes)
  const { services, total, hasMore } = await invoke(worker, 'windows_services', { limit: 1 })
  assert.equal(services.length, 1)
  assert.equal(hasMore, total > 1)
  assert.deepEqual(Object.keys(services[0]).sort(), ['name', 'startMode', 'status'])
  const { processes } = await invoke(worker, 'windows_processes', { pid: process.pid })
  assert.equal(processes.length, 1)
  assert.equal(processes[0].pid, process.pid)
  assert.deepEqual(Object.keys(processes[0]).sort(), ['name', 'pid', 'workingSetBytes'])
  const empty = await invoke(worker, 'windows_processes', { pid: process.pid, offset: 1 })
  assert.deepEqual(empty, { total: 1, hasMore: false, processes: [] })
})
