import { environmentManagerKey } from '../core/tool-environments/access.js'
import { createEnvironmentManagement, targetKey } from '@anybox/execution-environments/management'
import type { ExecutionEnvironmentManager } from '@anybox/execution-environments'
import { mcpEnvironmentServiceKey } from '../core/tool-environments/mcp.js'
import type { McpEnvironmentPort } from '@anybox/mcp-environment'
import { computerToolTarget } from '../core/tool-environments/computer.js'
import type { ProductActivityPort } from '@anybox/application-api/contracts'
import { failure } from '@anybox/application-api/node'
import type { Component, Context } from '@nya/core'
import { runServiceKey } from '../core/run/component.js'
import type { RunPort } from '../core/run/component.js'
import { sessionServiceKey } from '../core/session/port.js'
import type { SessionPort } from '../core/session/port.js'
import { createHarnessServerHttpHandler } from './handler.js'
import { nativeSearchTool, modelsError, modelsServiceKey, modelsSettingsServiceKey, modelsCatalogServiceKey } from '@anybox/models'
import type { ModelsService, ModelsSettingsService, ModelsCatalogService } from '@anybox/models'
import { harnessServerProviderTemplates } from '../server-models.js'
import { projectServiceKey } from '../core/project/component.js'
import type { ProjectPort } from '../core/project/component.js'
import type { HarnessServerApiCommands, HarnessServerHttpHandler } from './handler.js'
import { directoryPickerServiceKey } from '@anybox/directory-picker'
import type { DirectoryPickerPort } from '@anybox/directory-picker'
import { promptServiceKey } from '../core/prompt/component.js'
import type { PromptPort } from '../core/prompt/component.js'
import { skillsServiceKey, type SkillsPort } from '../core/skill/port.js'
import { agentPromptServiceKey } from '../core/agent/prompt-binding-component.js'
import type { AgentPromptPort } from '../core/agent/prompt-binding-component.js'
import { runChangedEvent, runViewEvent } from '../core/run/notifications.js'
import { compactionChangedEvent, contextCompactionServiceKey } from '../core/compaction/port.js'
import type { ContextCompactionPort } from '../core/compaction/port.js'
import { decodeProtocolView } from '../core/view/decode.js'
import { projectProtocolRecords } from '../core/protocol-agents/projection.js'
import { listTools } from '../core/tool/catalog.js'
import { unitAttachmentsServiceKey } from '../core/unit/port.js'
import type { UnitAttachmentsPort } from '../core/unit/port.js'
import { unitTransportServiceKey } from '../core/unit/transport-component.js'
import type { UnitTransportPort } from '../core/unit/transport-component.js'
import { projectComputerEnvironments } from '../core/computer/environments.js'
import { localComputerWorkerControlServiceKey, localComputerWorkerServiceKey } from '../core/computer/worker-port.js'
import type { ComputerWorkerPort, LocalComputerWorkerControl } from '../core/computer/worker-port.js'

export const harnessServerHttpServiceKey = 'harness.http'

const localActorId = 'local-web-user'

type CommandDependencies = {
  [environmentManagerKey]: ExecutionEnvironmentManager
  [mcpEnvironmentServiceKey]?: McpEnvironmentPort
  [sessionServiceKey]: SessionPort
  [runServiceKey]: RunPort
  [contextCompactionServiceKey]: ContextCompactionPort
  [modelsServiceKey]: ModelsService
  [modelsSettingsServiceKey]: ModelsSettingsService
  [modelsCatalogServiceKey]: ModelsCatalogService
  [projectServiceKey]: ProjectPort
  [directoryPickerServiceKey]?: DirectoryPickerPort
  [promptServiceKey]: PromptPort
  [skillsServiceKey]?: SkillsPort
  [agentPromptServiceKey]: AgentPromptPort
  [unitAttachmentsServiceKey]: UnitAttachmentsPort
  [unitTransportServiceKey]: UnitTransportPort
  [localComputerWorkerControlServiceKey]: LocalComputerWorkerControl
  [localComputerWorkerServiceKey]?: ComputerWorkerPort
}

function createCommands(agentIds: readonly Readonly<{ id: string }>[], deps: CommandDependencies, instanceId: () => string | null): HarnessServerApiCommands {
  const mcp = deps[mcpEnvironmentServiceKey]
  const skills = deps[skillsServiceKey]
  return {
    mcpConnections: mcp,
    skills: skills?.configured ? skills : undefined,
    listAgents: () => agentIds,
    environmentManagement: createEnvironmentManagement({
      mcpManagement: mcp !== undefined,
      mcpStdio: mcp?.stdioSupported(),
      get targetedTools() { return deps[sessionServiceKey].targetedTools },
      agents: () => agentIds,
      grants: () => deps[environmentManagerKey],
      tools: id => deps[sessionServiceKey].environmentTools(id),
      preference: id => deps[sessionServiceKey].getAgentEnvironmentSelection(id),
      setPreference: (id, input) => deps[sessionServiceKey].setAgentEnvironmentSelection(id, input),
      async names(tools) {
        const names = new Map<string, string>()
        for (const unit of await deps[unitAttachmentsServiceKey].list()) {
          if (unit.unitKind !== 'computer' || !unit.unitId) continue
          const target = computerToolTarget({ attachmentId: unit.attachmentId, unitId: unit.unitId, epoch: unit.epoch })
          names.set(targetKey('computer', target), unit.origin === 'local' ? '执行端本机' : unit.unitId)
        }
        if (tools.some(tool => tool.environmentId === 'model-search')) for (const provider of deps[modelsSettingsServiceKey].configuredProviders()) {
          const tool = nativeSearchTool(provider)
          if (tool) names.set(targetKey(tool.environmentId, tool.targetId), `${provider.name} · ${provider.protocolId}`)
        }
        return names
      },
    }),
    listTools,
    instanceId,
    async listComputerEnvironments() {
      const attachments = await deps[unitAttachmentsServiceKey].list()
      return projectComputerEnvironments(attachments, { platform: process.platform, architecture: process.arch },
        new Map(attachments.map(attachment => [attachment.attachmentId, deps[unitTransportServiceKey].connection(attachment.attachmentId) ?? false])),
        deps[localComputerWorkerServiceKey]?.observedInfo?.())
    },
    listUnitAttachments: () => deps[unitAttachmentsServiceKey].list(),
    createUnitAttachCode: input => deps[unitAttachmentsServiceKey].createAttachCode(input),
    revokeUnitAttachment: id => deps[unitAttachmentsServiceKey].revoke(id),
    attachUnit: input => deps[unitAttachmentsServiceKey].attach(input),
    authenticateUnit: authorization => deps[unitTransportServiceKey].authenticate(authorization),
    pollUnit: (attachmentId, registration, signal) => deps[unitTransportServiceKey].poll(attachmentId, registration, signal),
    replyUnit: (attachmentId, replies) => deps[unitTransportServiceKey].reply(attachmentId, replies),
    listLocalComputerAttachments: () => deps[localComputerWorkerControlServiceKey].listAttachments(),
    attachLocalComputer: input => deps[localComputerWorkerControlServiceKey].consumeAttachCode(input),
    revokeLocalComputerAttachment: id => deps[localComputerWorkerControlServiceKey].revokeAttachment(id),
    getAgentTools: agentId => deps[sessionServiceKey].getAgentTools(agentId),
    setAgentTools: (agentId, input) => deps[sessionServiceKey].setAgentTools(agentId, input),
    directoryPickerSupported: () => deps[projectServiceKey].localDirectorySelectionSupported && (deps[directoryPickerServiceKey]?.supported ?? false),
    directoryBrowsingSupported: () => deps[projectServiceKey].directoryBrowsingSupported,
    directoryCreationSupported: () => deps[projectServiceKey].directoryCreationSupported,
    localDirectorySelectionSupported: () => deps[projectServiceKey].localDirectorySelectionSupported,
    openDirectoryBrowse: (...args) => deps[projectServiceKey].openDirectoryBrowse(...args),
    readDirectoryPage: (...args) => deps[projectServiceKey].readDirectoryPage(...args),
    createDirectory: (...args) => deps[projectServiceKey].createDirectory(...args),
    closeDirectoryBrowse: (...args) => deps[projectServiceKey].closeDirectoryBrowse(...args),
    onDirectoryBrowseRetired: listener => deps[projectServiceKey].onDirectoryBrowseRetired(listener),
    async pickProject(signal) {
      if (!deps[projectServiceKey].localDirectorySelectionSupported) throw failure(503, 'picker-unsupported')
      const picker = deps[directoryPickerServiceKey]
      if (!picker) throw failure(503, 'picker-unavailable')
      const path = await picker.pick(signal)
      if (!path || signal.aborted) return null
      return deps[projectServiceKey].openProject(path)
    },
    listProjectWorkspaces: id => deps[projectServiceKey].listProjectWorkspaces(id),
    addProjectWorkspace: (id, input) => deps[projectServiceKey].addProjectWorkspace(id, input),
    renameProjectWorkspace: (id, member, input) => deps[projectServiceKey].renameProjectWorkspace(id, member, input),
    removeProjectWorkspace: (id, member, input) => deps[projectServiceKey].removeProjectWorkspace(id, member, input),
    openProject: (path, options) => deps[projectServiceKey].openProject(path, options),
    listProjects: () => deps[projectServiceKey].listProjects(),
    createSession(projectId, agentId, modelId, workspaces) {
      if (modelId !== undefined && !deps[modelsServiceKey].get(modelId)) throw modelsError('not-found')
      return deps[sessionServiceKey].createSession(projectId, agentId, modelId, workspaces)
    },
    getSessionDefaults: agentId => deps[sessionServiceKey].getSessionDefaults(agentId),
    setSessionDefaults(agentId, modelId, expectedRevision) {
      if (modelId !== null) {
        const model = deps[modelsServiceKey].get(modelId)
        if (!model) throw modelsError('not-found')
        if (!model.available) throw failure(409, 'model-unavailable')
      }
      return deps[sessionServiceKey].setSessionDefaults(agentId, modelId, expectedRevision)
    },
    selectSessionModel(sessionId, modelId) {
      const model = deps[modelsServiceKey].get(modelId)
      if (!model) throw modelsError('not-found')
      return deps[sessionServiceKey].selectSessionModel(sessionId, modelId)
    },
    getSession: id => deps[sessionServiceKey].getSession(id),
    archiveSession: id => deps[sessionServiceKey].archiveSession(id),
    restoreSession: id => deps[sessionServiceKey].restoreSession(id),
    listArchivedSessions: () => deps[sessionServiceKey].listArchivedSessions(),
    listSessions: id => deps[sessionServiceKey].listSessions(id),
    getNode: (sessionId, id) => deps[sessionServiceKey].getNode(sessionId, id),
    getNodePath: (sessionId, id) => deps[sessionServiceKey].getNodePath(sessionId, id),
    listNodes: (sessionId, parentId, query) => deps[sessionServiceKey].listNodes(sessionId, parentId, query),
    getRunByKey: (id, key) => deps[sessionServiceKey].getRunByKey(id, key),
    waitRun: (id, signal) => deps[runServiceKey].waitRun(id, signal),
    startRun: input => deps[runServiceKey].startRun(input),
    openProjectFileTree: (...args) => deps[sessionServiceKey].openProjectFileTree(...args),
    readProjectFileTreePage: (...args) => deps[sessionServiceKey].readProjectFileTreePage(...args),
    closeProjectFileTree: (...args) => deps[sessionServiceKey].closeProjectFileTree(...args),
    onProjectFileTreeRetired: listener => deps[sessionServiceKey].onProjectFileTreeRetired(listener),
    searchProjectFiles: (...args) => deps[sessionServiceKey].searchProjectFiles(...args),
    previewProjectFile: (...args) => deps[sessionServiceKey].previewProjectFile(...args),
    prepareProjectFiles: (...args) => deps[sessionServiceKey].prepareProjectFiles(...args),
    getFileSnapshot: (...args) => deps[sessionServiceKey].getFileSnapshot(...args),
    renewProjectFiles: (...args) => deps[sessionServiceKey].renewProjectFiles(...args),
    importImage: (sessionId, bytes, signal) => deps[sessionServiceKey].importImage(sessionId, bytes, signal),
    getImage: (sessionId, assetId, signal) => deps[sessionServiceKey].getImage(sessionId, assetId, signal),
    renewImages: (sessionId, assetIds) => deps[sessionServiceKey].renewImages(sessionId, assetIds),
    getRun: id => deps[sessionServiceKey].getRun(id),
    async getRunView(id) {
      const run = await deps[sessionServiceKey].getRun(id)
      if (!run?.protocolBinding) return undefined
      const active = run.status === 'running' || run.status === 'cancelling'
      const live = active ? decodeProtocolView(deps[runServiceKey].getView(id)) : undefined
      if (live && live.sessionId === run.sessionId && live.runId === id && live.protocolId === run.protocolBinding.protocolId) return live
      const records = await deps[sessionServiceKey].getRunRecords(id)
      return {
        envelopeVersion: 1, protocolId: run.protocolBinding.protocolId, viewSchemaVersion: 2,
        sessionId: run.sessionId, runId: id, viewRevision: active ? 0 : run.revision,
        status: active ? 'provisional' : 'committed',
        exchanges: projectProtocolRecords(run.protocolBinding.protocolId, records, run.promptSnapshots),
      }
    },
    listRuns: (id, query) => deps[sessionServiceKey].listRuns(id, query),
    getRunEnvironmentAccess: id => deps[sessionServiceKey].getRunEnvironmentAccess(id),
    getRunEvents: (id, afterSeq) => deps[sessionServiceKey].getRunEvents(id, afterSeq),
    cancelRun: id => deps[runServiceKey].cancelRun(id),
    answerQuestion: (runId, requestId, answer) => deps[runServiceKey].answerQuestion(runId, requestId, answer),
    startContextCompaction: (sessionId, nodeId) => deps[contextCompactionServiceKey].start(sessionId, nodeId),
    getContextCompactionStatus: (sessionId, nodeId) => deps[contextCompactionServiceKey].status(sessionId, nodeId),
    cancelContextCompaction: (sessionId, nodeId) => deps[contextCompactionServiceKey].cancel(sessionId, nodeId),
    getContextCompaction: (sessionId, id) => deps[sessionServiceKey].getContextCompaction(sessionId, id),
    get modelsSettings() { return deps[modelsSettingsServiceKey] },
    get modelsCatalog() { return deps[modelsCatalogServiceKey] },
    listModels: () => deps[modelsServiceKey].list(),
    modelTemplates: () => harnessServerProviderTemplates,
    listPrompts: () => deps[promptServiceKey].listPrompts(localActorId),
    getPrompt: id => deps[promptServiceKey].getPrompt(localActorId, id),
    createPrompt: input => deps[promptServiceKey].createPrompt(localActorId, input),
    editPrompt: (id, revision, patch) => deps[promptServiceKey].editPrompt(localActorId, id, revision, patch),
    publishPrompt(id, revision) {
      const document = deps[promptServiceKey].getPrompt(localActorId, id)
      if (!document) throw new Error(`unknown prompt ${id}`)
      if (document.draft.revision !== revision) throw new Error('prompt draft revision conflict')
      return deps[promptServiceKey].publishPrompt(localActorId, id)
    },
    getPromptVersions: id => deps[promptServiceKey].getPromptVersions(localActorId, id),
    getAgentPrompts: id => deps[agentPromptServiceKey].getAgentPrompts(localActorId, id),
    bindPrompt: (id, versionId) => deps[agentPromptServiceKey].bindPrompt(localActorId, id, versionId),
  }
}

export interface HarnessServerHttpIntegration {
  readonly activity?: ProductActivityPort
  /** null explicitly disables an unavailable optional capability; undefined preserves standalone lookup. */
  readonly directoryPicker?: DirectoryPickerPort | null
  readonly instanceId?: () => string | null
  readonly onRevoked?: (listener: (id: string) => void | Promise<void>) => (() => void)
}

export interface HarnessServerHttpIntegrationSource {
  readonly inject: readonly string[]
  resolve(deps: Readonly<Record<string, unknown>>): HarnessServerHttpIntegration
}

/** Owns application HTTP operations and subscriptions, with optional embedding hooks. */
export function createHarnessServerHttpComponent(root: Context, agents: readonly Readonly<{ id: string }>[],
  integration: HarnessServerHttpIntegrationSource | (() => HarnessServerHttpIntegration) | { authenticated?: boolean } = () => ({})): Component.Object<void, Record<string, unknown>> {
  if (root.root !== root) throw new TypeError('application root Context required')
  const agentIds = Object.freeze(agents.map(agent => Object.freeze({ id: agent.id })))
  const currentCommands = (hooks: HarnessServerHttpIntegration, serviceName: (name: string) => string): HarnessServerApiCommands => {
    const snapshots = new Map<string, unknown>()
    const services = {} as CommandDependencies
    for (const key of [environmentManagerKey, mcpEnvironmentServiceKey, sessionServiceKey, runServiceKey, contextCompactionServiceKey, modelsServiceKey, modelsSettingsServiceKey, modelsCatalogServiceKey,
      projectServiceKey, directoryPickerServiceKey, promptServiceKey, skillsServiceKey, agentPromptServiceKey, unitAttachmentsServiceKey, unitTransportServiceKey, localComputerWorkerControlServiceKey, localComputerWorkerServiceKey] as const) {
      snapshots.set(key, key === directoryPickerServiceKey && hooks.directoryPicker !== undefined ? hooks.directoryPicker : root.get(serviceName(key)))
      Object.defineProperty(services, key, { get() {
        const service = snapshots.get(key)
        if (!service && key !== directoryPickerServiceKey && key !== localComputerWorkerServiceKey && key !== mcpEnvironmentServiceKey && key !== skillsServiceKey) throw failure(503, 'service-unavailable')
        return service
      } })
    }
    const commands = createCommands(agentIds, services, () => hooks.instanceId?.() ?? null)
    commands.directoryBrowsingSupported = () => (snapshots.get(projectServiceKey) as ProjectPort | undefined)?.directoryBrowsingSupported ?? false
    commands.directoryCreationSupported = () => (snapshots.get(projectServiceKey) as ProjectPort | undefined)?.directoryCreationSupported ?? false
    commands.localDirectorySelectionSupported = () => (snapshots.get(projectServiceKey) as ProjectPort | undefined)?.localDirectorySelectionSupported ?? false
    commands.directoryPickerSupported = () => commands.localDirectorySelectionSupported?.() === true && ((snapshots.get(directoryPickerServiceKey) as DirectoryPickerPort | undefined)?.supported ?? false)
    return commands
  }
  return {
    name: 'harness-http',
    inject: typeof integration !== 'function' && 'resolve' in integration ? [...integration.inject] : [],
    async apply(ctx, _config, deps) {
      const hooks = typeof integration === 'function' ? integration() : 'resolve' in integration ? integration.resolve(deps) : {}
      const commands = () => currentCommands(hooks, key => ctx.resolveServiceName(key))
      let server: HarnessServerHttpHandler | undefined
      ctx.effect(() => async () => { await server?.close() }, 'stop and join application HTTP requests')
      server = createHarnessServerHttpHandler(commands(), { currentCommands: commands, ...hooks })
      ctx.on(runChangedEvent, change => server?.notifyRunChange(change))
      ctx.on(compactionChangedEvent, change => server?.notifyCompactionChange(change))
      ctx.on(runViewEvent, progress => {
        const snapshot = decodeProtocolView(progress.frame.payload)
        if (snapshot && snapshot.sessionId === progress.sessionId && snapshot.runId === progress.runId) {
          server?.notifyProtocolView({ sessionId: snapshot.sessionId, runId: snapshot.runId, snapshot })
        }
      })
      ctx.provide(harnessServerHttpServiceKey, server)
    },
  }
}
