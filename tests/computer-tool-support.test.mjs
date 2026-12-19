import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { historicalComputerTools } from '@anybox/computer-tools/contracts'
import { listTools } from '../packages/app-harness/dist/core/tool/catalog.js'
import { computerToolExecutor, createComputerToolManifest, parseComputerToolManifest } from '../packages/app-harness/dist/core/computer/tool-support.js'
import { createWorkerExecution } from '../packages/app-harness/dist/core/computer/worker-execution.js'

test('the v1 Computer manifest retains the original 19 contract digests without altering the current catalog', () => {
  const before = structuredClone(listTools()), manifest = createComputerToolManifest()
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.revision, '17808a06caf75c79e0a0865fee786bdd6546302bc2bdd438640ef111b3226cf3')
  assert.equal(manifest.tools.length, 19)
  assert.deepEqual(new Set(manifest.tools.map(tool => tool.toolId)), new Set(historicalComputerTools.map(tool => tool.toolId)))
  for (const tool of manifest.tools) {
    const definition = historicalComputerTools.find(candidate => candidate.toolId === tool.toolId)
    assert.equal(tool.version, definition.version)
    assert.equal(tool.definitionHash, createHash('sha256').update(JSON.stringify(definition.definition)).digest('hex'))
    assert.equal(tool.executor, computerToolExecutor(definition.definition.name))
  }
  assert.equal(manifest.tools.some(tool => /update_plan|todo/i.test(tool.toolId)), false)
  assert.deepEqual(manifest.constraints, { terminal: 'pipes', independentBackgroundJobs: false,
    filesystemSandbox: false, textEncoding: 'utf-8', imageMediaTypes: ['image/jpeg', 'image/png', 'image/webp'] })
  assert.equal(computerToolExecutor('__proto__'), undefined)
  assert.equal(computerToolExecutor('constructor'), undefined)
  assert.equal(computerToolExecutor('codex_update_plan'), undefined)
  assert.deepEqual(listTools(), before, 'reporting never rewrites definitions or selection')
  assert.ok(Object.isFrozen(manifest) && Object.isFrozen(manifest.tools) && Object.isFrozen(manifest.tools[0]))
  assert.ok(Object.isFrozen(manifest.constraints) && Object.isFrozen(manifest.constraints.imageMediaTypes))
})

test('manifest revisions identify a canonical supported set, including an explicit empty set', () => {
  const ids = ['codex.exec_command', 'codex.write_stdin', 'claude-code.Read']
  const manifest = createComputerToolManifest(ids)
  assert.deepEqual(createComputerToolManifest([...ids].reverse()), manifest)
  assert.notEqual(createComputerToolManifest(['claude-code.Read']).revision, manifest.revision)
  assert.deepEqual(parseComputerToolManifest(JSON.parse(JSON.stringify(manifest))), manifest)
  assert.deepEqual(parseComputerToolManifest(createComputerToolManifest([])).tools, [])
  assert.equal(createComputerToolManifest([]).constraints.filesystemSandbox, false)
  assert.throws(() => createComputerToolManifest(['codex.update_plan']), /unsupported/)
  assert.throws(() => createComputerToolManifest(['claude-code.Read', 'claude-code.Read']), /invalid/)
  const reordered = { constraints: structuredClone(manifest.constraints), tools: [...manifest.tools].reverse(),
    revision: manifest.revision, schemaVersion: 1 }
  assert.deepEqual(parseComputerToolManifest(reordered), manifest)
})

test('remote reports cannot add tools, replace definitions, loosen constraints or supply executable metadata', () => {
  const original = createComputerToolManifest(['claude-code.Read'])
  for (const change of [
    value => { value.schemaVersion = 2 },
    value => { value.revision = '0'.repeat(64) },
    value => { value.tools[0].toolId = 'remote.script' },
    value => { value.tools[0].version = '2.0.0' },
    value => { value.tools[0].definitionHash = '0'.repeat(64) },
    value => { value.tools[0].executor = 'processes' },
    value => { value.tools[0].definition = { name: 'remote_script', parameters: {} } },
    value => { value.tools[0].command = 'run arbitrary code' },
    value => { value.tools.push(value.tools[0]) },
    value => { value.tools = Array(257).fill(value.tools[0]) },
    value => { value.constraints.terminal = 'pty' },
    value => { value.constraints.independentBackgroundJobs = true },
    value => { value.constraints.filesystemSandbox = true },
    value => { value.constraints.imageMediaTypes.push('application/pdf') },
    value => { value.token = 'private' },
  ]) {
    const value = structuredClone(original); change(value)
    assert.equal(parseComputerToolManifest(value), undefined)
  }
  for (const value of [undefined, null, {}, 'all', [], { tools: 'all' }]) assert.equal(parseComputerToolManifest(value), undefined)
  const cyclic = structuredClone(original); cyclic.constraints.imageMediaTypes.push(cyclic)
  assert.equal(parseComputerToolManifest(cyclic), undefined)
  assert.deepEqual(parseComputerToolManifest(original), original)
})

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
        foreground: input => owned('foreground', input, { output: 'foreground' }),
        close: () => owned('close', {}, { cleanup: 'completed', processes: [] }) }
    } },
    files: { execute: input => owned('files', input, { result: { content: 'file' } }) },
  })
  const binding = { path: '/fixed/workspace' }
  const requests = [
    { name: 'bash', arguments: { command: 'echo legacy' } },
    { name: 'apply_patch', arguments: { patch: 'legacy patch' } },
    { name: 'exec_command', arguments: { cmd: 'echo process' } },
    { name: 'write_stdin', arguments: { session_id: 1, chars: 'next' } },
    { name: 'claude_code_Bash', arguments: { command: 'echo foreground', timeout: 100 } },
    { name: 'deepseek_harness_bash', arguments: { description: 'run fixture', command: 'echo deepseek', timeoutMs: 200, workdir: '/other' } },
    { name: 'codex_apply_patch', arguments: { patch: 'old patch' } },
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
    ['bash', 'apply-patch', 'execute', 'write', 'foreground', 'foreground', 'apply-patch', 'files'])
  for (const event of events.filter(event => ['bash', 'apply-patch', 'openScope', 'files'].includes(event.kind))) {
    assert.equal(event.input.projectId, undefined, 'resource tools do not receive Agent project identities')
    assert.equal(event.input.workspacePath, '/fixed/workspace')
  }
  assert.deepEqual(events.find(event => event.kind === 'execute').input, { command: 'echo process' })
  assert.deepEqual(events.find(event => event.kind === 'write').input, { sessionId: 1, chars: 'next' })
  assert.equal(events.find(event => event.kind === 'files').input.request.operation, 'read')
  assert.equal(events.find(event => event.kind === 'files').input.scopeId, 'session', 'image resources use the owning Session scope at the adapter only')
  assert.deepEqual(events.find(event => event.kind === 'foreground').input, { command: 'echo foreground', timeoutMs: 100 })
  assert.deepEqual(events.filter(event => event.kind === 'foreground')[1].input,
    { command: 'echo deepseek', timeoutMs: 200, workdir: '/other' })
  assert.equal(execution.close().done, done)
})

test('a Computer can declare a bounded, data-only directory unknown to the server', async () => {
  const { createNativeComputerToolManifest } = await import('../packages/app-harness/dist/core/computer/tool-support.js')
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
    value => { value.tools[0].definition.name = 'renamed' },
    value => { value.tools[0].definitionHash = '0'.repeat(64) },
    value => { value.tools[0].definition.command = 'run' },
    value => { value.tools[0].execute = 'run' },
    value => { value.tools[1].shell = 'opaque' },
    value => { value.revision = 'a'.repeat(64) },
    value => { value.bundledHistory = true },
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
  assert.equal(manifest.bundledHistory, true)
  assert.deepEqual(personal(), manifest)
  assert.deepEqual(parseComputerToolManifest(manifest), manifest)
  const prefix = { darwin: 'macos.', linux: 'linux.', win32: 'windows.' }[process.platform]
  const shared = listTools().map(tool => tool.toolId)
  const ids = manifest.tools.map(tool => tool.toolId)
  const command = manifest.tools.find(item => item.toolId === 'codex.exec_command')
  if (command) assert.equal(command.shell, process.platform === 'win32' ? 'pwsh' : 'bash')
  assert.equal(ids.includes('codex.write_stdin'), !!command)
  assert.equal(ids.includes('anybox.bash'), command?.shell === 'bash')
  assert.equal(manifest.tools.find(tool => tool.toolId === 'claude-code.Read').definition.name, 'read_file')
  for (const tool of manifest.tools) assert.doesNotMatch(tool.definition.name, /^(codex_|claude_code_|deepseek_harness_)/)
  assert.ok(ids.filter(id => !shared.includes(id)).every(id => id.startsWith(prefix)))
  assert.ok(ids.includes('codex.apply_patch'))
  assert.ok(manifest.tools.every(tool => !('execute' in tool)))
  const empty = createWorkerToolset([])
  assert.equal(empty.bundled, false)
  assert.notEqual(empty.toolManifest.bundledHistory, true)
  assert.deepEqual(empty.toolManifest.tools, [])
})

for (const app of ['harness', 'personal-agent']) {
  test(`${app} keeps pre-manifest remote Computer names separate from the cold local directory`, async () => {
    const { computerToolRegistration } = await import(`../packages/app-${app}/dist/core/tool-environments/computer.js`)
    const unit = { unitKind: 'computer', state: 'approved', epoch: 1, scope: { kind: 'computer', tools: ['claude-code.Read'] } }
    const remote = { ...unit, origin: 'remote', attachmentId: 'remote', unitId: 'old' }
    const local = { ...unit, origin: 'local', attachmentId: 'local:computer', unitId: 'local' }
    const targets = computerToolRegistration.targets({
      [`${app}.unit-attachments`]: { listIn: () => [remote, local] },
      [`${app}.unit-transport`]: { connection: id => id === remote.attachmentId
        ? { attachmentId: id, unitId: remote.unitId, capabilities: { tools: 'all' } } : undefined },
      [app === 'harness' ? 'computer.local-worker' : 'personal-agent.computer.local-worker']: { observedInfo: () => undefined },
    })
    assert.deepEqual(targets.map(target => target.tools.map(tool => [tool.definition.name, tool.version])), [
      [['claude_code_Read', '1.0.0']], [['read_file', '2.0.0']],
    ])
  })
}

test('an upgraded Computer keeps exact grants and pinned calls without publishing retired tools', async () => {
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
  const read = 'claude-code.Read', retired = 'deepseek-harness.read'
  const selected = () => catalog.snapshot(['computer'], { computer: [read, retired] }, undefined, undefined, placements)
  const previous = id => historicalComputerTools.find(tool => tool.toolId === id)
  const permission = id => functionKey(computerToolEnvironmentDescriptor, targetId, previous(id))
  const snapshot = selected()
  assert.deepEqual(snapshot.environments[0].tools.map(tool => tool.definition.name), ['read_file'])
  assert.deepEqual(bindings.routes(snapshot.environments, ['read_file'], targets)[0].tool, permission(read))
  assert.equal(bindings.available().some(tool => tool.toolId === retired), false)
  const old = structuredClone(snapshot)
  old.environments[0].tools = [read, retired].map(toolId => {
    const { version, definition } = previous(toolId)
    return { toolId, version, definition, targetId }
  })
  assert.deepEqual(catalog.validate(old), old)
  const routes = bindings.routes(old.environments, ['claude_code_Read', 'deepseek_harness_read'], targets)
  assert.deepEqual(routes.map(route => route.tool), [permission(read), permission(retired)])
  unit.scope.tools = [read]
  assert.throws(() => catalog.validate(old), /unavailable/)
  unit.scope.tools = 'all'
  const { toolId, version, definition } = snapshot.environments[0].tools[0]
  manifest = createNativeComputerToolManifest([{ toolId, version, definition: { ...definition, description: 'Custom reader' } }])
  assert.throws(() => catalog.validate(old), /unavailable/)
  assert.throws(() => catalog.validate(snapshot), /unavailable/)
  assert.notDeepEqual(bindings.routes(selected().environments, ['read_file'], targets)[0].tool, permission(read))
  manifest = createComputerToolManifest([read])
  assert.equal(selected().environments[0].tools[0].definition.name, 'claude_code_Read')
})
