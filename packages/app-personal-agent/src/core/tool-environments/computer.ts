import { bundledHistoricalTools } from '@anybox/computer-runtime'
import { historicalComputerTools, computerGrantDescriptor } from '@anybox/computer-tools/contracts'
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
import { getToolById } from '../tool/catalog.js'
import type { ToolEnvironment } from '@anybox/tool-api'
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
import { localAttachmentId } from '../unit/domain.js'
import type { UnitAttachment } from '../unit/port.js'

export { computerToolEnvironmentCatalogEntry, computerToolEnvironmentDescriptor } from '@anybox/computer-tools/environment'
export { computerToolEnvironmentId, computerToolEnvironmentVersion, computerToolTarget } from '@anybox/computer-protocol'

export const computerRunTargets: RunToolTargets = units =>
  new Map(units ? [[computerToolEnvironmentId, computerToolTarget(units.computer)]] : [])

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
  return async ({ project, session, modelSupportsTools }, attachments) => {
    if (session.toolEnvironments && !session.toolEnvironments.environments.some(environment => environment.environmentId === computerToolEnvironmentId)) return {}
    const attachmentId = project.computerAttachmentId
    const local = attachmentId === localAttachmentId('computer')
    const models = (await attachments.local('models')).binding
    const computer = local ? (await attachments.local('computer')).binding : await attachments.binding(attachmentId)
    const units = Object.freeze({ schemaVersion: 1 as const, models, computer })
    const attachment = await attachments.get(attachmentId)
    const allowed = attachment?.scope?.kind === 'computer' ? attachment.scope.tools : []
    const reported = attachment && report(attachment)
    const capabilities = attachment?.capabilities
    const remotePlatform = capabilities && typeof capabilities === 'object' && 'platform' in capabilities && typeof capabilities.platform === 'string'
      ? capabilities.platform : 'unknown'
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
        return [toolEnvironmentPrompt(local ? process.platform : remotePlatform, project.path, commands, command)]
      },
    }
  }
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
  const catalog = createToolEnvironmentCatalog([computerToolEnvironmentCatalogEntry])
  return {
    inject: computerToolEnvironmentProvider.inject,
    bind: deps => catalog.bind([computerToolEnvironmentProvider.bind(deps)]),
  }
}

/** Execution is constructed only after both dependencies are bound to the current Nya generation. */
export function createComputerToolEnvironment(dependencies: { readonly records: SessionRunPort; readonly operations: ComputerOperationsPort }): ToolEnvironment {
  if (!dependencies?.records || !dependencies.operations) throw new TypeError('Computer tool environment execution dependencies are required')
  const { records, operations } = dependencies
  return bindComputerOperations(computerToolEnvironmentDescriptor, {
    async openRunScope(context) {
      const run = await records.getRun(context.scopeId)
      if (!run) return undefined
      return operations.openRun({ runId: context.scopeId, runOwnerEpoch: context.ownerEpoch,
        imageInput: run.modelSnapshot?.schemaVersion === 3 && run.modelSnapshot.capabilities.imageInput === true,
        ...(run.units ? { unit: run.units.computer } : {}) })
    },
    async getAcceptedOperation(scopeId, operationId) {
      const request = (await records.getRunOperation(scopeId, operationId))?.start.tool
      if (!request) return undefined
      const declaration = (await operations.get?.(operationId))?.declaration
      if (declaration && declaration.runId !== scopeId) return undefined
      return declaration ? { tool: declaration.tool, request } : needsComputer(request) ? { request } : {
        request, historicalResult: () => updateToolPlan(request.name, request.arguments),
      }
    },
    hasRunResources: scopeId => operations.hasRunResources(scopeId),
  }, getToolById)
}
