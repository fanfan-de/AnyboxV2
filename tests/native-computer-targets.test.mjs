import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { createHostAccessComponent } from '../packages/host/dist/access.js'
import { hostHttpServiceKey } from '../packages/host/dist/component.js'
import { installHarnessServerCore } from '../packages/app-harness/dist/core/index.js'
import { createImageAssetsComponent } from '../packages/app-harness/dist/core/image/component.js'
import { unitTransportServiceKey } from '../packages/app-harness/dist/core/unit/transport-component.js'
import { computerToolTarget } from '../packages/app-harness/dist/core/tool-environments/computer.js'
import { openComputerWorker } from '../packages/app-harness/dist/core/computer/worker-server.js'
import { connectLocalComputerWorker } from '../packages/app-harness/dist/core/computer/worker-client.js'
import { createFixtureApplicationApiComponent } from './helpers/application-api.mjs'
import { grantComputerTools } from './helpers/computer-grants.mjs'
import { controlledModels } from './helpers/controlled-models.mjs'

const immediate = value => ({ result: Promise.resolve(value), done: Promise.resolve(), cancel() {} })
const key = target => JSON.stringify(['computer', target.attachmentId])

test('two dial-out Computers supply unrelated native catalogs and distinct schemas for one shared function name', { timeout: 60_000 }, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'anybox-native-targets-')))
  const localWorkerDirectory = join(directory, 'unused-local')
  const root = new Context(), workers = [], calls = [], requests = [], script = []
  let core
  t.after(async () => {
    try {
      await core?.close()
      await Promise.all(workers.map(worker => worker.close()))
      await root.fiber.dispose()
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
  const models = controlledModels({ call(input) {
    requests.push(input)
    const step = script.shift()
    return immediate(step ? { status: 'completed', text: '', toolCalls: [step] } : 'finished')
  } })
  await root.installComponent(createLocalSqliteComponent(join(directory, 'harness.sqlite')))
  await root.installComponent(createImageAssetsComponent({ directory: join(directory, 'images') }))
  await root.installComponent(models.component())
  await root.installComponent(createHostAccessComponent('native worker test'))
  core = await installHarnessServerCore(root, { agents: [{ id: 'assistant', modelId: 'default', instructions: 'Inspect these machines.' }],
    localWorkerDirectory, computerTransport: { claimTimeoutMs: 2_000 } })
  const { api } = core
  await root.installComponent(createFixtureApplicationApiComponent(root, api.listAgents(), 0, { authenticated: true }))
  const harnessUrl = root.get(hostHttpServiceKey).url
  const attach = async (name, tools) => {
    const path = join(directory, name), workerDir = join(directory, 'worker-' + name)
    await mkdir(path)
    const credentials = new Map()
    const worker = await openComputerWorker(workerDir, { tools, dialout: { pollWaitMs: 250, getWaitMs: 100 },
      openEntry: (_service, id) => ({ getPassword: async () => credentials.get(id),
        setPassword: async value => { credentials.set(id, value) }, deleteCredential: async () => credentials.delete(id) }) })
    workers.push(worker)
    const client = connectLocalComputerWorker({ directory: workerDir, autoStart: false })
    try {
      const ceiling = { kind: 'computer', projects: [path], tools: 'all' }
      const { code } = await api.createUnitAttachCode({ unitKind: 'computer', scope: ceiling })
      const { attachmentId } = await client.control.consumeAttachCode({ harnessUrl, code, ceiling })
      const transport = root.get(unitTransportServiceKey)
      for (let n = 0; n < 500; n++) {
        if (transport.connection(attachmentId)?.connected) {
          const attachment = (await api.listUnitAttachments()).find(unit => unit.attachmentId === attachmentId)
          return { path, attachmentId, targetId: computerToolTarget(attachment) }
        }
        await delay(20)
      }
      assert.fail('worker never connected')
    } finally { await client.closeObserver() }
  }
  const tool = (toolId, name, arg, type) => ({
    toolId, version: '1', definition: { name, description: 'Provided by ' + toolId,
      parameters: { type: 'object', required: [arg], properties: { [arg]: { type } }, additionalProperties: false } },
    execute({ workspacePath, arguments: args }) {
      calls.push([workspacePath, toolId, args])
      return immediate({ result: { toolId, value: args[arg] } })
    },
  })
  const a = await attach('alpha', [{ ...tool('alpha.inspect', 'inspect', 'label', 'string'), shell: 'bash' }])
  const b = await attach('beta', [{ ...tool('beta.inspect', 'inspect', 'index', 'integer'), shell: 'pwsh' },
    tool('beta.switch', 'switch_mode', 'enabled', 'boolean')])
  const inventory = await api.environmentTools('assistant')
  const supplied = target => inventory.filter(tool => tool.targetId === target.targetId).map(tool => tool.toolId).sort()
  assert.deepEqual(supplied(a), ['alpha.inspect'])
  assert.deepEqual(supplied(b), ['beta.inspect', 'beta.switch'])
  const project = await api.openProject(a.path, { computerAttachmentId: a.attachmentId })
  const initial = await api.listProjectWorkspaces(project.id)
  const configured = await api.addProjectWorkspace(project.id, { name: 'beta', path: b.path, computerAttachmentId: b.attachmentId,
    requestId: 'attach-beta', expectedRevision: initial.revision })
  const selection = { workspaceIds: configured.workspaces.map(item => item.id), projectWorkspaceRevision: configured.revision }
  const preference = { expectedVersion: 0, environmentIds: ['computer'], toolIdsByTarget: { [key(a)]: supplied(a), [key(b)]: supplied(b) } }
  await assert.rejects(api.setAgentEnvironmentSelection('assistant', { ...preference, toolIdsByTarget: { [key(a)]: ['beta.inspect'] } }),
    { code: 'invalid-environment-input' })
  await api.setAgentEnvironmentSelection('assistant', preference)
  await grantComputerTools(root, api, [a.attachmentId], supplied(a))
  await assert.rejects(api.createSession(project.id, 'assistant', undefined, selection), { code: 'workspace-tools-unavailable' })
  assert.deepEqual(calls, [], 'discovery and preferences grant no execution rights')
  await grantComputerTools(root, api, [b.attachmentId], supplied(b))
  const session = await api.createSession(project.id, 'assistant', undefined, selection)
  const snapshot = session.toolEnvironments.environments.find(env => env.environmentId === 'computer')
  assert.deepEqual(snapshot.tools.map(tool => [tool.definition.name, tool.originalName, tool.targetId]).sort(), [
    ['main__inspect', 'inspect', a.targetId], ['workspace2__inspect', 'inspect', b.targetId], ['workspace2__switch_mode', 'switch_mode', b.targetId],
  ])
  script.push({ id: 'one', name: 'main__inspect', arguments: { label: 'only alpha' } },
    { id: 'two', name: 'workspace2__inspect', arguments: { index: 7 } },
    { id: 'three', name: 'workspace2__switch_mode', arguments: { enabled: true } })
  const run = await api.waitRun((await api.startRun({ sessionId: session.id, parentNodeId: null,
    input: 'Inspect both computers and change the second mode.', idempotencyKey: 'inspect' })).id)
  const events = await api.getRunEvents(run.id)
  assert.equal(run.status, 'completed', JSON.stringify({ error: run.error, events }))
  assert.deepEqual(requests[0].tools.map(tool => [tool.name, tool.parameters.required]).sort(), [
    ['main__inspect', ['label']], ['run_tool_script', ['code']], ['workspace2__inspect', ['index']], ['workspace2__switch_mode', ['enabled']],
  ])
  const system = requests[0].messages.filter(message => message.role === 'system').map(message => message.content).join('\n')
  assert.match(system, /main__inspect defaults to Bash/)
  assert.match(system, /workspace2__inspect defaults to PowerShell 7/)
  assert.doesNotMatch(system, /Provided by|codex_exec_command/)
  assert.deepEqual(calls, [[a.path, 'alpha.inspect', { label: 'only alpha' }], [b.path, 'beta.inspect', { index: 7 }],
    [b.path, 'beta.switch', { enabled: true }]])
  assert.deepEqual(events.filter(event => event.kind === 'tool-observed').map(event => event.result.value), ['only alpha', 7, true])
  assert.deepEqual((await api.getSession(session.id)).toolEnvironments, session.toolEnvironments)
  assert.equal(existsSync(localWorkerDirectory), false)
})
