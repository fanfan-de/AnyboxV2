import { bundledHistoricalTools } from '@anybox/computer-runtime'
import { historicalComputerTools, computerGrantDescriptor } from '@anybox/computer-tools/contracts'
import { createHash } from 'node:crypto'
import { currentComputerManifest } from '../computer/environments.js'
import { defaultComputerToolManifest } from '../computer/tool-support.js'
import type { ComputerToolManifest } from '../computer/tool-support.js'
import { localComputerWorkerServiceKey, type ComputerWorkerPort } from '../computer/worker-port.js'
import { unitTransportServiceKey, type UnitTransportPort } from '../unit/transport-component.js'
import { unitAttachmentsServiceKey, type UnitAttachmentsPort } from '../unit/port.js'
import { functionVersion } from '@anybox/execution-environments/bindings'
import type { EnvironmentTool } from '@anybox/execution-environments/contracts'
import type { TargetedToolEnvironmentTarget } from '@anybox/execution-environments/catalog'
import type { ToolDescriptor } from '@anybox/tool-api'
import type { ContextualToolEnvironment, ToolEnvironmentSnapshot, ToolEnvironmentSnapshotTool } from '@anybox/execution-environments/catalog'
import { parseToolEnvironmentSnapshot, originalToolDescriptor } from '@anybox/execution-environments/catalog'
import { targetKey, environmentError } from '@anybox/execution-environments/contracts'
import type { ProjectWorkspace } from '../project/component.js'
import type { NativeInitialization } from '../run/program.js'
import { getToolById, legacyToolSelection } from '../tool/catalog.js'
import { computerToolEnvironmentCatalogEntry, computerToolEnvironmentDescriptor } from '@anybox/computer-tools/environment'
import { bindComputerOperations, computerToolEnvironmentId, computerToolTarget } from '@anybox/computer-protocol'
import type { FunctionBindingTarget } from '@anybox/execution-environments/bindings'
import type { ToolRegistration } from '@anybox/execution-environments/catalog'
import { computerOperationsServiceKey } from '../computer/operations-port.js'
import type { ComputerOperationsPort } from '../computer/operations-port.js'
import { sessionRunServiceKey } from '../session/port.js'
import type { SessionRunPort } from '../session/port.js'
import { toolEnvironmentPrompt } from '../tool/environment.js'
import { updateToolPlan } from '../tool/plan-domain.js'
import { needsComputer } from '../computer/operations-domain.js'
import { createToolEnvironmentCatalog } from './registry.js'
import type { PrepareRunToolEnvironment, RunToolTargets, ToolEnvironmentRuntimeBinding } from './port.js'
import { attachmentBinding, localAttachmentId } from '../unit/domain.js'
import type { RunUnitBinding, RunUnitBindings, UnitAttachment } from '../unit/port.js'

export { computerToolEnvironmentCatalogEntry, computerToolEnvironmentDescriptor } from '@anybox/computer-tools/environment'
export { computerToolEnvironmentId, computerToolEnvironmentVersion, computerToolTarget } from '@anybox/computer-protocol'

export const computerRunTargets: RunToolTargets = units => {
  const targets = new Map<string, string>()
  if (units) targets.set(computerToolEnvironmentId, computerToolTarget(units.computer))
  for (const member of units?.workspaces ?? []) targets.set(targetKey(computerToolEnvironmentId, member.id), computerToolTarget(member.unit))
  return targets
}

/** Bind the model's declarations at Session creation while keeping grants keyed by the original contract. */
export function bindComputerWorkspaces(snapshot: ToolEnvironmentSnapshot, selected: readonly ProjectWorkspace[],
  attachmentFor: (attachmentId: string) => UnitAttachment | undefined,
  toolsFor?: (attachmentId: string) => readonly ToolDescriptor[]): ToolEnvironmentSnapshot {
  if (selected.length < 2) return snapshot
  if (!snapshot.environments.some(entry => entry.environmentId === computerToolEnvironmentId)) throw environmentError('environment-target-unavailable', 409)
  const ordered = orderedWorkspaces(selected)
  return parseToolEnvironmentSnapshot({ schemaVersion: 3, environments: snapshot.environments.map(entry => {
    if (entry.environmentId !== computerToolEnvironmentId) return entry
    const tools = ordered.flatMap((workspace, index) => {
      const attachment = attachmentFor(workspace.computerAttachmentId)
      if (!attachment || attachment.unitKind !== 'computer') throw environmentError('environment-target-unavailable', 409)
      const targetId = computerToolTarget(attachmentBinding(attachment))
      const ceiling = attachment.scope?.kind === 'computer' ? attachment.scope.tools : []
      const candidates = (toolsFor?.(attachment.attachmentId) ?? entry.tools).filter(tool => ceiling === 'all' || ceiling.includes(tool.toolId))
      const supported = new Set(candidates.map(tool => tool.toolId))
      const tools = toolsFor ? candidates : candidates.filter(tool => getToolById(tool.toolId)?.dependencies.every(id => supported.has(id)))
      if (!tools.length) throw environmentError('environment-target-unavailable', 409)
      const prefix = workspace.primary ? 'main__' : 'workspace' + (index + 1) + '__'
      return tools.map(tool => {
        const originalName = tool.definition.name
        const name = (prefix + originalName).length <= 64 ? prefix + originalName :
          prefix + originalName.slice(0, 51 - prefix.length) + '_' + createHash('sha256').update(originalName).digest('hex').slice(0, 12)
        return { ...tool, definition: { ...tool.definition, name }, targetId, workspaceBindingId: workspace.id, originalName }
      })
    })
    return { ...entry, tools }
  }) })
}

function orderedWorkspaces(workspaces: readonly ProjectWorkspace[]): ProjectWorkspace[] {
  return [...workspaces].sort((a, b) => Number(b.primary) - Number(a.primary) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export function computerOperationBinding(initialization: NativeInitialization, name: string, units: RunUnitBindings | undefined):
  { tool: ToolDescriptor; unit?: RunUnitBinding; workspaceBindingId?: string; workspaceBindingRevision?: number } | undefined {
  const selection = initialization.schemaVersion === 3
    ? initialization.toolEnvironments.environments.find(entry => entry.environmentId === computerToolEnvironmentId)
    : initialization.schemaVersion === 2 ? initialization.toolSelection : legacyToolSelection
  const tool: ToolEnvironmentSnapshotTool | undefined = selection?.tools.find(item => item.definition.name === name)
  if (!tool) return
  if (tool.workspaceBindingId === undefined) {
    if (units?.workspaces) throw environmentError('environment-target-unavailable', 409)
    if (tool.targetId !== undefined && (!units || tool.targetId !== computerToolTarget(units.computer))) throw environmentError('environment-target-unavailable', 409)
    return { tool: originalToolDescriptor(tool), unit: units?.computer }
  }
  const member = units?.workspaces?.find(member => member.id === tool.workspaceBindingId)
  if (!member || tool.targetId !== computerToolTarget(member.unit)) throw environmentError('environment-target-unavailable', 409)
  return { tool: originalToolDescriptor(tool), unit: member.unit, workspaceBindingId: member.id, workspaceBindingRevision: member.revision }
}

export function computerInventoryTargets(units: readonly UnitAttachment[]): ReadonlyMap<string, readonly FunctionBindingTarget[]> {
  const targets = units.flatMap(unit =>
    unit.state === 'approved' && unit.unitKind === 'computer' && unit.unitId && unit.scope?.kind === 'computer'
      ? [{ targetId: computerToolTarget({ attachmentId: unit.attachmentId, unitId: unit.unitId, epoch: unit.epoch }),
          ...(unit.scope.tools === 'all' ? {} : { allowedToolIds: unit.scope.tools }) }]
      : [])
  return new Map([[computerToolEnvironmentId, targets]])
}

type Dependencies = Readonly<Record<string, unknown>>
let bundledLocalManifest: ReturnType<typeof defaultComputerToolManifest> | undefined
function manifestFor(unit: UnitAttachment, deps: Dependencies) {
  const local = (deps[localComputerWorkerServiceKey] as ComputerWorkerPort).observedInfo?.()
  const connection = (deps[unitTransportServiceKey] as UnitTransportPort).connection(unit.attachmentId)
  const manifest = currentComputerManifest(unit, local, connection)
  // A cold, bundled local worker is started only on demand. An explicit empty or invalid report never falls back.
  if (manifest === undefined && unit.origin === 'local' && !local) return bundledLocalManifest ??= defaultComputerToolManifest()
  return manifest
}

function workerTools(manifest: ComputerToolManifest | null | undefined) {
  if (manifest === null) return []
  if (manifest?.schemaVersion === 2) return manifest.tools
  // Pre-manifest workers and v1 digest-only reports use the original names.
  if (!manifest) return historicalComputerTools
  return historicalComputerTools.filter(tool => manifest.tools.some(raw => raw.toolId === tool.toolId))
}

function computerTargets(deps: Dependencies, units: readonly UnitAttachment[]): readonly TargetedToolEnvironmentTarget[] {
  return units.flatMap(unit => {
    if (unit.state !== 'approved' || unit.unitKind !== 'computer' || !unit.unitId || unit.scope?.kind !== 'computer') return []
    const ceiling = unit.scope.tools
    const manifest = manifestFor(unit, deps)
    const allowed = (tool: ToolDescriptor) => ceiling === 'all' || ceiling.includes(tool.toolId)
    const descriptor = ({ toolId, version, definition }: ToolDescriptor): ToolDescriptor => ({ toolId, version, definition })
    const offered = workerTools(manifest).filter(allowed)
    const history = manifest?.schemaVersion === 2 ? bundledHistoricalTools(manifest).filter(allowed) : []
    const tools = offered.map(descriptor)
    return [{ targetId: computerToolTarget({ attachmentId: unit.attachmentId, unitId: unit.unitId, epoch: unit.epoch }),
      selectionId: unit.attachmentId, tools, historyTools: history.map(descriptor), dependencies: new Map(offered.map(tool => [tool.toolId, tool.dependencies ?? []])) }]
  })
}

/** Only bundled contracts can inherit a pre-existing trusted installation's grant. */
export function matchesBundledTool(tool: EnvironmentTool): boolean {
  const original = getToolById(tool.toolId)
  return !!original?.selectable && functionVersion(computerGrantDescriptor(original)) === tool.version
}

export function createComputerRunPreparation(deps?: Dependencies): PrepareRunToolEnvironment {
  function report(unit: UnitAttachment) {
    const manifest = deps && manifestFor(unit, deps)
    const history = manifest?.schemaVersion === 2 ? bundledHistoricalTools(manifest) : []
    return {
      versions: manifest === null ? new Map<string, string>() : manifest &&
        new Map([...workerTools(manifest), ...history].map(tool =>
          [tool.toolId, functionVersion(computerGrantDescriptor(tool))])),
      native: manifest?.schemaVersion === 2 ? manifest.tools : undefined,
    }
  }
  return async ({ project, session, modelSupportsTools, workspaces }, attachments) => {
    if (session.toolEnvironments && !session.toolEnvironments.environments.some(environment => environment.environmentId === computerToolEnvironmentId)) return {}
    if (workspaces && workspaces.length > 1) {
      const models = (await attachments.local('models')).binding
      const members = await Promise.all(orderedWorkspaces(workspaces).map(async workspace => {
        const attachment = await attachments.get(workspace.computerAttachmentId)
        if (!attachment || attachment.unitKind !== 'computer' || attachment.scope?.kind !== 'computer') throw environmentError('environment-target-unavailable', 409)
        const unit = attachmentBinding(attachment), target = computerToolTarget(unit)
        return { member: { id: workspace.id, revision: workspace.revision, name: workspace.name, path: workspace.path, unit },
          target, allowed: attachment.scope.tools, reported: report(attachment), platform: computerPlatform(attachment) }
      }))
      const selection = session.toolEnvironments?.environments.find(environment => environment.environmentId === computerToolEnvironmentId)
      const primary = members[0]!.member
      const units: RunUnitBindings = { schemaVersion: 2, models, computer: primary.unit, workspaces: members.map(row => row.member) }
      return {
        units,
        supports: tool => tool.environmentId !== computerToolEnvironmentId || members.some(member => member.target === tool.targetId &&
          (member.allowed === 'all' || member.allowed.includes(tool.toolId)) && (!member.reported.versions || member.reported.versions.get(tool.toolId) === tool.version)),
        prompts: names => !modelSupportsTools ? [] : members.map(({ member, platform, reported }, index) => {
          const prefix = member.id === primary.id ? 'main__' : 'workspace' + (index + 1) + '__'
          const commands = reported.native?.flatMap(tool => {
            const alias = selection?.tools.find(entry => entry.workspaceBindingId === member.id && entry.toolId === tool.toolId)
            if (!tool.shell || !alias || !names.has(alias.definition.name)) return []
            return [{ name: alias.definition.name, shell: tool.shell }]
          })
          return toolEnvironmentPrompt(platform, member.path, { name: member.name, prefix, primary: member.id === primary.id }, commands,
            names.has(prefix + 'codex_exec_command') ? 'codex_exec_command' : 'exec_command')
        }),
      }
    }
    const attachmentId = project.computerAttachmentId
    const local = attachmentId === localAttachmentId('computer')
    const models = (await attachments.local('models')).binding
    const computer = local ? (await attachments.local('computer')).binding : await attachments.binding(attachmentId)
    const units = Object.freeze({ schemaVersion: 1 as const, models, computer })
    const attachment = await attachments.get(attachmentId)
    const allowed = attachment?.scope?.kind === 'computer' ? attachment.scope.tools : []
    const reported = attachment && report(attachment)
    const remotePlatform = attachment ? computerPlatform(attachment) : 'unknown'
    const selection = session.toolEnvironments?.environments.find(entry => entry.environmentId === computerToolEnvironmentId)
    return {
      units,
      supports: tool => tool.environmentId !== computerToolEnvironmentId ||
        (allowed === 'all' || allowed.includes(tool.toolId)) && (!reported?.versions || reported.versions.get(tool.toolId) === tool.version),
      prompts(names) {
        if (!modelSupportsTools) return []
        const commands = reported?.native?.flatMap(tool => {
          const name = selection?.tools.find(entry => entry.toolId === tool.toolId)?.definition.name
          return name && tool.shell && names.has(name) ? [{ name, shell: tool.shell }] : []
        })
        const command = names.has('codex_exec_command') ? 'codex_exec_command' : 'exec_command'
        if (commands ? !commands.length : !names.has(command)) return []
        return [toolEnvironmentPrompt(local ? process.platform : remotePlatform, project.path, undefined, commands, command)]
      },
    }
  }
}

function computerPlatform(attachment: UnitAttachment): string {
  if (attachment.origin === 'local') return process.platform
  const value = attachment.capabilities
  return value && typeof value === 'object' && 'platform' in value && typeof value.platform === 'string' ? value.platform : 'unknown'
}

export const computerToolEnvironmentProvider = {
  inject: [computerOperationsServiceKey, sessionRunServiceKey],
  bind: (deps: Readonly<Record<string, unknown>>) => createComputerToolEnvironment({
    records: deps[sessionRunServiceKey] as SessionRunPort, operations: deps[computerOperationsServiceKey] as ComputerOperationsPort,
  }),
}

// Only the history reader needs the old global catalog. Live declarations always come from the target.
const discoveredDescriptor = { ...computerToolEnvironmentDescriptor, tools: [] }
export const computerToolRegistration: ToolRegistration = {
  kind: 'contextual', trustedConfiguration: true,
  catalog: { descriptor: discoveredDescriptor, grantDescriptor: computerGrantDescriptor, historyTools: [...computerToolEnvironmentDescriptor.tools, ...computerToolEnvironmentCatalogEntry.historyTools],
    validateSelection: computerToolEnvironmentCatalogEntry.validateSelection },
  inject: [unitAttachmentsServiceKey, unitTransportServiceKey, localComputerWorkerServiceKey],
  targets: (deps, reader) => computerTargets(deps, (deps[unitAttachmentsServiceKey] as UnitAttachmentsPort).listIn(reader)),
  runtime: { inject: computerToolEnvironmentProvider.inject,
    bind: deps => ({ ...computerToolEnvironmentProvider.bind(deps), ...discoveredDescriptor }) },
}

/** Assemble a Runtime with only the Computer provider. */
export function createComputerToolEnvironmentBinding(): ToolEnvironmentRuntimeBinding {
  const catalog = createToolEnvironmentCatalog([{ ...computerToolEnvironmentCatalogEntry, contextualTarget: true }])
  return {
    inject: computerToolEnvironmentProvider.inject,
    bind: deps => catalog.bind([computerToolEnvironmentProvider.bind(deps)]),
  }
}

/** Execution is constructed only after both dependencies are bound to the current Nya generation. */
export function createComputerToolEnvironment(dependencies: { readonly records: SessionRunPort; readonly operations: ComputerOperationsPort }): ContextualToolEnvironment {
  if (!dependencies?.records || !dependencies.operations) throw new TypeError('Computer tool environment execution dependencies are required')
  const { records, operations } = dependencies
  const forTarget = (targetId?: string) => bindComputerOperations(computerToolEnvironmentDescriptor, {
    async openRunScope(context) {
      const run = await records.getRun(context.scopeId)
      if (!run) return undefined
      if (targetId !== undefined) {
        const member = run.units?.workspaces?.find(item => computerToolTarget(item.unit) === targetId)
        if (!member) return undefined
        return operations.openRun({ runId: context.scopeId, runOwnerEpoch: context.ownerEpoch, workspaceBindingId: member.id,
          unit: member.unit, imageInput: run.modelSnapshot?.schemaVersion === 3 && run.modelSnapshot.capabilities.imageInput === true })
      }
      if (run.units?.workspaces) return undefined
      return operations.openRun({ runId: context.scopeId, runOwnerEpoch: context.ownerEpoch,
        imageInput: run.modelSnapshot?.schemaVersion === 3 && run.modelSnapshot.capabilities.imageInput === true,
        ...(run.units ? { unit: run.units.computer } : {}) })
    },
    async getAcceptedOperation(scopeId, operationId) {
      const request = (await records.getRunOperation(scopeId, operationId))?.start.tool
      if (!request) return undefined
      if (targetId !== undefined) {
        const declaration = (await operations.get(operationId))?.declaration
        if (declaration?.schemaVersion !== 2 || declaration.workspaceScope.parentRunId !== scopeId ||
          computerToolTarget({ attachmentId: declaration.workspaceScope.attachmentId, unitId: declaration.workspaceScope.unitId,
            epoch: declaration.workspaceScope.unitEpoch }) !== targetId) return undefined
        // The worker sees its native process handle. The provider checks the original model-facing arguments.
        return { tool: declaration.tool, request: { ...request, name: declaration.request.name } }
      }
      const declaration = (await operations.get?.(operationId))?.declaration
      if (declaration && declaration.runId !== scopeId) return undefined
      return declaration ? { tool: declaration.tool, request } : needsComputer(request) ? { request } : {
        request, historicalResult: () => updateToolPlan(request.name, request.arguments),
      }
    },
    async hasRunResources(scopeId) {
      if (targetId === undefined) return operations.hasRunResources(scopeId)
      const run = await records.getRun(scopeId)
      const member = run?.units?.workspaces?.find(item => computerToolTarget(item.unit) === targetId)
      if (!member) throw environmentError('environment-target-unavailable', 409)
      return operations.hasRunResources(scopeId, member.id)
    },
  }, getToolById)
  return { ...forTarget(),
    openBoundScope: (target, context) => forTarget(target).openScope(context),
    restoreBoundScope: (target, context) => forTarget(target).restoreScope!(context) }
}
