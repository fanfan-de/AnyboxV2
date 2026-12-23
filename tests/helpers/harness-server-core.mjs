import { installHarnessServerCore } from '../../packages/app-harness/dist/core/index.js'
import { runAdmissionServiceKey } from '../../packages/app-harness/dist/core/run/component.js'
import { createBashComponent } from '@anybox/computer-tools/bash'
import { createApplyPatchComponent } from '@anybox/computer-tools/apply-patch'
import { createProcessToolsComponent } from '@anybox/computer-tools/processes'
import { createFileToolsComponent } from '@anybox/computer-tools/files'
import { createControlledComputerWorker } from './computer-services.mjs'

/** The deployment's own Node.js, for fixtures whose Runs are offered run_tool_script. */
export const nodeScriptRuntime = () => ({ executable: process.execPath, prefixArgs: [] })
// Fixtures stand for a deployment without a script runtime unless they supply one: their Runs declare
// exactly the tools a test selects and send exactly the text it wrote.
const noScriptRuntime = () => { throw new Error('background-runtime-unavailable') }

/** Test application host: its close owns the root; the Harness facade has no close method. */
export async function createTestHarnessServerCore(root, options, { legacyTools = true } = {}) {
  let installation
  try {
    // These providers belong to the fixture worker. Install without waiting for
    // Projects, which the application composition supplies on this same root.
    // The composition's router serves `computer.worker`; the fixture only stands in for the loopback worker behind it.
    if (!root.get('computer.local-worker')) {
      if (!root.get('tools.images')) await root.installComponent({ name: 'fixture-tool-images', inject: ['harness.image-assets'], apply(ctx, _config, deps) {
        ctx.provide('tools.images', { importImage: (...args) => deps['harness.image-assets'].importImage(...args) })
      } })
      const fibers = [createBashComponent(), createApplyPatchComponent(), createProcessToolsComponent(), createFileToolsComponent()]
        .map(component => root.installComponent(component))
      for (const fiber of fibers) void Promise.resolve(fiber).catch(() => {})
      const worker = createControlledComputerWorker(root, { serviceKey: 'computer.local-worker' })
      await root.installComponent(worker.component)
    }
    installation = await installHarnessServerCore(root, { scriptRuntime: noScriptRuntime, ...options })
  }
  catch (error) {
    try { await root.fiber.dispose() } catch (cleanup) { throw new AggregateError([error, cleanup], 'Test application startup and cleanup failed') }
    throw error
  }
  // Loop fixtures select Bash and Apply Patch explicitly. Production
  // and library integration fixtures use the default nine tools.
  if (legacyTools) for (const agent of options.agents) {
    const selection = await installation.api.getAgentTools(agent.id)
    if (selection.revision === 0) {
      const ids = ['anybox.bash', 'codex.apply_patch']
      const authority = root.get('harness.execution-environments')
      const grants = await authority.get(agent.id)
      const tools = grants.grants.map(item => item.tool)
      for (const tool of await installation.api.environmentTools(agent.id)) {
        if (tool.environmentId === 'computer' && ids.includes(tool.toolId) && !tools.some(item => JSON.stringify(item) === JSON.stringify(tool))) tools.push(tool)
      }
      await authority.set({agentId:agent.id,expectedRevision:grants.revision,requestId:'fixture-legacy-tools:'+agent.id,tools})
      await installation.api.setAgentTools(agent.id, { toolIds: ids, expectedRevision: selection.revision })
    }
  }
  let closing
  const close = () => {
    if (closing) return closing
    const api = root.get('host.http')
    root.get(runAdmissionServiceKey)?.closeAdmission()
    closing = (async () => {
      const invoke = work => Promise.resolve().then(work)
      const listener = invoke(() => api?.close())
      const core = (async () => {
        const results = await Promise.allSettled([invoke(() => root.get('harness.http')?.close())])
        // Ordinary handlers finish before their providers close. Retained Run
        // leases belong to the listener and must drain alongside core cleanup.
        results.push(...await Promise.allSettled([invoke(() => installation.close())]))
        const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
        if (errors.length) throw new AggregateError(errors, 'Test application request and core cleanup failed')
      })()
      const results = await Promise.allSettled([listener, core])
      try { await root.fiber.dispose() } catch (error) { results.push({ status: 'rejected', reason: error }) }
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
      if (errors.length) throw new AggregateError(errors, 'Test application cleanup failed')
    })()
    return closing
  }
  return Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(installation.api),
    root: { value: root, enumerable: true }, close: { value: close, enumerable: true } })
}
