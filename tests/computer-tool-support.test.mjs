import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { listTools } from '../packages/app-harness/dist/core/tool/catalog.js'
import { computerToolExecutor, createNativeComputerToolManifest, parseComputerToolManifest } from '../packages/app-harness/dist/core/computer/tool-support.js'
import { createWorkerExecution } from '../packages/app-harness/dist/core/computer/worker-execution.js'

test('the shared binding preserves worker dispatch, workspace ownership and OwnedCall exit semantics', async () => {
  const events = [], cancelled = [], done = Promise.resolve()
  const owned = (kind, input, result) => {
    events.push({ kind, input })
    return { result: Promise.resolve(result), done, cancel: reason => cancelled.push(reason) }
  }
  const execution = createWorkerExecution({ runId: 'run', sessionId: 'session', projectId: 'project', imageInput: true,
    signal: new AbortController().signal,
    bash: { execute: input => owned('bash', input, { stdout: 'bash' }) },
    patch: { execute: input => owned('apply-patch', input, { status: 'applied', changes: [], pending: [] }) },
    processes: { openScope(input) {
      events.push({ kind: 'openScope', input })
      return { execute: input => owned('execute', input, { output: 'process' }),
        write: input => owned('write', input, { output: 'process' }),
        close: () => owned('close', {}, { cleanup: 'completed', processes: [] }) }
    } },
    files: { execute: input => owned('files', input, { result: { content: 'file' } }) },
  })
  assert.equal(computerToolExecutor('__proto__'), undefined)
  assert.equal(computerToolExecutor('constructor'), undefined)
  const binding = { path: '/fixed/workspace' }
  const requests = [
    { name: 'bash', arguments: { command: 'echo bash' } },
    { name: 'apply_patch', arguments: { patch: 'patch' } },
    { name: 'exec_command', arguments: { cmd: 'echo process' } },
    { name: 'write_stdin', arguments: { session_id: 1, chars: 'next' } },
    { name: 'read_file', arguments: { file_path: 'source.ts' } },
  ]
  assert.equal(execution.hasProcesses(), false)
  for (const request of requests) {
    const call = execution.execute({ id: request.name, ...request }, binding)
    assert.equal(call.done, done)
    assert.equal((await call.result).name, request.name)
    call.cancel(request.name)
  }
  assert.deepEqual(cancelled, requests.map(request => request.name))
  assert.equal(execution.hasProcesses(), true)
  assert.equal(events.filter(event => event.kind === 'openScope').length, 1)
  assert.deepEqual(events.filter(event => event.kind !== 'openScope').map(event => event.kind),
    ['bash', 'apply-patch', 'execute', 'write', 'files'])
  for (const event of events.filter(event => ['bash', 'apply-patch', 'openScope', 'files'].includes(event.kind))) {
    assert.equal(event.input.projectId, undefined, 'resource tools do not receive Agent project identities')
    assert.equal(event.input.workspacePath, '/fixed/workspace')
  }
  assert.deepEqual(events.find(event => event.kind === 'execute').input, { command: 'echo process' })
  assert.deepEqual(events.find(event => event.kind === 'write').input, { sessionId: 1, chars: 'next' })
  assert.equal(events.find(event => event.kind === 'files').input.request.operation, 'read')
  assert.equal(events.find(event => event.kind === 'files').input.scopeId, 'session', 'image resources use the owning Session scope at the adapter only')
  assert.equal(execution.close().done, done)
})

test('a Computer can declare a bounded, data-only directory unknown to the server', async () => {
  const tool = { toolId: 'mac.build', version: 'one', definition: { name: 'xcode_build', description: '编译'.repeat(3100),
    parameters: { type: 'object', properties: { scheme: { type: 'string' } }, required: ['scheme'], additionalProperties: false } } }
  const shell = { toolId: 'mac.shell', version: 'one', definition: { name: 'shell', parameters: { type: 'object' } }, shell: 'bash', dependencies: [tool.toolId] }
  const manifest = createNativeComputerToolManifest([tool, shell])
  assert.equal(manifest.schemaVersion, 2)
  assert.ok(Buffer.byteLength(JSON.stringify(manifest)) > 16_384)
  assert.deepEqual(parseComputerToolManifest(JSON.parse(JSON.stringify(manifest))), manifest)
  assert.deepEqual(createNativeComputerToolManifest([shell, tool]), manifest)
  assert.ok(Object.isFrozen(manifest.tools[0].definition.parameters.properties))
  assert.deepEqual(parseComputerToolManifest(createNativeComputerToolManifest([])).tools, [])
  for (const mutate of [
    value => { value.schemaVersion = 1 },
    value => { value.tools[0].toolId = 'other' },
    value => { value.tools[0].version = '2.0.0' },
    value => { value.tools[0].definition.name = 'renamed' },
    value => { value.tools[0].definitionHash = '0'.repeat(64) },
    value => { value.tools[0].definition.command = 'run' },
    value => { value.tools[0].execute = 'run' },
    value => { value.tools[1].shell = 'opaque' },
    value => { value.revision = 'a'.repeat(64) },
    value => { value.authorization = 'private' },
  ]) {
    const candidate = structuredClone(manifest)
    mutate(candidate)
    assert.equal(parseComputerToolManifest(candidate), undefined)
  }
  for (const invalid of [
    [tool, tool], [tool, { ...tool, toolId: 'other' }], [shell],
    [{ ...tool, definition: { ...tool.definition, parameters: { unsafeKeyword: true } } }],
    [{ ...tool, definition: { ...tool.definition, description: 'x'.repeat(262_144) } }],
    [{ ...tool, execute() {} }], [{ ...tool, dependencies: [tool.toolId] }],
  ]) assert.throws(() => createNativeComputerToolManifest(invalid))
  tool.definition.parameters.required.length = 0
  assert.deepEqual(manifest.tools[0].definition.parameters.required, ['scheme'])
})

test('the bundled worker selects only its own platform and shell while the shared preference catalog remains portable', async () => {
  const { defaultComputerToolManifest } = await import('../packages/app-harness/dist/core/computer/tool-support.js')
  const { defaultComputerToolManifest: personal } = await import('../packages/app-personal-agent/dist/core/computer/tool-support.js')
  const { workerPlatform, createWorkerToolset } = await import('@anybox/computer-runtime')
  const manifest = defaultComputerToolManifest()
  assert.equal(workerPlatform, process.platform)
  assert.equal(manifest.schemaVersion, 2)
  assert.deepEqual(personal(), manifest)
  assert.deepEqual(parseComputerToolManifest(manifest), manifest)
  const prefix = { darwin: 'macos.', linux: 'linux.', win32: 'windows.' }[process.platform]
  const shared = listTools().map(tool => tool.toolId)
  assert.deepEqual(shared.slice().sort(), [
    'apply_patch', 'bash', 'edit_file', 'exec_command', 'glob', 'grep', 'read_file', 'view_image', 'write_file', 'write_stdin',
  ])
  for (const tool of manifest.tools) {
    assert.equal(tool.definitionHash, createHash('sha256').update(JSON.stringify(tool.definition)).digest('hex'))
    if (shared.includes(tool.toolId)) assert.equal(tool.toolId, tool.definition.name)
  }
  const ids = manifest.tools.map(tool => tool.toolId)
  const command = manifest.tools.find(item => item.toolId === 'exec_command')
  if (command) assert.equal(command.shell, process.platform === 'win32' ? 'pwsh' : 'bash')
  assert.equal(ids.includes('write_stdin'), !!command)
  assert.equal(ids.includes('bash'), command?.shell === 'bash')
  assert.equal(manifest.tools.find(tool => tool.toolId === 'read_file').definition.name, 'read_file')
  assert.ok(ids.filter(id => !shared.includes(id)).every(id => id.startsWith(prefix)))
  assert.ok(ids.includes('apply_patch'))
  assert.ok(manifest.tools.every(tool => !('execute' in tool)))
  const empty = createWorkerToolset([])
  assert.equal(empty.bundled, false)
  assert.deepEqual(empty.toolManifest.tools, [])
})

for (const app of ['harness', 'personal-agent']) {
  test(`${app} offers local defaults only for a cold bundled worker, never for an unreported remote Computer`, async () => {
    const { computerToolRegistration } = await import(`../packages/app-${app}/dist/core/tool-environments/computer.js`)
    const unit = { unitKind: 'computer', state: 'approved', epoch: 1, scope: { kind: 'computer', tools: ['read_file'] } }
    const remote = { ...unit, origin: 'remote', attachmentId: 'remote', unitId: 'old' }
    const local = { ...unit, origin: 'local', attachmentId: 'local:computer', unitId: 'local' }
    const targets = computerToolRegistration.targets({
      [`${app}.unit-attachments`]: { listIn: () => [remote, local] },
      [`${app}.unit-transport`]: { connection: id => id === remote.attachmentId
        ? { attachmentId: id, unitId: remote.unitId, capabilities: { tools: 'all' } } : undefined },
      [app === 'harness' ? 'computer.local-worker' : 'personal-agent.computer.local-worker']: { observedInfo: () => undefined },
    })
    assert.deepEqual(targets.map(target => target.tools.map(tool => [tool.definition.name, tool.version])), [
      [], [['read_file', '2.0.0']],
    ])
  })
}

test('Computer permissions use the published ID and definition, including for same-name custom tools', async () => {
  const { createToolRegistry } = await import('@anybox/execution-environments/catalog')
  const { functionKey } = await import('@anybox/execution-environments/bindings')
  const { computerToolRegistration, computerToolTarget, computerToolEnvironmentDescriptor } =
    await import('../packages/app-harness/dist/core/tool-environments/computer.js')
  const { defaultComputerToolManifest, createNativeComputerToolManifest } =
    await import('../packages/app-harness/dist/core/computer/tool-support.js')
  const unit = { unitKind: 'computer', origin: 'local', state: 'approved', attachmentId: 'local:computer', unitId: 'local', epoch: 1,
    scope: { kind: 'computer', tools: 'all' } }
  const targetId = computerToolTarget(unit)
  const placements = new Map([['computer', unit.attachmentId]]), targets = new Map([['computer', targetId]])
  let manifest = defaultComputerToolManifest()
  const { catalog, bindings } = createToolRegistry('test', registry => registry.register(computerToolRegistration)).describe({
    'harness.unit-attachments': { listIn: () => [unit] }, 'harness.unit-transport': { connection: () => undefined },
    'computer.local-worker': { observedInfo: () => ({ platform: process.platform, architecture: process.arch, toolManifest: manifest }) },
  })
  const read = 'read_file'
  const selected = () => catalog.snapshot(['computer'], { computer: [read] }, undefined, undefined, placements)
  const permission = functionKey(computerToolEnvironmentDescriptor, targetId, listTools().find(tool => tool.toolId === read))
  const snapshot = selected()
  const [entry] = snapshot.environments[0].tools
  assert.equal(entry.toolId, read)
  assert.equal(entry.definition.name, read)
  assert.deepEqual(bindings.routes(snapshot.environments, [read], targets)[0].tool, permission)
  assert.ok(bindings.available().some(tool => tool.toolId === read && tool.version === permission.version))
  unit.scope.tools = []
  assert.throws(() => catalog.validate(snapshot), /unavailable/)
  unit.scope.tools = [read]
  const { toolId, version, definition } = entry
  manifest = createNativeComputerToolManifest([{ toolId, version, definition: { ...definition, description: 'Custom reader' } }])
  assert.throws(() => catalog.validate(snapshot), /unavailable/)
  assert.notDeepEqual(bindings.routes(selected().environments, [read], targets)[0].tool, permission)
})
