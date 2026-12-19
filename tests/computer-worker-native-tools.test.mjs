import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { historicalComputerTools } from '@anybox/computer-tools/contracts'

const owner = { runId: 'run', runOwnerEpoch: 1, attachmentId: 'local:computer' }
const tool = { toolId: 'mac.finder_selection', version: '1',
  definition: { name: 'finder_selection', description: 'Return the current selection.',
    parameters: { type: 'object', properties: { count: { type: 'integer', minimum: 1 } }, required: ['count'], additionalProperties: false } } }

async function open(t, app, tools, externalDirectory) {
  const [{ openComputerWorker }, { connectLocalComputerWorker }] = await Promise.all(
    ['worker-server', 'worker-client'].map(name => import(`../packages/${app}/dist/core/computer/${name}.js`)))
  const path = externalDirectory ?? await realpath(await mkdtemp(join(tmpdir(), 'anybox-native-worker-')))
  const directory = join(path, 'worker')
  const worker = await openComputerWorker(directory, { tools })
  const port = connectLocalComputerWorker({ directory, autoStart: false })
  const close = async () => { await port.closeObserver(); await worker.close() }
  t.after(async () => {
    try { await close() } finally { if (!externalDirectory) await rm(path, { recursive: true, force: true }) }
  })
  return { ...await claim(app, port, path), close }
}

async function claim(app, port, path) {
  const { computerDeclarationDigest } = await import(`../packages/${app}/dist/core/computer/operations-domain.js`)
  const info = await port.info()
  await port.claimRun(owner)
  const submission = (operationId, contract = tool, args = { count: 2 }) => {
    const declaration = { schemaVersion: 1, operationId, runId: owner.runId, sessionId: 'session', projectId: 'project', tool: contract,
      request: { id: 'call-' + operationId, name: contract.definition.name, arguments: args },
      workspaceId: 'workspace', workspaceRevision: 0, computerId: 'local',
      spec: { providerId: 'local', platform: process.platform, architecture: process.arch } }
    return { ...owner, operationId, kind: 'tool', declaration, declarationDigest: computerDeclarationDigest(declaration), workerBootId: info.bootId,
      binding: { bindingId: 'binding', reservationId: 'reservation', workspaceId: 'workspace', projectId: 'project', scopeId: owner.runId,
        computerId: 'local', computerInstanceId: info.workerId + ':' + info.bootId, instanceGeneration: 1, workspaceEpoch: 1, revision: 0, path, preparedAt: 'now' } }
  }
  const finish = async operationId => {
    for (let n = 0; n < 500; n++) {
      const operation = await port.get({ ...owner, operationId })
      if (['succeeded', 'cancelled', 'failed', 'outcome-unknown'].includes(operation?.state)) return operation
      await delay(10)
    }
    assert.fail('worker did not finish ' + operationId)
  }
  return { port, info, path, submission, finish }
}

for (const app of ['app-harness', 'app-personal-agent']) {
  test(app + ' worker accepts only its own immutable declarations and preserves receipts when a tool is removed', async t => {
    const calls = []
    const registration = { ...structuredClone(tool), execute(input) {
      calls.push(input)
      return { result: Promise.resolve({ result: input.arguments.count }), done: Promise.resolve(), cancel() {} }
    } }
    const current = await open(t, app, [registration])
    registration.definition.name = 'replaced'
    registration.execute = () => assert.fail('handler replaced after registration')
    const report = (await current.port.info()).toolManifest
    assert.equal(report.schemaVersion, 2)
    assert.equal(report.bundledHistory, undefined)
    assert.equal(report.tools.length, 1)
    assert.deepEqual(report.tools[0].definition, tool.definition)
    assert.equal(report.tools[0].execute, undefined)
    const { toolId, version, definition } = historicalComputerTools.find(entry => entry.toolId === 'claude-code.Read')
    await assert.rejects(current.port.submit(current.submission('old-read', { toolId, version, definition },
      { file_path: 'fixture.txt' })), { code: 'worker-scope-rejected' })
    for (const [field, invalid] of Object.entries({
      version: { ...tool, version: '2' }, toolId: { ...tool, toolId: 'anybox.bash' },
      definition: { ...tool, definition: { ...tool.definition, description: 'changed' } },
    })) {
      await assert.rejects(current.port.submit(current.submission(field, invalid)), { code: 'worker-scope-rejected' })
      assert.equal(await current.port.get({ ...owner, operationId: field }), undefined)
    }
    await assert.rejects(current.port.submit(current.submission('bad-input', tool, { count: -1 })), { code: 'worker-invalid' })
    assert.equal(calls.length, 0)
    const input = current.submission('ok')
    await current.port.submit(input)
    const original = await current.finish('ok')
    assert.equal(original.state, 'succeeded')
    assert.deepEqual(original.observation, { name: 'finder_selection', result: 2 })
    assert.equal(calls[0].workspacePath, current.path)
    assert.equal(calls[0].operationId, 'ok')
    assert.equal(calls[0].sessionId, 'session')
    assert.deepEqual(await current.port.submit(input), original)
    await current.close()
    const empty = await open(t, app, [], current.path)
    assert.deepEqual(empty.info.toolManifest.tools, [])
    assert.deepEqual(await empty.port.get({ ...owner, operationId: 'ok' }), original)
    await assert.rejects(empty.port.submit(empty.submission('new')), { code: 'worker-scope-rejected' })
    assert.equal(calls.length, 1)
    await empty.close()
  })
}

test('per-operation cancellation reaches a native handler and waits for its done after an early result', { timeout: 15_000 }, async t => {
  const called = Promise.withResolvers(), cancelled = Promise.withResolvers(), exit = Promise.withResolvers()
  const worker = await open(t, 'app-harness', [{ ...tool, execute({ signal }) {
    called.resolve(signal)
    return { result: Promise.resolve({ result: 'already sent' }), done: exit.promise, cancel: reason => cancelled.resolve(reason) }
  } }])
  try {
    await worker.port.submit(worker.submission('started'))
    const signal = await called.promise
    await worker.port.submit({ ...owner, operationId: 'stop', kind: 'cancel', targetOperationId: 'started', declarationDigest: 'stop' })
    assert.equal(await cancelled.promise, 'run-cancelled')
    assert.equal(signal.aborted, true)
    for (const operationId of ['started', 'stop']) {
      assert.ok(['starting', 'running'].includes((await worker.port.get({ ...owner, operationId })).state))
    }
  } finally { exit.resolve() }
  assert.equal((await worker.finish('stop')).state, 'succeeded')
  assert.equal((await worker.finish('started')).observation.result, 'already sent')
})

test('foreground worker CLI loads the explicit local example and serves only its tool', { timeout: 30_000 }, async t => {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'anybox-native-cli-')))
  const directory = join(path, 'worker')
  const cli = fileURLToPath(new URL('../packages/distribution/dist/entrypoints/anybox-main.js', import.meta.url))
  const example = fileURLToPath(new URL('../examples/computer-worker-tools.mjs', import.meta.url))
  const { connectLocalComputerWorker } = await import('../packages/app-harness/dist/core/computer/worker-client.js')
  const port = connectLocalComputerWorker({ directory, autoStart: false })
  const child = spawn(process.execPath, [cli, 'computer-worker', 'serve', directory, '--tools', example],
    { cwd: path, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const exited = once(child, 'exit')
  let error = ''
  child.stderr.on('data', chunk => { error += chunk })
  t.after(async () => {
    await port.closeObserver()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
    await rm(path, { recursive: true, force: true })
  })
  const ready = await Promise.race([once(child.stdout, 'data'), exited.then(() => undefined)])
  assert.ok(ready, error)
  const worker = await claim('app-harness', port, path)
  assert.equal(worker.info.toolManifest.tools.length, 1)
  const { toolId, version, definition } = worker.info.toolManifest.tools[0]
  assert.equal(toolId, 'example.machine_status')
  await port.submit(worker.submission('probe', { toolId, version, definition }, {}))
  const { state, observation } = await worker.finish('probe')
  assert.equal(state, 'succeeded')
  assert.equal(observation.result.platform, process.platform)
  assert.equal(observation.result.architecture, process.arch)
  assert.ok(observation.result.parallelism >= 1)
  await port.shutdown()
  assert.equal((await exited)[0], 0, error)
})

test('the worker CLI rejects implicit, remote and malformed tool sources before opening a worker', async t => {
  const path = await mkdtemp(join(tmpdir(), 'anybox-native-cli-invalid-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  const directory = join(path, 'unused'), bad = join(path, 'bad.mjs')
  await writeFile(bad, 'throw new Error("untrusted diagnostic")')
  for (const app of ['app-harness', 'app-personal-agent']) {
    const { main } = await import(`../packages/${app}/dist/entrypoints/computer-worker-main.js`)
    for (const source of ['tools.mjs', 'https://example.invalid/tools.mjs', 'data:text/javascript,export default []', '//host/share/tools.mjs']) {
      await assert.rejects(main(['serve', directory, '--tools', source]), /absolute local module path/)
    }
    await assert.rejects(main(['serve', directory, '--tools', bad]), { message: '--tools requires a readable local module exporting a tools array' })
    await assert.rejects(main(['start', directory, '--tools', bad]), /Usage/)
    await assert.rejects(main(['serve', directory, '--tools']), /Usage/)
  }
  await assert.rejects(realpath(directory), { code: 'ENOENT' })
})
