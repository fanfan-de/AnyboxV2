import { environmentManagerKey, planToolAccess, managedModelTools } from '../tool-environments/access.js'
import { assertRunGrants } from '@anybox/execution-environments/bindings'
import { environmentError, type ExecutionEnvironmentManager } from '@anybox/execution-environments'
import { modelsSettingsServiceKey, nativeSearchTool, type ModelsSettingsService } from '@anybox/models'
import type { FileContent } from '../project-files/domain.js'
import { skillsServiceKey, type SkillsPort } from '../skill/port.js'
import { prepareRunSkills, runSkills, skillSelection, withSkillTools } from '../skill/runtime.js'
import { runBuiltinTools, withRunTools } from './builtin-tools.js'
import { prepareRunQuestions, type QuestionAnswer } from './questions.js'
import { inheritPortableScriptResults, inheritScriptResults, prepareRunScripts, scriptResults } from './scripts.js'
import { scriptsServiceKey, type ScriptsPort } from '../script/port.js'
import { describeToolResults } from '../tool-environments/results.js'
import { legacyToolEnvironmentSnapshot } from '../tool-environments/history.js'
import { mcpEnvironmentServiceKey } from '../tool-environments/mcp.js'
import type { McpEnvironmentPort } from '@anybox/mcp-environment'
import type { Component } from '@nya/core'
import { isDeepStrictEqual } from 'node:util'
import type { JsonValue, ModelsService, NativeContinuation } from '@anybox/models'
import { modelsServiceKey } from '@anybox/models'
import type { RuntimeInputs } from '../contracts.js'
import type { AgentDefinition } from '../agent/domain.js'
import { agentPromptServiceKey } from '../agent/prompt-binding-component.js'
import type { AgentPromptPort } from '../agent/prompt-binding-component.js'
import { modelFailure, normalizeModelFailure } from './model.js'
import { validateToolSelection, legacyToolSelection } from '../tool/catalog.js'
import { computerToolTarget, createComputerRunPreparation } from '../tool-environments/computer.js'
import { projectServiceKey } from '../project/component.js'
import type { ProjectPort } from '../project/component.js'
import { validateRunInput, sameRunInput } from './domain.js'
import { validateImageBatch } from '../image/limits.js'
import { treeError } from '../session/domain.js'
import type { Run, RunInput } from './domain.js'
import { runRuntimeServiceKey } from './runtime-component.js'
import type { RunRuntimePort, RunCancelReason } from './runtime-component.js'
import { protocolAgentServiceKey, runResumeCheckpoint } from './program.js'
import type { ApplicationHistory, NativeHistory, ProtocolAgentPort, PrepareRunInput, PreparedRunProgram, NativeInitialization, NativeRunInput, RunResumeRecord } from './program.js'
import { sessionServiceKey, sessionRunServiceKey } from '../session/port.js'
import type { SessionPort, SessionRunPort } from '../session/port.js'
import { createWaiters } from './waiters.js'
import { computerOperationsServiceKey, type ComputerOperationsPort } from '../computer/operations-port.js'
import { unitAttachmentsServiceKey } from '../unit/port.js'
import type { UnitAttachmentsPort, RunUnitBindings } from '../unit/port.js'
import { isUnitError } from '../unit/domain.js'
import type { ToolEnvironmentAssembly } from '../tool-environments/port.js'
import { contextBudget, contextPressure } from '../compaction/budget.js'
import { contextCompactionServiceKey } from '../compaction/port.js'
import type { ContextCompactionPort } from '../compaction/port.js'
import type { ContextCompaction } from '../session/domain.js'

export const runServiceKey = 'harness.runs'
export const runAdmissionServiceKey = 'harness.run-admission'
/** Trusted host control; does not cancel accepted work when a product is merely disabled. */
export interface RunAdmissionPort {
  busy(): boolean
  /** Atomically freezes new Runs only when preparation and execution are both idle. */
  pauseIfIdle(): (() => void) | undefined
  closeAdmission(): void
}
export interface RunPort {
  startRun(input: RunInput): Promise<Run>
  cancelRun(id: string): Promise<Run | undefined>
  /** Answers the ask_user call that is waiting in an active Run. */
  answerQuestion(runId: string, requestId: string, answer: string): Promise<QuestionAnswer>
  waitRun(id: string, signal?: AbortSignal): Promise<Run | undefined>
  getView(id: string): JsonValue | undefined
}

interface CachedContinuation {
  readonly contextRef: string
  readonly continuation: NativeContinuation
  readonly estimatedInputTokens: number
  readonly bytes: number
  readonly modelId: string
  readonly protocolId: string
  readonly units?: RunUnitBindings
  readonly initialization: NativeInitialization
}

const maxCachedContexts = 16
const maxCachedBytes = 16 * 1024 * 1024

function serializedBytes(items: readonly unknown[]): number {
  return items.reduce<number>((bytes, item) => bytes + Buffer.byteLength(JSON.stringify(item), 'utf8') + 1, 0)
}

function incompatibleHistory(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'history-incompatible'
}

/** Admission owns a prepared program until the Runtime synchronously accepts it. */
export function createRunComponent(inputs: RuntimeInputs, agents: readonly AgentDefinition[], isHarnessServerClosing: () => boolean = () => false, closingSignal?: AbortSignal, assembly?: ToolEnvironmentAssembly): Component.Object<void, {
  [environmentManagerKey]: ExecutionEnvironmentManager
  [modelsSettingsServiceKey]: ModelsSettingsService
  [sessionServiceKey]: SessionPort
  [sessionRunServiceKey]: SessionRunPort
  [agentPromptServiceKey]: AgentPromptPort
  [skillsServiceKey]: SkillsPort
  [scriptsServiceKey]: ScriptsPort
  [modelsServiceKey]: ModelsService
  [protocolAgentServiceKey]: ProtocolAgentPort
  [runRuntimeServiceKey]: RunRuntimePort
  [projectServiceKey]: ProjectPort
  [computerOperationsServiceKey]: ComputerOperationsPort
  [unitAttachmentsServiceKey]: UnitAttachmentsPort
  [contextCompactionServiceKey]: ContextCompactionPort
} & Readonly<Record<string, unknown>>> {
  return {
    name: 'harness-runs',
    inject: [sessionServiceKey, sessionRunServiceKey, agentPromptServiceKey, modelsServiceKey, protocolAgentServiceKey, runRuntimeServiceKey, projectServiceKey, computerOperationsServiceKey, unitAttachmentsServiceKey, contextCompactionServiceKey, ...(assembly ? [environmentManagerKey, modelsSettingsServiceKey, skillsServiceKey, scriptsServiceKey, ...assembly.inject] : [])],
    apply(ctx, _config, deps) {
      const { catalog: environments, bindings } = assembly?.describe(deps) ?? {}
      const prepareRun = createComputerRunPreparation(assembly ? deps : undefined)
      const manager = bindings ? deps[environmentManagerKey] : undefined
      const sessions = deps[sessionServiceKey], records = deps[sessionRunServiceKey], prompts = deps[agentPromptServiceKey]
      const models = deps[modelsServiceKey], protocols = deps[protocolAgentServiceKey], runtime = deps[runRuntimeServiceKey], projects = deps[projectServiceKey]
      const attachments = deps[unitAttachmentsServiceKey], compactions = deps[contextCompactionServiceKey]
      const owned = new Set<string>(), admissions = new Set<Promise<unknown>>(), opening = new Set<AbortController>()
      const cleanupFailures: unknown[] = []
      const requests = new Map<string, { input: RunInput; result: Promise<Run> }>()
      const handoffs = new Map<string, Promise<Run>>()
      const untransferred = new Map<string, AbortController>()
      const continuationCache = new Map<string, CachedContinuation>()
      let cachedBytes = 0
      const forgetContinuation = (key: string) => {
        const previous = continuationCache.get(key)
        if (!previous) return
        continuationCache.delete(key)
        cachedBytes -= previous.bytes
      }
      const rememberContinuation = (key: string, entry: CachedContinuation) => {
        forgetContinuation(key)
        if (entry.bytes > maxCachedBytes) return
        continuationCache.set(key, entry)
        cachedBytes += entry.bytes
        while (continuationCache.size > maxCachedContexts || cachedBytes > maxCachedBytes) {
          const oldest = continuationCache.keys().next().value
          if (oldest === undefined) break
          forgetContinuation(oldest)
        }
      }
      const waitFor = createWaiters<Run>()
      const waitForRecoveryReady = createWaiters<readonly Promise<unknown>[]>()
      let accepting = true, pauseCount = 0
      const resumeOne = async (candidate: RunResumeRecord): Promise<Run> => {
        const id = candidate.run.id, controller = new AbortController()
        opening.add(controller); owned.add(id)
        let program: PreparedRunProgram | undefined, transferred = false, resumed: RunResumeRecord | undefined
        try {
          resumed = await records.claimRunResume(id, candidate.state.runOwnerEpoch, inputs.now())
          if (resumed.initialization.schemaVersion !== 3 || resumed.initialization.toolEnvironments.environments.some(environment => environment.environmentId === 'computer')) {
            await deps[computerOperationsServiceKey].authorizeRun(id,resumed.state.runOwnerEpoch,controller.signal)
          }
          if (resumed.initialization.schemaVersion === 3) {
            if (!environments) throw modelFailure('dependency-unavailable')
            environments.validate(resumed.initialization.toolEnvironments)
          }
          // A revoked or re-scoped unit attachment never rebinds silently; the Run settles instead.
          if (resumed.run.units) await attachments.verify(resumed.run.units)
          if (resumed.state.conclusion && ['cleanup','settling'].includes(resumed.state.stage) || resumed.run.status === 'cancelling') {
            const snapshot = resumed.run.modelSnapshot, binding = resumed.run.protocolBinding, input = resumed.run.nativeInput
            if (snapshot?.schemaVersion !== 3 || !binding || !input) throw modelFailure('model-unavailable')
            const checkpoint = runResumeCheckpoint(resumed)
            program = { binding, modelSnapshot: snapshot, initialization: resumed.initialization, input, signal: controller.signal,
              async execute() { throw modelFailure('dependency-unavailable') },
              async close() { return { records: [], checkpoint, cleanup: 'completed' } }, release() {} }
          } else {
            if (manager && !resumed.access) throw environmentError('environment-target-unavailable', 409)
            if (manager && resumed.access) assertRunGrants(await manager.get(resumed.access.agentId), resumed.access)
            const { access, initialization } = resumed
            program = await protocols.prepareResume({resume: resumed, signal: controller.signal,
              managedTools: manager && access ? managedModelTools(manager, id, access, initialization, () => {
                if (initialization.schemaVersion === 3) bindings?.assertCurrentTargetedAccess(initialization.toolEnvironments.environments, access)
              }) : undefined})
          }
          if (!program) throw modelFailure('model-unavailable')
          // An already observed lookup reuses its original observation. Unobserved reads
          // can only resolve the exact name and digest accepted before the restart.
          const catalog = runSkills(program.input)?.catalog
          const skillDocuments = assembly && catalog?.length && !resumed.state.conclusion && resumed.run.status === 'running'
            ? await deps[skillsServiceKey].restore(catalog, controller.signal) : undefined
          const started = runtime.start({runId:id, program, resume:resumed, access:resumed.access, skillDocuments}); transferred = true
          void runtime.wait(id).finally(() => owned.delete(id)).catch(() => {})
          return await started
        } catch (error) {
          if (program && !transferred) { try { await program.close() } finally { program.release() } }
          if (resumed && !transferred) {
            const snapshot = resumed.run.modelSnapshot, binding = resumed.run.protocolBinding, input = resumed.run.nativeInput
            if (snapshot?.schemaVersion === 3 && binding && input) {
              const failed: PreparedRunProgram = { binding,modelSnapshot:snapshot,initialization:resumed.initialization,input,signal:controller.signal,
                async execute() { return {kind:'failed',category:'dependency-unavailable',error:isUnitError(error) ? 'accepted Run is bound to a unit attachment that is no longer valid' : 'accepted Run cannot resume with the available protocol execution'} },
                async close() { return {records:[],checkpoint:runResumeCheckpoint(resumed!),cleanup:'completed'} }, release() {} }
              const started = runtime.start({runId:id,program:failed,resume:resumed}); transferred = true
              void runtime.wait(id).finally(() => owned.delete(id)).catch(() => {})
              return await started
            }
          }
          throw error
        } finally { opening.delete(controller); if (!transferred) owned.delete(id) }
      }
      // Initialization returns immediately; recovery is owned by the same admission/exit barriers as new Runs.
      const stoppedRecovery = new AbortController()
      const recoveryReady = Promise.resolve().then(async () => {
        const candidates = await records.listRunResumes()
        const tasks = candidates.map(candidate => {
          const task = resumeOne(candidate); handoffs.set(candidate.run.id,task)
          void task.finally(() => handoffs.delete(candidate.run.id)).catch(() => {})
          return task
        })
        const runIds = candidates.map(candidate => candidate.run.id)
        const stopped = await runtime.recoverStoppedScopes(runIds, stoppedRecovery.signal)
        return [stopped.done, deps[computerOperationsServiceKey].recoverCancelledRuns([...runIds, ...stopped.runIds]), ...tasks]
      })
      const recovery = recoveryReady.then(tasks => Promise.all(tasks)).then(() => {})
      admissions.add(recovery)
      void recovery.finally(() => admissions.delete(recovery)).catch(error => { cleanupFailures.push(error) })
      const stopPreparing = () => {
        stoppedRecovery.abort()
        for (const controller of opening) controller.abort()
      }
      ctx.effect(() => {
        closingSignal?.addEventListener('abort', stopPreparing)
        return () => { closingSignal?.removeEventListener('abort', stopPreparing) }
      }, 'observe host admission shutdown')
      ctx.effect(() => async () => {
        accepting = false
        continuationCache.clear()
        cachedBytes = 0
        stopPreparing()
        const reason: RunCancelReason = isHarnessServerClosing() ? 'owner-disposed' : 'dependency-unavailable'
        const initial = new Set(owned)
        const first = Promise.allSettled([...initial].filter(id => !untransferred.has(id)).map(id => runtime.cancel(id, reason)))
        await Promise.allSettled([...admissions])
        const pending = [...new Set([...initial, ...owned])]
        const cancelled = await Promise.allSettled(pending.filter(id => !initial.has(id)).map(id => runtime.cancel(id, reason)))
        const joined = [...await Promise.allSettled(pending.map(id => runtime.wait(id))), ...cancelled, ...await first]
        const failures = [...cleanupFailures, ...joined.flatMap(value => value.status === 'rejected' ? [value.reason] : [])]
        if (failures.length === 1) throw failures[0]
        if (failures.length > 1) throw new AggregateError(failures, 'Run shutdown failed')
      }, 'stop admission and join accepted Runs')
      const busy = () => opening.size > 0 || admissions.size > 0 || owned.size > 0 || handoffs.size > 0 || untransferred.size > 0
      const admission: RunAdmissionPort = {
        busy,
        pauseIfIdle() {
          if (!accepting || busy()) return undefined
          pauseCount++
          let active = true
          return () => { if (active) { active = false; pauseCount-- } }
        },
        closeAdmission() { accepting = false; stopPreparing() },
      }
      const ensureOpen = () => { if (!accepting || pauseCount > 0 || isHarnessServerClosing()) throw new Error('run service is closing') }
      const service: RunPort = {
        startRun(raw) {
          ensureOpen()
          const input = validateRunInput(raw), key = JSON.stringify([input.sessionId, input.idempotencyKey])
          const pending = requests.get(key)
          if (pending) {
            if (!sameRunInput(pending.input, input)) return Promise.reject(treeError('idempotency-conflict'))
            return pending.result
          }
          const controller = new AbortController()
          opening.add(controller)
          const result = Promise.resolve().then(async () => {
            ensureOpen()
            const prior = await records.findAcceptedRun(input)
            if (prior) return prior
            const session = await sessions.getSession(input.sessionId)
            if (!session) throw new Error(`unknown session ${input.sessionId}`)
            if (session.archivedAt !== null) throw treeError('session-archived')
            if (session.historyMode !== 'native-local-v1') throw treeError('legacy-session-readonly')
            const project = await projects.requireAvailable(session.projectId)
            const agent = agents.find(value => value.id === session.agentId)
            if (!agent) throw new Error('agent is unavailable')
            const modelId = input.modelId ?? session.modelId ?? agent.modelId
            if (!modelId) throw modelFailure('model-unavailable')
            const protocolId = protocols.protocolForModel(modelId)
            const fixedInitialization = await records.loadNativeInitialization(session.id)
            if (fixedInitialization && fixedInitialization.schemaVersion !== 3) {
              const pinned = fixedInitialization.schemaVersion === 1 ? legacyToolSelection : validateToolSelection(fixedInitialization.toolSelection)
              if (fixedInitialization.tools.some(tool => !pinned.tools.some(entry => isDeepStrictEqual(entry.definition, tool)))) throw treeError('history-incompatible')
            }
            try {
              if (session.toolEnvironments) {
                if (!environments) throw treeError('history-incompatible')
                environments.validate(session.toolEnvironments)
              } else validateToolSelection(session.toolSelection)
            } catch { throw treeError('history-incompatible') }
            const modelSupportsTools = models.get(modelId)?.effectiveCapabilities?.tools === true
            const workspaces = session.workspaceBindings && await projects.resolveWorkspaces(project.id, session.workspaceBindings)
            if (!fixedInitialization && workspaces && workspaces.length > 1 && !modelSupportsTools) {
              throw environmentError('workspace-model-tools-required', 409)
            }
            const { units, supports, prompts: toolPrompts } = await prepareRun({ project, session, modelSupportsTools, workspaces }, attachments)
            const requestedInitialization: NativeInitialization = fixedInitialization ?? Object.freeze({
              ...(session.toolEnvironments ? { schemaVersion: 3 as const, toolContractVersion: 'tool-environments-v1' as const, toolEnvironments: session.toolEnvironments }
                : { schemaVersion: 2 as const, toolContractVersion: 'tool-library-v1' as const }),
              prompts: Object.freeze([...prompts.resolveInitialPrompts(session.agentId)]),
              tools: Object.freeze(modelSupportsTools ? session.toolSelection.tools.map(tool => tool.definition) : []),
              toolSelection: session.toolSelection })
            const availableModel = models.get(modelId)
            const parameters = availableModel?.parameters?.value
            const provider = session.environmentSelection?.environmentIds.includes('model-search') &&
              session.environmentSelection.toolIdsByEnvironment?.['model-search']?.includes('web_search') !== false && availableModel?.effectiveCapabilities?.webSearch &&
              Array.isArray(parameters?.tools) && parameters.tools.length > 0 ?
              deps[modelsSettingsServiceKey]?.configuredProviders?.().find(value => value.id === availableModel.providerId) : undefined
            const grants = manager && await manager.get(session.agentId)
            const approved = grants && bindings ? planToolAccess(bindings, grants, requestedInitialization, assembly?.runTargets(units),
              provider ? nativeSearchTool(provider) : undefined, Boolean(fixedInitialization), supports) : undefined
            const authorized = approved?.initialization ?? requestedInitialization
            const hints = fixedInitialization ? [] : toolPrompts?.(new Set(authorized.tools.map(tool => tool.name))) ?? []
            const initialization = hints.length ? Object.freeze({ ...authorized, prompts: Object.freeze([...authorized.prompts, ...hints]) }) : authorized
            const access = approved?.access
            if (!fixedInitialization && units?.workspaces) {
              const available = new Set(access?.functions.filter(route => route.grant.tool.environmentId === 'computer').map(route => route.grant.tool.targetId))
              if (units.workspaces.some(workspace => !available.has(computerToolTarget(workspace.unit)))) throw environmentError('workspace-tools-unavailable', 409)
            }
            if (fixedInitialization && access) {
              const prior = await records.loadSessionAccess(session.id)
              const compatible = prior ? isDeepStrictEqual(prior, access) : await records.checkLegacyAccess(session.id, access, units, fixedInitialization)
              if (!compatible) throw environmentError('environment-authorization-changed', 409)
            }
            const template = prompts.resolveTaskTemplate(session.agentId) ?? null
            const images = (input.images?.length ? await records.describeImages(session.id, input.images.map(image => image.assetId)) : [])
              .map(({ expiresAt: _expiresAt, ...image }) => Object.freeze(image))
            validateImageBatch(images)
            let fileContents: readonly FileContent[] = []
            if (input.files?.length) {
              const call = records.readFileSnapshots(session.id, input.files.map(file => file.snapshotId), controller.signal)
              try { fileContents = await call.result } finally { await call.done }
            }
            const files = fileContents.map(({ file: { expiresAt: _expiry, ...file } }) => Object.freeze(file))
            const selected = skillSelection(input.input)
            const skillDocuments = assembly && (modelSupportsTools || selected) ? await deps[skillsServiceKey].snapshot(controller.signal, !!selected) : []
            const skills = prepareRunSkills(selected, skillDocuments, initialization.tools, modelSupportsTools,
              !!assembly && deps[skillsServiceKey].configured)
            const skilledInput: NativeRunInput = Object.freeze({ schemaVersion: 3, raw: input.input,
              ...(skills ? { skills } : {}),
              text: template ? template.content.replace('{{input}}', () => input.input) : input.input, images: Object.freeze(images), files: Object.freeze(files), template })
            const questions = prepareRunQuestions(input.questions === true, withSkillTools(initialization.tools, skilledInput), modelSupportsTools)
            const questionedInput: NativeRunInput = questions ? Object.freeze({ ...skilledInput, questions }) : skilledInput
            // A program needs an environment tool to call; the engine is learned on the first Run that could use one.
            const scriptEngine = assembly && modelSupportsTools && initialization.tools.length
              ? await deps[scriptsServiceKey].identity(controller.signal).catch(() => undefined) : undefined
            const mcp = assembly ? deps[mcpEnvironmentServiceKey] as McpEnvironmentPort | undefined : undefined
            const scripts = prepareRunScripts(scriptEngine, withRunTools(initialization.tools, questionedInput), initialization.tools, modelSupportsTools,
              scriptEngine ? scriptResults(describeToolResults(
                initialization.schemaVersion === 3 ? initialization.toolEnvironments : legacyToolEnvironmentSnapshot(initialization),
                new Set(initialization.tools.map(tool => tool.name)), (toolId, version) => mcp?.resultSchema(toolId, version))) : undefined)
            const nativeInput: NativeRunInput = scripts ? Object.freeze({ ...questionedInput, scripts }) : questionedInput
            const id = inputs.newId()
            const parentNodeId = input.parentNodeId
            // Continuing the parent's own context: result shapes that context already carries are not sent again.
            let continuedInput: NativeRunInput | undefined
            const continuing = async (): Promise<NativeRunInput> => {
              if (continuedInput) return continuedInput
              const parent = scripts?.results?.text && parentNodeId !== null ? await sessions.getNode(session.id, parentNodeId) : undefined
              const parentRun = parent?.sourceRunId ? await records.getRun(parent.sourceRunId) : undefined
              return continuedInput = inheritScriptResults(nativeInput, parentRun?.nativeInput)
            }
            // A completed summary of the parent replaces its history; the process-local context it would bypass is not consulted.
            let compaction: ContextCompaction | undefined = parentNodeId === null ? undefined : await records.findContextCompaction(session.id, parentNodeId)
            const parentRef = parentNodeId === null || compaction || !continuationCache.size ? undefined :
              await records.getCompletedContextRef(session.id, parentNodeId)
            const cacheKey = parentRef === undefined ? undefined : JSON.stringify([session.id, parentRef])
            const candidate = cacheKey === undefined ? undefined : continuationCache.get(cacheKey)
            let cached: CachedContinuation | undefined
            let history: NativeHistory | undefined, applicationHistory: ApplicationHistory | undefined
            const preparation = { managedTools: manager && access ? managedModelTools(manager, id, access, initialization, () => {
              if (initialization.schemaVersion === 3) bindings?.assertCurrentTargetedAccess(initialization.toolEnvironments.environments, access)
            }) : undefined, runId: id, sessionId: session.id, modelId, signal: controller.signal, initialization, input: nativeInput, fileContents }
            const prepareProgram = (request: PrepareRunInput) => protocols.prepare(request).catch(error => {
              if (incompatibleHistory(error)) throw error
              throw normalizeModelFailure(error)
            })
            const prepareFromRecords = async () => {
              if (parentNodeId === null) return prepareProgram(preparation)
              history = await records.loadNativeHistory(session.id, parentNodeId)
              if (!history) throw treeError('invalid-history')
              // A pre-managed checkpoint cannot prove that its native declarations
              // include the current built-in tools. Re-encode its application history.
              const legacySkillMismatch = runBuiltinTools(nativeInput).length > 0 && history.modelSnapshot.managedToolFingerprint === undefined
              if (!legacySkillMismatch && history.modelSnapshot.modelId === modelId && history.binding.protocolId === protocolId) {
                try { return await prepareProgram({ ...preparation, input: await continuing(), history }) }
                catch (error) { if (!incompatibleHistory(error)) throw error }
              }
              applicationHistory = await records.loadApplicationHistory(session.id, parentNodeId)
              history = undefined
              return prepareProgram({ ...preparation, input: inheritPortableScriptResults(nativeInput, applicationHistory.events), applicationHistory })
            }
            /** The parent's complete history: its reusable process context when valid, its records otherwise. */
            const prepareFull = async () => {
              history = undefined; applicationHistory = undefined
              cached = candidate?.modelId === modelId && candidate.protocolId === protocolId &&
                isDeepStrictEqual(candidate.units, units) && isDeepStrictEqual(candidate.initialization, initialization) ? candidate : undefined
              if (!cached || cacheKey === undefined) return prepareFromRecords()
              const reused = cached
              return prepareProgram({ ...preparation, input: await continuing(), continuation: reused.continuation, continuationInputTokens: reused.estimatedInputTokens }).catch(error => {
                if (!incompatibleHistory(error)) throw error
                if (continuationCache.get(cacheKey) === reused) forgetContinuation(cacheKey)
                cached = undefined
                return prepareFromRecords()
              })
            }
            /** The summary alone, as the application prefix of a new boundary Run. */
            const prepareCompacted = async (record: ContextCompaction) => {
              history = undefined; cached = undefined
              applicationHistory = await records.loadApplicationHistory(session.id, parentNodeId!, record.id)
              return prepareProgram({ ...preparation, applicationHistory })
            }
            const discard = async (unused: PreparedRunProgram) => {
              try {
                if ((await unused.close()).cleanup !== 'completed') { const failure = modelFailure('cleanup-failure'); cleanupFailures.push(failure); throw failure }
              } finally { unused.release() }
            }
            const pressureOf = (prepared: PreparedRunProgram) =>
              contextPressure(contextBudget(prepared.modelSnapshot.limits?.context), prepared.estimatedInputTokens)
            let program = compaction ? await prepareCompacted(compaction) : await prepareFull()
            let pressure = pressureOf(program)
            if (!compaction && parentNodeId !== null && (pressure === 'hard' || pressure === 'exceeded')) {
              // Hold no execution while the summary is generated; this admission stays busy and is cancelled with it.
              const estimate = program.estimatedInputTokens
              await discard(program)
              try { compaction = await compactions.compact(session.id, parentNodeId, { modelId, tokensBefore: estimate, signal: controller.signal }) }
              catch { /* A failed summary never fails a Run that still fits. */ }
              ensureOpen()
              if (controller.signal.aborted) throw modelFailure('dependency-unavailable')
              if (!compaction && pressure === 'exceeded') throw modelFailure('context-window-exceeded')
              program = compaction ? await prepareCompacted(compaction) : await prepareFull()
              pressure = pressureOf(program)
            }
            let transferred = false
            untransferred.set(id, controller)
            const closeUntransferred = async () => {
              const report = await program.close()
              if (report.cleanup !== 'completed') { const failure = modelFailure('cleanup-failure'); cleanupFailures.push(failure); throw failure }
              return report
            }
            const boundary = compaction
            try {
              ensureOpen()
              if (controller.signal.aborted || program.signal.aborted) throw modelFailure('dependency-unavailable')
              // Refuse before the Run is accepted or the provider is contacted; the caller keeps its input.
              if (pressure === 'exceeded') throw modelFailure('context-window-exceeded')
              const handoff = Promise.resolve().then(async () => {
                const accepted = await records.registerRun(id, input, inputs.now(), [...initialization.prompts, ...(template ? [template] : [])], program.modelSnapshot,
                  { access, selectionVersion: session.environmentSelection?.version, grantRevision: grants?.revision, binding: program.binding, initialization: program.initialization, input: program.input,
                    parentContextRef: cached?.contextRef ?? history?.contextRef ?? applicationHistory?.contextRef ?? null,
                    ...(applicationHistory ? { applicationPrefix: true } : {}), ...(boundary ? { compactionId: boundary.id } : {}),
                    estimatedInputTokens: program.estimatedInputTokens, units })
                if (!accepted.created) return accepted.run
                owned.add(id)
                try {
                  if (!accepting || controller.signal.aborted || program.signal.aborted) {
                    const report = await closeUntransferred()
                    return records.settleRun(id, { ...(isHarnessServerClosing() || controller.signal.aborted ? { kind: 'cancelled' as const }
                      : { kind: 'failed' as const, category: 'dependency-unavailable' as const, error: 'model dependency is unavailable' }), records: report.records }, inputs.now())
                  }
                  let started: Promise<Run>
                  try {
                    started = runtime.start({ runId: id, program, access, skillDocuments,
                      async onCompleted(settled, report) {
                        const { continuation, estimatedContinuationTokens } = report
                        if (!accepting || !settled.resultNodeId || estimatedContinuationTokens === undefined) return
                        // The estimate of what the next Run on this node would send decides a background summary.
                        const next = contextPressure(contextBudget(program.modelSnapshot.limits?.context), estimatedContinuationTokens)
                        if (next !== 'below' && next !== 'unknown') {
                          // Owned by the compaction component: it never delays this settlement or blocks stopping.
                          void compactions.start(session.id, settled.resultNodeId, { tokensBefore: estimatedContinuationTokens }).catch(() => {})
                        }
                        if (!continuation) return
                        const ref = await records.getCompletedContextRef(session.id, settled.resultNodeId, settled.id)
                        if (!accepting || ref === undefined) return
                        const parentBytes = cached?.bytes ?? (serializedBytes(history?.records ?? []) +
                          serializedBytes(applicationHistory?.events ?? history?.applicationPrefix ?? []) + serializedBytes([initialization]))
                        const bytes = parentBytes + serializedBytes(report.records)
                        rememberContinuation(JSON.stringify([session.id, ref]), { contextRef: ref, continuation, bytes, modelId, protocolId, units,
                          initialization, estimatedInputTokens: estimatedContinuationTokens })
                      },
                    })
                    transferred = true
                    untransferred.delete(id)
                  } catch {
                    const report = await closeUntransferred()
                    return records.settleRun(id, { kind: 'failed', category: 'dependency-unavailable', error: 'model dependency is unavailable', records: report.records }, inputs.now())
                  }
                  return await started
                } finally { void runtime.wait(id).finally(() => { owned.delete(id) }).catch(() => {}) }
              })
              handoffs.set(id, handoff)
              try { return await handoff } finally { handoffs.delete(id) }
            } finally {
              try {
                if (!transferred) {
                  try { await closeUntransferred() }
                  catch {
                    const failure = modelFailure('cleanup-failure')
                    const accepted = await records.getRun(id)
                    if (accepted) await records.settleRun(id, { kind: 'cleanup-failed', category: failure.category, error: failure.message }, inputs.now())
                    throw failure
                  } finally { program.release() }
                }
              } finally { untransferred.delete(id) }
            }
          })
          requests.set(key, { input, result }); admissions.add(result)
          void result.finally(() => { requests.delete(key); admissions.delete(result); opening.delete(controller) }).catch(() => {})
          return result
        },
        async cancelRun(id) {
          const opening = untransferred.get(id)
          if (opening) { opening.abort(); return records.requestCancellation(id, inputs.now()) }
          await runtime.cancel(id, 'user-requested')
          return records.getRun(id)
        },
        async answerQuestion(runId, requestId, answer) {
          // A Run resumed after a restart owns its waiting question once the handoff settles.
          await waitForRecoveryReady(recoveryReady)
          const handoff = handoffs.get(runId)
          if (handoff) await handoff.catch(() => {})
          return runtime.answer(runId, requestId, answer)
        },
        async waitRun(id, signal) {
          signal?.throwIfAborted()
          await waitForRecoveryReady(recoveryReady, signal)
          const handoff = handoffs.get(id)
          if (handoff) await waitFor(handoff, signal)
          return runtime.wait(id, signal)
        },
        getView: id => runtime.getView(id),
      }
      ctx.provide(runServiceKey, service)
      ctx.provide(runAdmissionServiceKey, admission)
    },
  }
}
