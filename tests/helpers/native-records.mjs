import { randomUUID } from 'node:crypto'
import { createProtocolAgentsComponent, createProtocolAgentBindingComponent } from '../../packages/app-harness/dist/core/protocol-agents/registry.js'
import { createContextCompactionComponent } from '../../packages/app-harness/dist/core/compaction/component.js'
import { modelSnapshot } from './controlled-models.mjs'

/** The execution-side components a hand-assembled Run admission depends on besides Session and Runtime. */
export async function installTestProtocolAgents(root) {
  if (!root.get('harness.protocol-agents')) {
    await root.installComponent(createProtocolAgentsComponent())
    await root.installComponent(createProtocolAgentBindingComponent('chat-completions'))
  }
  if (!root.get('harness.context-compaction')) {
    await root.installComponent(createContextCompactionComponent({ now: () => new Date().toISOString(), newId: randomUUID }, []))
  }
}
export function nativeRegistration(input, snapshot = modelSnapshot(), prompts = [], parentContextRef = null, initialization) {
  return { binding: { protocolId: snapshot.protocolId, generationId: 'test-binding', driverVersion: snapshot.protocolVersion,
    loopVersion: '1.0.0', recordFormatVersion: 1, viewSchemaVersion: 1 },
    initialization: initialization ?? { schemaVersion: 1, prompts: prompts.filter(prompt => prompt.kind !== 'task-template'), tools: [], toolContractVersion: 'known-tools-v1' },
    input: { schemaVersion: 1, raw: input.input, text: input.input, template: null }, parentContextRef }
}
export async function registerNativeRun(records, id, input, now, prompts = [], snapshot = modelSnapshot(), suppliedInitialization, authorization) {
  const history = await records.loadNativeHistory(input.sessionId, input.parentNodeId)
  const initialization = history?.initialization ?? await records.loadNativeInitialization(input.sessionId) ?? suppliedInitialization
  return records.registerRun(id, input, now, prompts, snapshot, { ...nativeRegistration(input, snapshot, prompts, history?.contextRef ?? null, initialization), ...authorization })
}
export const completedOutcome = (id, output, snapshot = modelSnapshot()) => ({ kind: 'completed', output, resultRecordIds: [`response:${id}`],
  records: [{ id: `request:${id}`, exchangeId: `exchange:${id}`, kind: 'request', formatVersion: 1, payload: { messages: [{ role: 'user', content: id }], tools: [] } },
    { id: `response:${id}`, exchangeId: `exchange:${id}`, kind: 'response', formatVersion: 1, payload: { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: output } }] } }],
  checkpoint: { protocolId: snapshot.protocolId, recordFormatVersion: 1, modelSnapshot: snapshot } })
export const completeNativeRun = (records, id, output, now) => records.settleRun(id, completedOutcome(id, output), now)
export function sessionInitialization(session, prompts = [], tools = []) {
  return session.toolEnvironments ? { schemaVersion: 3, prompts, tools, toolContractVersion: 'tool-environments-v1',
    toolSelection: session.toolSelection, toolEnvironments: session.toolEnvironments }
    : { schemaVersion: 1, prompts, tools, toolContractVersion: 'known-tools-v1' }
}
export async function prepareTestProgram(root, id, input) {
  const session = await root.get('harness.sessions').getSession(input.sessionId)
  const access = { agentId: session.agentId, functions: [] }
  const program = await root.get('harness.protocol-agents').prepare({ runId: id, sessionId: input.sessionId, modelId: input.modelId ?? 'default',
    signal: new AbortController().signal, initialization: sessionInitialization(session),
    input: { schemaVersion: 1, raw: input.input, text: input.input, template: null } })
  try {
    const accepted = await root.get('harness.session-runs').registerRun(id, input, 'now', [], program.modelSnapshot,
      { binding: program.binding, input: program.input, initialization: program.initialization, parentContextRef: null,
        access, selectionVersion: session.environmentSelection?.version })
    return { program, run: accepted.run }
  } catch (error) { try { await program.close() } finally { program.release() }; throw error }
}
