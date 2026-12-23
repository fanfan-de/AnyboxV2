import { createExecutionEnvironmentComponent } from '@anybox/execution-environments'
import { createToolRegistry } from '@anybox/execution-environments/catalog'
import type { ToolRegistrar } from '@anybox/execution-environments/catalog'
import { createMcpEnvironmentComponent, createMcpToolRegistration } from '@anybox/mcp-environment'
import { mcpEnvironmentServiceKey } from './tool-environments/mcp.js'
import type { ToolEnvironmentAssembly } from './tool-environments/port.js'
import { environmentManagerKey } from './tool-environments/access.js'
import { createProjectFilesComponent } from './project-files/component.js'
import { createSkillsComponent } from './skill/component.js'
import { createScriptsComponent } from './script/component.js'
import type { ScriptsOptions } from './script/component.js'
import { skillsServiceKey, type SkillsPort } from './skill/port.js'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { Context, FiberState } from '@nya/core'
import type { Component, Fiber } from '@nya/core'
import { modelsServiceKey, modelsSettingsServiceKey, modelsError } from '@anybox/models'
import type { ModelsService, ModelsSettingsService } from '@anybox/models'
import type { RuntimeInputs } from './contracts.js'
import { localStorageError, localStorageServiceKey, type LocalStoragePort } from '@anybox/storage-sqlite/port'
import { validateAgents } from './agent/domain.js'
import type { AgentDefinition } from './agent/domain.js'
import { agentPromptServiceKey, createAgentPromptComponent } from './agent/prompt-binding-component.js'
import type { AgentPromptPort } from './agent/prompt-binding-component.js'
import { createRunComponent, runServiceKey } from './run/component.js'
import type { RunPort } from './run/component.js'
import { createRunRuntimeComponent } from './run/runtime-component.js'
import { protocolAgentServiceKey } from './run/program.js'
import { createProtocolAgentsComponent, createProtocolAgentBindingComponent, supportedProtocolIds } from './protocol-agents/registry.js'
import { createSessionComponent } from './session/component.js'
import { createContextCompactionComponent } from './compaction/component.js'
import { contextCompactionServiceKey } from './compaction/port.js'
import type { ContextCompactionPort } from './compaction/port.js'
import { sessionServiceKey } from './session/port.js'
import type { SessionPort } from './session/port.js'
import { createPromptComponent, promptServiceKey } from './prompt/component.js'
import type { PromptPort } from './prompt/component.js'
import { createProjectComponent, projectServiceKey } from './project/component.js'
import type { ProjectPort } from './project/component.js'
import { createLocalComputerWorkerComponent } from './computer/worker-client.js'
import { createWorkerRouterComponent } from './computer/worker-router.js'
import { computerWorkerServiceKey, localComputerWorkerServiceKey } from './computer/worker-port.js'
import type { ComputerWorkerPort, ComputerWorkerOptions } from './computer/worker-port.js'
import { projectUnavailableError } from './project/component.js'
import { createComputersComponent } from './computer/component.js'
import { createWorkspacesComponent } from './workspace/component.js'
import { createComputerOperationsComponent } from './computer/operations-component.js'
import { listTools } from './tool/catalog.js'
import { createUnitAttachmentsComponent } from './unit/component.js'
import { projectComputerEnvironments } from './computer/environments.js'
import type { ComputerEnvironments } from './computer/environments.js'
import { unitTransportServiceKey } from './unit/transport-component.js'
import type { UnitTransportPort } from './unit/transport-component.js'
import { createUnitTransportComponent } from './unit/transport-component.js'
import { unitAttachmentsServiceKey } from './unit/port.js'
import type { AttachCodeInput, UnitAttachment, UnitAttachmentsPort } from './unit/port.js'
import { localComputerUnitId, localModelsUnitId } from './unit/domain.js'
import type { ToolEnvironment } from '@anybox/tool-api'
import { computerInventoryTargets, computerRunTargets, computerToolRegistration } from './tool-environments/computer.js'

/** Reject the removed selector for JavaScript consumers before any component or storage is installed. */
export function validateComputerEnvironmentOptions(options: object): void {
  if ('computerUnit' in options && options.computerUnit !== undefined) {
    throw new TypeError("computerUnit is no longer supported; remove it and select the Computer environment per project. The default is this harness server's local environment.")
  }
}

/** The root must provide Models, local storage and image assets before the harness server core starts. */
export interface HarnessServerCoreOptions extends Partial<RuntimeInputs> {
  /** Explicit bindings for a trusted same-root role composition. */
  readonly serviceBindings?: Readonly<Record<string, string>>
  readonly agents: readonly AgentDefinition[]
  /** Register trusted providers when the application assembles its Tool Registry. */
  readonly registerTools?: (tools: ToolRegistrar) => void
  /** Existing standalone providers, registered into the same Tool Registry. */
  readonly toolEnvironments?: readonly ToolEnvironment[]
  /** Stable private directory shared with the independent worker, never a Session path. */
  readonly localWorkerDirectory?: string
  /** Private to the owner of this Harness database, shared across projects and Agents. */
  readonly skillsDirectory?: string
  /** The independent Node.js that runs tool scripts. Omitted, it is the one the local Computer worker starts on. */
  readonly scriptRuntime?: ScriptsOptions['runtime']
  /** Optional package role adapter; standalone assembly retains its direct worker entry. */
  readonly localWorkerLaunch?: ComputerWorkerOptions['launch']
  /** Request windows for attached Computer environments; the local environment always remains available by default. */
  readonly computerTransport?: { readonly claimTimeoutMs?: number; readonly replyTimeoutMs?: number }
  /** Host-supplied default for its directory picker; omission disables browsing for embedded callers. */
  readonly projectDirectoryHome?: string
  readonly initialProjects?: readonly string[]
  /** Optional one-time import of the previous Prompt JSON store. The source is left untouched. */
  readonly legacyPromptStorePath?: string
  /** Host-provided authorization for changing an Agent's prompt bindings. */
  readonly canManageAgent?: (actorId: string, agentId: string) => boolean
}

export interface HarnessServerApi extends RunPort, Omit<SessionPort, 'targetedTools'>, Omit<ProjectPort, 'requireAvailable' | 'getIn' | 'workspacesIn' | 'selectWorkspacesIn' | 'resolveWorkspacesIn' | 'resolveWorkspaces' | 'requireWorkspaceAvailable' | 'retainWorkspacesIn' | 'releaseWorkspacesIn'>,
  Omit<PromptPort, 'getPublishedVersion'>,
  Omit<AgentPromptPort, 'resolveRunPrompts' | 'resolveInitialPrompts' | 'resolveTaskTemplate'> {
  listAgents(): readonly Readonly<{ id: string }>[]
  listSkills: SkillsPort['list']
  getSkill: SkillsPort['get']
  installSkill: SkillsPort['install']
  setSkillEnabled: SkillsPort['setEnabled']
  removeSkill: SkillsPort['remove']
  listTools(): ReturnType<typeof listTools>
  /** Manual compaction of one successful node; automatic compaction belongs to Run admission. */
  startContextCompaction: ContextCompactionPort['start']
  getContextCompactionStatus: ContextCompactionPort['status']
  cancelContextCompaction: ContextCompactionPort['cancel']
  listComputerEnvironments(): Promise<ComputerEnvironments>
  listUnitAttachments(): Promise<readonly UnitAttachment[]>
  createUnitAttachCode(input: AttachCodeInput): Promise<{ readonly attachment: UnitAttachment; readonly code: string }>
  revokeUnitAttachment(attachmentId: string): Promise<UnitAttachment>
}

function requireActive(fiber: Fiber): void {
  if (fiber.state === FiberState.ACTIVE) return
  if (fiber.state === FiberState.FAILED) throw fiber.error
  const missing = fiber.inspect().dependencies.filter(item => item.status === 'blocked').map(item => item.serviceName)
  throw new Error(missing.length
    ? `component ${fiber.name} is waiting for ${missing.join(', ')}`
    : `component ${fiber.name} is ${fiber.state}`)
}

export interface HarnessServerLifetime {
  isClosing(): boolean
  readonly signal?: AbortSignal
}

const harnessWriter = { layout: 3, applicationId: 'agent' } as const
export async function requireHarnessStorage(root: Context, bindings?: Readonly<Record<string, string>>) {
  const storageKey = bindings?.[localStorageServiceKey] ?? localStorageServiceKey
  const storage = root.get<LocalStoragePort>(storageKey)
  if (!storage) throw new Error(`waiting for ${storageKey}`)
  if (!storage.requireLayout) throw localStorageError('schema-version', 'Harness requires database layout 3')
  await storage.requireLayout(harnessWriter.layout, harnessWriter.applicationId)
}

function runtimeInputs(options: HarnessServerCoreOptions): RuntimeInputs {
  return { now: options.now ?? (() => new Date().toISOString()), newId: options.newId ?? randomUUID }
}

/** Prompt capabilities do not require Models, Session or execution resources. */
export function createHarnessServerPromptComponents(options: HarnessServerCoreOptions): readonly Component<any, any>[] {
  const agents = validateAgents(options.agents), inputs = runtimeInputs(options)
  return [createPromptComponent(inputs, options.legacyPromptStorePath),
    createAgentPromptComponent(inputs, agents, options.canManageAgent ?? (() => true), options.legacyPromptStorePath)]
}

/** Describes the Agent component closure; callers keep every installation on their root. */
export function createHarnessServerAgentComponents(context: Context, options: HarnessServerCoreOptions, lifetime: HarnessServerLifetime): readonly Component<any, any>[] {
  validateComputerEnvironmentOptions(options)
  const lookup = <T>(name: string) => context.get<T>(options.serviceBindings?.[name] ?? name)
  const agents = validateAgents(options.agents), inputs = runtimeInputs(options)
  const tools = createToolRegistry(randomUUID(), registry => {
    registry.register(computerToolRegistration)
    for (const provider of options.toolEnvironments ?? []) registry.register(provider)
    registry.register(createMcpToolRegistration(mcpEnvironmentServiceKey))
    return options.registerTools?.(registry)
  })
  const toolEnvironments: ToolEnvironmentAssembly = {
    inject: tools.inject,
    trustedConfigurationEnvironmentIds: tools.trustedConfigurationEnvironmentIds,
    describe: tools.describe,
    runTargets: computerRunTargets,
    inventoryTargets: computerInventoryTargets,
  }
  const configuredProtocols = lookup<ModelsSettingsService>(modelsSettingsServiceKey)?.protocols().map(value => value.id) ?? []
  const protocolComponents = lookup(protocolAgentServiceKey) ? [] : [createProtocolAgentsComponent(),
    ...supportedProtocolIds.filter(id => configuredProtocols.includes(id)).map(createProtocolAgentBindingComponent)]
  const localWorkerComponents = !lookup(localComputerWorkerServiceKey)
    ? [createLocalComputerWorkerComponent({ directory: options.localWorkerDirectory ?? resolve('data/computer-worker'), ...(options.localWorkerLaunch ? { launch: options.localWorkerLaunch } : {}) })] : []
  const workerComponents = [...localWorkerComponents, createWorkerRouterComponent(options.computerTransport)]
  // The server's local environment always coexists with every attached remote Computer.
  const attachmentComponents = [createUnitAttachmentsComponent(inputs, { localUnits: [
    { unitKind: 'models', unitId: localModelsUnitId }, { unitKind: 'computer', unitId: localComputerUnitId },
  ] }), createUnitTransportComponent(inputs)]
  // Remote-bound projects are checked through the current Computer contract; Projects stays a dependency of worker-root tools, so it resolves it per call.
  const computerQuery = (attachmentId: string, query: Parameters<ComputerWorkerPort['query']>[0]['query']) => {
    const worker = lookup<ComputerWorkerPort>(computerWorkerServiceKey)
    if (!worker) return Promise.reject(projectUnavailableError())
    return worker.query({ attachmentId, query })
  }
  return [createExecutionEnvironmentComponent({ serviceKey: environmentManagerKey, storage: harnessWriter }), createMcpEnvironmentComponent({ serviceKey: mcpEnvironmentServiceKey }), ...protocolComponents, ...attachmentComponents, ...workerComponents,
    createProjectComponent(inputs, { directoryHome: options.projectDirectoryHome, initialProjects: options.initialProjects, computerQuery, enableWorkspaceAttachments: true }),
    createProjectFilesComponent(inputs),
    createSkillsComponent({ directory: options.skillsDirectory }),
    createScriptsComponent(options.scriptRuntime ? { runtime: options.scriptRuntime } : {}),
    createComputersComponent(inputs), createWorkspacesComponent(inputs), createComputerOperationsComponent(inputs),
    createSessionComponent(inputs, agents, toolEnvironments,
      () => lookup<ModelsSettingsService>(modelsSettingsServiceKey)?.configuredProviders?.() ?? []),
    createContextCompactionComponent(inputs, agents),
    createRunRuntimeComponent(inputs, tools.runtime, deps => tools.describe(deps).bindings, toolEnvironments.runTargets),
    createRunComponent(inputs, agents, lifetime.isClosing, lifetime.signal, toolEnvironments)]
}

/** The facade resolves the current services and never owns the application root. */
export function createHarnessServerApi(context: Context, options: HarnessServerCoreOptions, lifetime: HarnessServerLifetime): HarnessServerApi {
  if (!Context.is(context) || context.root !== context) throw new TypeError('application root Context required')
  const lookup = <T>(name: string) => context.get<T>(options.serviceBindings?.[name] ?? name)
  const agents = validateAgents(options.agents)
  const validateSelectedModel = (modelId: string, requireAvailable = false): void => {
    if (lifetime.isClosing()) throw new Error('harness server is closing')
    const models = lookup<ModelsService>(modelsServiceKey)
    if (!models) throw modelsError('unavailable')
    const model = models.get(modelId)
    if (!model) throw modelsError('not-found')
    if (requireAvailable && !model.available) throw modelsError('unavailable')
  }
  const current = (): RunPort => {
    if (lifetime.isClosing()) throw new Error('harness server is closing')
    const service = lookup<RunPort>(runServiceKey)
    if (!service) throw new Error('run service is unavailable')
    return service
  }
  const currentSessions = (): SessionPort => {
    if (lifetime.isClosing()) throw new Error('harness server is closing')
    const service = lookup<SessionPort>(sessionServiceKey)
    if (!service) throw new Error('session service is unavailable')
    return service
  }
  const currentProjects = (): ProjectPort => {
    if (lifetime.isClosing()) throw new Error('harness server is closing')
    const service = lookup<ProjectPort>(projectServiceKey)
    if (!service) throw new Error('project service is unavailable')
    return service
  }
  const currentSkills = (): SkillsPort => {
    if (lifetime.isClosing()) throw new Error('harness server is closing')
    const service = lookup<SkillsPort>(skillsServiceKey)
    if (!service) throw new Error('skill service is unavailable')
    return service
  }
  const currentPrompts = (): PromptPort => {
    if (lifetime.isClosing()) throw new Error('harness server is closing')
    const service = lookup<PromptPort>(promptServiceKey)
    if (!service) throw new Error('prompt service is unavailable')
    return service
  }
  const currentAgentPrompts = (): AgentPromptPort => {
    if (lifetime.isClosing()) throw new Error('harness server is closing')
    const service = lookup<AgentPromptPort>(agentPromptServiceKey)
    if (!service) throw new Error('agent prompt service is unavailable')
    return service
  }
  const currentCompactions = (): ContextCompactionPort => {
    if (lifetime.isClosing()) throw new Error('harness server is closing')
    const service = lookup<ContextCompactionPort>(contextCompactionServiceKey)
    if (!service) throw new Error('context compaction service is unavailable')
    return service
  }
  const currentUnits = (): UnitAttachmentsPort => {
    if (lifetime.isClosing()) throw new Error('harness server is closing')
    const service = lookup<UnitAttachmentsPort>(unitAttachmentsServiceKey)
    if (!service) throw new Error('unit attachment service is unavailable')
    return service
  }
  return {
    listSkills: (...args) => currentSkills().list(...args),
    getSkill: (...args) => currentSkills().get(...args),
    installSkill: (...args) => currentSkills().install(...args),
    setSkillEnabled: (...args) => currentSkills().setEnabled(...args),
    removeSkill: (...args) => currentSkills().remove(...args),
    listAgents: () => {
      if (lifetime.isClosing()) throw new Error('harness server is closing')
      return Object.freeze(agents.map(agent => Object.freeze({ id: agent.id })))
    },
    listTools: () => {
      if (lifetime.isClosing()) throw new Error('harness server is closing')
      return listTools()
    },
    listComputerEnvironments: async () => {
      const units = currentUnits(), transport = lookup<UnitTransportPort>(unitTransportServiceKey)
      if (!transport) throw new Error('unit transport service is unavailable')
      const attachments = await units.list()
      return projectComputerEnvironments(attachments, { platform: process.platform, architecture: process.arch },
        new Map(attachments.map(attachment => [attachment.attachmentId, transport.connection(attachment.attachmentId) ?? false])),
        lookup<ComputerWorkerPort>(localComputerWorkerServiceKey)?.observedInfo?.())
    },
    listUnitAttachments: () => currentUnits().list(),
    createUnitAttachCode: input => currentUnits().createAttachCode(input),
    revokeUnitAttachment: attachmentId => currentUnits().revoke(attachmentId),
    getRunEnvironmentAccess: id => currentSessions().getRunEnvironmentAccess(id),
    environmentTools: (...args) => currentSessions().environmentTools(...args),
    getAgentEnvironmentSelection: (...args) => currentSessions().getAgentEnvironmentSelection(...args),
    setAgentEnvironmentSelection: (...args) => currentSessions().setAgentEnvironmentSelection(...args),
    getAgentTools: agentId => currentSessions().getAgentTools(agentId),
    setAgentTools: (agentId, input) => currentSessions().setAgentTools(agentId, input),
    openProject: (path, openOptions) => currentProjects().openProject(path, openOptions),
    get localDirectorySelectionSupported() { return currentProjects().localDirectorySelectionSupported },
    get directoryBrowsingSupported() { return currentProjects().directoryBrowsingSupported },
    get directoryCreationSupported() { return currentProjects().directoryCreationSupported },
    openDirectoryBrowse: (...args) => currentProjects().openDirectoryBrowse(...args),
    readDirectoryPage: (...args) => currentProjects().readDirectoryPage(...args),
    createDirectory: (...args) => currentProjects().createDirectory(...args),
    closeDirectoryBrowse: (...args) => currentProjects().closeDirectoryBrowse(...args),
    onDirectoryBrowseRetired: listener => currentProjects().onDirectoryBrowseRetired(listener),
    listProjects: () => currentProjects().listProjects(),
    listProjectWorkspaces: id => currentProjects().listProjectWorkspaces(id),
    addProjectWorkspace: (id, input) => currentProjects().addProjectWorkspace(id, input),
    renameProjectWorkspace: (id, workspace, input) => currentProjects().renameProjectWorkspace(id, workspace, input),
    removeProjectWorkspace: (id, workspace, input) => currentProjects().removeProjectWorkspace(id, workspace, input),
    getProject: id => currentProjects().getProject(id),
    getSessionDefaults: agentId => currentSessions().getSessionDefaults(agentId),
    setSessionDefaults: (agentId, modelId, expectedRevision) => {
      if (modelId !== null) validateSelectedModel(modelId, true)
      return currentSessions().setSessionDefaults(agentId, modelId, expectedRevision)
    },
    createSession: (projectId, agentId, modelId, workspaces) => {
      if (modelId !== undefined) validateSelectedModel(modelId)
      return currentSessions().createSession(projectId, agentId, modelId, workspaces)
    },
    selectSessionModel: (sessionId, modelId) => {
      validateSelectedModel(modelId)
      return currentSessions().selectSessionModel(sessionId, modelId)
    },
    getSession: id => currentSessions().getSession(id),
    openProjectFileTree: (...args) => currentSessions().openProjectFileTree(...args),
    readProjectFileTreePage: (...args) => currentSessions().readProjectFileTreePage(...args),
    closeProjectFileTree: (...args) => currentSessions().closeProjectFileTree(...args),
    onProjectFileTreeRetired: listener => currentSessions().onProjectFileTreeRetired(listener),
    searchProjectFiles: (...args) => currentSessions().searchProjectFiles(...args),
    previewProjectFile: (...args) => currentSessions().previewProjectFile(...args),
    prepareProjectFiles: (...args) => currentSessions().prepareProjectFiles(...args),
    getFileSnapshot: (...args) => currentSessions().getFileSnapshot(...args),
    renewProjectFiles: (...args) => currentSessions().renewProjectFiles(...args),
    importImage: (sessionId, bytes, signal) => currentSessions().importImage(sessionId, bytes, signal),
    getImage: (sessionId, assetId, signal) => currentSessions().getImage(sessionId, assetId, signal),
    renewImages: (sessionId, assetIds) => currentSessions().renewImages(sessionId, assetIds),
    getNode: (sessionId, id) => currentSessions().getNode(sessionId, id),
    getNodePath: (sessionId, id) => currentSessions().getNodePath(sessionId, id),
    listNodes: (sessionId, parentId, query) => currentSessions().listNodes(sessionId, parentId, query),
    archiveSession: id => currentSessions().archiveSession(id),
    restoreSession: id => currentSessions().restoreSession(id),
    listArchivedSessions: () => currentSessions().listArchivedSessions(),
    listSessions: id => currentSessions().listSessions(id),
    startRun: input => current().startRun(input),
    getRun: id => currentSessions().getRun(id),
    getRunByKey: (id, key) => currentSessions().getRunByKey(id, key),
    listRuns: (id, query) => currentSessions().listRuns(id, query),
    getRunEvents: (id, afterSeq) => currentSessions().getRunEvents(id, afterSeq),
    getRunRecords: id => currentSessions().getRunRecords(id),
    findContextCompaction: (sessionId, nodeId) => currentSessions().findContextCompaction(sessionId, nodeId),
    getContextCompaction: (sessionId, id) => currentSessions().getContextCompaction(sessionId, id),
    startContextCompaction: async (sessionId, nodeId, request) => currentCompactions().start(sessionId, nodeId, request),
    getContextCompactionStatus: async (sessionId, nodeId) => currentCompactions().status(sessionId, nodeId),
    cancelContextCompaction: async (sessionId, nodeId) => currentCompactions().cancel(sessionId, nodeId),
    getView: id => current().getView(id),
    cancelRun: id => current().cancelRun(id),
    answerQuestion: (runId, requestId, answer) => current().answerQuestion(runId, requestId, answer),
    waitRun: (id, signal) => current().waitRun(id, signal),
    createPrompt: (actorId, input) => currentPrompts().createPrompt(actorId, input),
    editPrompt: (actorId, id, revision, patch) => currentPrompts().editPrompt(actorId, id, revision, patch),
    publishPrompt: (actorId, id) => currentPrompts().publishPrompt(actorId, id),
    getPrompt: (actorId, id) => currentPrompts().getPrompt(actorId, id),
    listPrompts: actorId => currentPrompts().listPrompts(actorId),
    getPromptVersions: (actorId, id) => currentPrompts().getPromptVersions(actorId, id),
    bindPrompt: (actorId, agentId, versionId) => currentAgentPrompts().bindPrompt(actorId, agentId, versionId),
    getAgentPrompts: (actorId, agentId) => currentAgentPrompts().getAgentPrompts(actorId, agentId),
  }
}

export interface HarnessServerCoreInstallation {
  readonly api: HarnessServerApi
  /** Removes this installation only; application shutdown belongs to the host. */
  close(): Promise<void>
}

/** Installs only harness server core components. Closing this handle leaves host-owned dependencies running. */
export async function installHarnessServerCore(context: Context, options: HarnessServerCoreOptions): Promise<HarnessServerCoreInstallation> {
  validateComputerEnvironmentOptions(options)
  if (!Context.is(context) || context.root !== context) throw new TypeError('application root Context required')
  const fibers: Fiber[] = [], abort = new AbortController()
  let closing = false, shutdown: Promise<void> | undefined
  const close = () => {
    if (shutdown) return shutdown
    closing = true; abort.abort()
    shutdown = Promise.allSettled([...fibers].reverse().map(fiber => fiber.dispose())).then(results => {
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
      if (errors.length) throw new AggregateError(errors, 'harness server core cleanup failed')
    })
    return shutdown
  }
  const lifetime: HarnessServerLifetime = { isClosing: () => closing, signal: abort.signal }
  try {
    await requireHarnessStorage(context, options.serviceBindings)
    // Prompt providers are available before their Agent consumers start.
    for (const component of [...createHarnessServerPromptComponents(options), ...createHarnessServerAgentComponents(context, options, lifetime)]) {
      const fiber = context.installComponent(component, undefined, { bindings: options.serviceBindings })
      fibers.push(fiber)
      await fiber
      requireActive(fiber)
    }
    return { api: createHarnessServerApi(context, options, lifetime), close }
  } catch (error) {
    try { await close() } catch (cleanup) { throw new AggregateError([error, cleanup], 'harness server core startup and cleanup failed') }
    throw error
  }
}
