import { originalToolDescriptor } from '@anybox/execution-environments/catalog'
import { originalComputerNames } from './domain.js'
import { authorizeFunction, createRunScopeAuthority, createRunTargetScopeAuthority } from '@anybox/execution-environments/run-authority'
import type { ToolScopeTarget } from '@anybox/execution-environments/catalog'
import { environmentManagerKey } from '../tool-environments/access.js'
import { environmentToolKey, targetKey, type ExecutionEnvironmentManager } from '@anybox/execution-environments'
import { assertRunGrants, functionKey, validateDeclaredNames, type FunctionBindings, type RunEnvironmentAccess } from '@anybox/execution-environments/bindings'
import type { Component } from '@nya/core'
import type { JsonValue } from '@anybox/models'
import type { OwnedCall, RuntimeInputs } from '../contracts.js'
import { RunFailure, runLimits, validateToolBatch } from './domain.js'
import type { Run, RunOutcome, ToolObservation, ValidatedToolRequest, RunFailureCategory } from './domain.js'
import { modelFailure, normalizeModelFailure, isModelFailure } from './model.js'
import { sessionRunServiceKey } from '../session/port.js'
import type { SessionRunPort, RunOperationStart, RunOperationObservation } from '../session/port.js'
import type { NativeInitialization, PreparedRunProgram, RunHost, ProgramExitReport, OperationDescriptor, ProtocolConclusion, RunResumeRecord, SkippedTool } from './program.js'
import { runViewEvent } from './notifications.js'
import { executeSkillTool, skillTools } from '../skill/runtime.js'
import { skillsServiceKey, type SkillDocument, type SkillsPort } from '../skill/port.js'
import { withRunTools } from './builtin-tools.js'
import { askUserTool, questionError, questionTools, validateQuestionAnswer, validateQuestionText, type QuestionAnswer, type QuestionTarget } from './questions.js'
import { runScripts, scriptCallOperationId, scriptCallRequestId, scriptTool, scriptTools } from './scripts.js'
import { scriptsServiceKey, type ScriptsPort } from '../script/port.js'
import { ScriptCallRejection, emptyScriptLogs, sameScriptEngine, scriptFailure } from '../script/domain.js'
import type { ScriptRun } from '../script/engine.js'
import { createWaiters } from './waiters.js'
import { createToolEnvironmentCatalog } from '../tool-environments/registry.js'
import { environmentCleanupObservationResult, legacyToolEnvironmentSnapshot, newEnvironmentCleanup, resolveEnvironmentCleanup } from '../tool-environments/history.js'
import type { RunToolTargets, ToolEnvironmentRun, ToolEnvironmentRuntimeBinding } from '../tool-environments/port.js'

export const runRuntimeServiceKey = 'harness.run-runtime'
export type RunCancelReason = 'user-requested' | 'owner-disposed' | 'dependency-unavailable'
export interface RunRuntimePort {
  /** Ownership is acquired synchronously. A synchronous refusal acquires nothing. */
  start(input: {
    readonly access?: RunEnvironmentAccess
    readonly runId: string
    readonly program: PreparedRunProgram
    readonly skillDocuments?: readonly SkillDocument[]
    readonly resume?: RunResumeRecord
    /** Called once after a successful settlement; its failure never changes the settled Run. */
    readonly onCompleted?: (run: Run, report: ProgramExitReport) => Promise<void>
  }): Promise<Run>
  recoverStoppedScopes(excludeRunIds: readonly string[], signal?: AbortSignal): Promise<{ readonly runIds: readonly string[]; readonly done: Promise<void> }>
  cancel(runId: string, reason: RunCancelReason): Promise<void>
  /** Resolves after the answer is the durable observation of the waiting ask_user call. */
  answer(runId: string, target: QuestionTarget, answer: string): Promise<QuestionAnswer>
  wait(runId: string, signal?: AbortSignal): Promise<Run | undefined>
  getView(runId: string): JsonValue | undefined
}
interface ActiveRun {
  readonly program: PreparedRunProgram
  readonly started: Promise<Run>
  readonly finished: Promise<Run>
  cancel(reason: RunCancelReason): Promise<void>
  answer(target: QuestionTarget, answer: string): Promise<QuestionAnswer>
}
/** One ask_user call of an owned Run. Only this process's owner can accept its answer. */
interface PendingQuestion {
  readonly requestId: string
  answered?: string
  accept(answer: string): void
  readonly saved: Promise<void>
  settle(error?: unknown): void
}
type Observed<T> = { kind: 'value'; value: T } | { kind: 'error'; error: unknown } | { kind: 'cleanup-failed'; value?: T }

/** Observe both promises immediately; a failed done cannot leave us waiting for result forever. */
async function observe<T>(call: OwnedCall<T>): Promise<Observed<T>> {
  let available: { value: T } | undefined
  const result = call.result.then(value => { available = { value }; return { kind: 'value' as const, value } },
    (error: unknown) => ({ kind: 'error' as const, error }))
  const exited = call.done.then(() => true, () => false)
  const early = exited.then(async (ok): Promise<Observed<T>> => ok ? await result : { kind: 'cleanup-failed' })
  const value = await Promise.race([result, early])
  return await exited ? value : { kind: 'cleanup-failed', ...available }
}
function toolFailure(error: unknown): RunFailure {
  if (error instanceof RunFailure) return error
  if (error && typeof error === 'object' && 'category' in error) {
    switch (error.category) {
      case 'timeout': return new RunFailure('tool-timeout')
      case 'cancelled': return new RunFailure('tool-cancelled')
      case 'cleanup-failure': return new RunFailure('tool-cleanup-failure')
      case 'invalid-request': return new RunFailure('invalid-tool-request')
    }
  }
  return new RunFailure('tool-unavailable')
}
function toolObservation(request: ValidatedToolRequest, value: unknown): ToolObservation {
  if (value && typeof value === 'object' && 'name' in value && value.name === request.name && 'result' in value) return value as ToolObservation
  return { name: request.name, result: value as JsonValue }
}

function sameIntent(saved: RunOperationStart, next: RunOperationStart): boolean {
  return saved.kind === next.kind && JSON.stringify(saved.intent) === JSON.stringify(next.intent) &&
    JSON.stringify(saved.steerIds ?? []) === JSON.stringify(next.steerIds ?? [])
}

function toolSnapshot(initialization: NativeInitialization) {
  return initialization.schemaVersion === 3 ? initialization.toolEnvironments : legacyToolEnvironmentSnapshot(initialization)
}

function scopeSnapshot(initialization: NativeInitialization, access: RunEnvironmentAccess | undefined) {
  const snapshot = toolSnapshot(initialization)
  if (!access) return snapshot
  const names = new Set(access.functions.map(route => route.name))
  return { ...snapshot, environments: snapshot.environments.flatMap(environment => {
    const tools = environment.tools.filter(tool => names.has(tool.definition.name))
    return tools.length ? [{ ...environment, tools }] : []
  }) }
}

const sameTarget = (left: ToolScopeTarget, right: ToolScopeTarget) => left.environmentId === right.environmentId && left.targetId === right.targetId

/** Owns Run resource trees and durable operation barriers, without interpreting protocol state. */
export function createRunRuntimeComponent(inputs: RuntimeInputs, binding?: ToolEnvironmentRuntimeBinding,
  bindingSource?: FunctionBindings | ((deps: Readonly<Record<string, unknown>>) => FunctionBindings),
  resolveTargets: RunToolTargets = () => new Map()): Component.Object<void, {
  [sessionRunServiceKey]: SessionRunPort
  [skillsServiceKey]: SkillsPort
  [scriptsServiceKey]?: ScriptsPort
} & Readonly<Record<string, unknown>>> {
  return {
    name: 'harness-run-runtime', inject: [...new Set([sessionRunServiceKey, ...(bindingSource ? [environmentManagerKey, skillsServiceKey, scriptsServiceKey] : []), ...(binding?.inject ?? [])])],
    apply(ctx, _config, deps) {
      const bindings = typeof bindingSource === 'function' ? bindingSource(deps) : bindingSource
      const manager = bindings ? deps[environmentManagerKey] as ExecutionEnvironmentManager : undefined
      const records = deps[sessionRunServiceKey]
      const registry = binding?.bind(deps) ?? createToolEnvironmentCatalog([]).bind([])
      const verifyRoutes = (initialization: NativeInitialization, units: Run['units'], routes: RunEnvironmentAccess['functions']) => {
        if (!bindings) return
        const resolved = bindings.routes(toolSnapshot(initialization).environments, routes.map(route => route.name), resolveTargets(units))
        if (resolved.some((route, index) => environmentToolKey(route.tool) !== environmentToolKey(routes[index]!.grant.tool))) {
          throw new RunFailure('tool-unavailable')
        }
      }
      const restoreTarget = (scope: ToolEnvironmentRun, target: ToolScopeTarget,
        initialization: NativeInitialization, units: Run['units'], access: RunEnvironmentAccess) => {
        const routes = access.functions.filter(route => sameTarget(route.grant.tool, target))
        if (!routes.length) throw new RunFailure('tool-unavailable')
        const selection = toolSnapshot(initialization).environments.find(environment => environment.environmentId === target.environmentId)
        if (selection?.tools.some(tool => tool.targetId !== undefined)) {
          const exact = routes.every(({ name, grant }) => selection.tools.some(tool => {
            const { targetId } = tool
            return targetId === target.targetId && tool.definition.name === name &&
              (tool.workspaceBindingId === undefined || resolveTargets(units).get(targetKey(selection.environmentId, tool.workspaceBindingId)) === targetId) &&
              environmentToolKey(functionKey(selection, targetId, originalToolDescriptor(tool))) === environmentToolKey(grant.tool)
          }))
          if (!exact) throw new RunFailure('tool-unavailable')
        } else verifyRoutes(initialization, units, routes)
        scope.restoreTarget(target)
      }
      const active = new Map<string, ActiveRun>()
      const stoppedRecoveries = new Set<{ readonly controller: AbortController; readonly done: Promise<void> }>()
      const rejected = new Map<string, { program: PreparedRunProgram; finished: Promise<Run> }>()
      const views = new Map<string, JsonValue>()
      const failures: unknown[] = []
      const waitFor = createWaiters<Run | undefined>()
      let accepting = true
      ctx.effect(() => async () => {
        accepting = false
        const owners = [...active.values()]
        const stopped = [...stoppedRecoveries]
        for (const recovery of stopped) recovery.controller.abort()
        await Promise.allSettled(owners.map(owner => owner.cancel('dependency-unavailable')))
        await Promise.allSettled([...owners.map(owner => owner.finished), ...stopped.map(recovery => recovery.done)])
        views.clear()
        if (failures.length === 1) throw failures[0]
        if (failures.length > 1) throw new AggregateError(failures, 'Run Runtime cleanup failed')
      }, 'cancel and join Run resource owners')

      const service: RunRuntimePort = {
        async recoverStoppedScopes(excludeRunIds, signal) {
          if (!manager) return { runIds: [], done: Promise.resolve() }
          const excluded = new Set(excludeRunIds)
          const runIds = (await manager.outstandingTargetScopeRunIds()).filter(id => !excluded.has(id))
          const tasks = runIds.map(runId => {
            const controller = new AbortController()
            const recoverySignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
            const done = (async () => {
              const saved = await records.loadRunResume(runId)
              if (!saved?.access || ['running', 'cancelling'].includes(saved.run.status)) return
              const { access, initialization, run, state } = saved
              const authority = createRunTargetScopeAuthority(manager, access, runId, () => controller.abort())
              const { targets } = await authority.lifecycles()
              if (!accepting || recoverySignal.aborted || !targets.length) return
              const scope = registry.openRun(scopeSnapshot(initialization, access), {
                runId, runOwnerEpoch: state.runOwnerEpoch, signal: recoverySignal, resuming: true, lazyScopes: true,
              })
              for (const target of targets) {
                try { restoreTarget(scope, target, initialization, run.units, access) }
                catch { ctx.logger.warn('Stopped Run tool scope could not be restored', { runId, environmentId: target.environmentId }) }
              }
              try { await scope.cancel() }
              finally {
                const closed = await observe(scope.close((target, proven) => authority.closed(target, proven)))
                if (closed.kind !== 'value') throw new RunFailure('tool-cleanup-failure')
              }
            })()
            const recovery = { controller, done }
            stoppedRecoveries.add(recovery)
            void done.finally(() => stoppedRecoveries.delete(recovery)).catch(() => {})
            return done
          })
          const done = Promise.allSettled(tasks).then(outcomes => {
            const errors = outcomes.flatMap(outcome => outcome.status === 'rejected' ? [outcome.reason] : [])
            if (errors.length === 1) throw errors[0]
            if (errors.length) throw new AggregateError(errors, 'Stopped Run tool scope recovery failed')
          })
          return { runIds, done }
        },
        start({ runId, program, resume, access, onCompleted, skillDocuments = [] }) {
          const existing = active.get(runId) ?? rejected.get(runId)
          if (existing) {
            if (existing.program !== program) throw modelFailure('model-unavailable')
            return 'started' in existing ? existing.started : existing.finished
          }
          if (!accepting) throw modelFailure('dependency-unavailable')
          const controller = new AbortController()
          const managed = new Set<Promise<unknown>>()
          const track = <T>(task: Promise<T>): Promise<T> => {
            managed.add(task)
            void task.finally(() => managed.delete(task)).catch(() => {})
            return task
          }
          const operations = new Map<string, { call: OwnedCall<unknown>; kind: 'model' | 'operation' | 'tool' }>()
          const acceptedTools = new Set<string>()
          const openedTargets = new Set<string>()
          let resolveStarted!: (run: Run) => void, rejectStarted!: (error: unknown) => void
          const started = new Promise<Run>((resolve, reject) => { resolveStarted = resolve; rejectStarted = reject })
          let reason: RunCancelReason | undefined
          let cancellation: Promise<void> | undefined
          let cleanupCategory: RunFailureCategory | undefined
          let stateFailed = false
          const ownerEpoch = resume?.state.runOwnerEpoch ?? 1
          let sequence = 0
          let run: Run | undefined
          let closing: Promise<ProgramExitReport> | undefined
          let environmentRun: ToolEnvironmentRun | undefined
          let environmentCancellation: Promise<void> | undefined
          let scopeExitProven = false
          let originalAccess: RunEnvironmentAccess | undefined
          let authority: ReturnType<typeof createRunTargetScopeAuthority> | undefined
          let legacyAuthority: ReturnType<typeof createRunScopeAuthority> | undefined
          const scope = () => {
            return environmentRun ??= registry.openRun(scopeSnapshot(program.initialization, originalAccess), {
              runId, runOwnerEpoch: ownerEpoch, signal: controller.signal, resuming: resume !== undefined,
              lazyScopes: authority !== undefined && legacyAuthority === undefined,
            })
          }
          const checkTargets = () => {
            if (!manager || !bindings) return
            if (!originalAccess || !run) throw new RunFailure('tool-unavailable')
            validateDeclaredNames(originalAccess, program.initialization.tools)
            verifyRoutes(program.initialization, run.units, originalAccess.functions)
          }
          const routeFor = (name: string) => {
            const route = originalAccess?.functions.find(item => item.name === name)
            if (!route) throw new RunFailure('invalid-tool-request')
            verifyRoutes(program.initialization, run?.units, [route])
            return route
          }
          const skillNames = new Set(skillTools(program.input).map(tool => tool.name))
          const asksUser = questionTools(program.input).length > 0
          const scripted = scriptTools(program.input).length > 0
          // Built-in calls never open an environment scope or consult environment grants.
          const builtin = (name: string) => skillNames.has(name) || asksUser && name === askUserTool.name || scripted && name === scriptTool.name
          const boundTools = program.initialization.schemaVersion === 3 && program.initialization.toolEnvironments.schemaVersion === 3
            ? program.initialization.toolEnvironments.environments.flatMap(environment => environment.tools) : []
          /** The durable intent of one environment or built-in call, whoever asked for it. */
          const toolIntent = (request: ValidatedToolRequest) => {
            const bound = boundTools.find(tool => tool.definition.name === request.name && tool.workspaceBindingId !== undefined)
            return { name: request.name, requestId: request.id, arguments: request.arguments,
              ...(bound?.workspaceBindingId && bound.originalName && bound.targetId ? { workspaceBindingId: bound.workspaceBindingId,
                originalName: bound.originalName, toolId: bound.toolId, targetId: bound.targetId } : {}) }
          }
          /** Before any call of a batch or a program: the Run's routes and grants are still the accepted ones. */
          const checkAccess = async () => {
            if (!manager) return
            checkTargets()
            if (!originalAccess) throw new RunFailure('tool-unavailable')
            assertRunGrants(await manager.get(originalAccess.agentId), originalAccess)
          }
          const questions = new Map<string, PendingQuestion>()
          // Waiting has no side effect, so after a restart the same unobserved question simply waits again.
          const askUser = (request: ValidatedToolRequest, operationId: string): OwnedCall<ToolObservation> => {
            if (controller.signal.aborted) return { result: Promise.reject(new RunFailure('tool-cancelled')), done: Promise.resolve(), cancel() {} }
            // A batch admitted before blank questions were rejected may already have a durable intent.
            validateQuestionText(request.arguments.question)
            let resolve!: (value: ToolObservation) => void, reject!: (error: unknown) => void
            const result = new Promise<ToolObservation>((yes, no) => { resolve = yes; reject = no })
            let settled = false, settleSaved!: (error?: unknown) => void
            const saved = new Promise<void>((yes, no) => {
              settleSaved = error => { if (settled) return; settled = true; if (error === undefined) yes(); else no(error) }
            })
            void saved.catch(() => {})
            const pending: PendingQuestion = { requestId: request.id, saved, settle: settleSaved,
              accept(answer) { pending.answered = answer; resolve({ name: request.name, result: { answer } }) } }
            const stop = () => {
              if (pending.answered !== undefined) return
              reject(new RunFailure('tool-cancelled')); settleSaved(questionError('question-not-pending'))
            }
            controller.signal.addEventListener('abort', stop, { once: true })
            void result.finally(() => controller.signal.removeEventListener('abort', stop)).catch(() => {})
            questions.set(operationId, pending)
            return { result, done: result.then(() => {}, () => {}), cancel: stop }
          }
          // A program reaches the Run's environment tools only. Each of its calls is an operation of its own,
          // registered and observed like a call of the model, under the script call that made it.
          const runScript = (request: ValidatedToolRequest, operationId: string, resuming: boolean): OwnedCall<ToolObservation> => {
            // The outcome of an earlier owner's program is unknown, and running the text again could repeat its calls.
            if (resuming) throw new RunFailure('tool-unavailable')
            const stop = new AbortController(), signal = AbortSignal.any([controller.signal, stop.signal])
            const service = deps[scriptsServiceKey], code = request.arguments.code
            let handle: ScriptRun | undefined, index = 0, broken: { readonly error: unknown } | undefined
            const call = async (name: string, args: JsonValue): Promise<JsonValue> => {
              // After a call failed below its tool, nothing more is registered.
              if (broken) throw broken.error
              let nested: ValidatedToolRequest
              try {
                nested = validateToolBatch([{ id: scriptCallRequestId(request.id, index), name, arguments: args }],
                  program.initialization.tools, originalComputerNames(program.initialization))[0]!
              } catch { throw new ScriptCallRejection(`The arguments do not match the declared parameters of ${name}. The tool was not called.`) }
              // Only a call that passed validation takes a number, so the registered calls of a program are numbered without gaps.
              const position = index++
              try {
                await checkAccess()
                ensureRunning()
                const operation: RunOperationStart = { id: scriptCallOperationId(operationId, position), kind: 'tool', tool: nested,
                  parent: { operationId, requestId: request.id }, intent: toolIntent(nested) }
                acceptedTools.add(operation.id)
                const value = await track(perform<ToolObservation>(operation, again => executeTool(nested, operation.id, again),
                  observed => ({ kind: 'value', tool: observed })))
                // Images stay with the Session's record of the call; a program receives JSON only.
                return toolObservation(nested, value).result
              } catch (error) { broken = { error }; throw error }
            }
            const unavailable = (): ToolObservation => ({ name: request.name, result: scriptFailure('script-engine-failed',
              'The script engine is not available to this conversation right now. Call the tools directly instead.', emptyScriptLogs, []) as JsonValue })
            const result = (async (): Promise<ToolObservation> => {
              if (typeof code !== 'string' || !service) return unavailable()
              const current = await service.identity(signal).catch(() => undefined)
              if (signal.aborted) throw new RunFailure('tool-cancelled')
              // A program of this Run runs on the engine the Run was accepted with, or not at all.
              if (!sameScriptEngine(current, runScripts(program.input)?.engine)) return unavailable()
              try { handle = service.run({ code, tools: program.initialization.tools.map(tool => tool.name), call, signal }) }
              catch { return unavailable() }
              return { name: request.name, result: await handle.result as JsonValue }
            })()
            return { result, cancel() { stop.abort(); handle?.cancel() },
              // The script process has exited; its calls were each joined before the result settled.
              done: result.then(() => {}, () => {}).then(() => handle?.done) }
          }
          const executeTool = (request: ValidatedToolRequest, operationId: string, resuming = false): OwnedCall<ToolObservation> => {
            if (asksUser && request.name === askUserTool.name) return askUser(request, operationId)
            if (scripted && request.name === scriptTool.name) return runScript(request, operationId, resuming)
            if (skillNames.has(request.name)) {
              return executeSkillTool(program.input, skillDocuments, deps[skillsServiceKey], request, resuming, controller.signal)
            }
            if (!manager) return scope().execute(request, operationId, resuming)
            const route = routeFor(request.name)
            return authorizeFunction(manager, originalAccess!, route.grant, runId, operationId, resuming, controller.signal,
              () => scope().execute(request, operationId, resuming, legacyAuthority ? undefined : route.grant.tool))
          }
          const markCleanup = (category: RunFailureCategory) => {
            if (!cleanupCategory) { cleanupCategory = category; failures.push(modelFailure('cleanup-failure')) }
          }
          const cancelCall = (call: OwnedCall<unknown>, kind: RunOperationStart['kind']) => {
            try { call.cancel(reason ?? 'dependency-unavailable') }
            catch { markCleanup(kind === 'tool' ? 'tool-cleanup-failure' : 'cleanup-failure') }
          }
          const stopOperations = () => {
            if (controller.signal.aborted) return
            controller.abort()
            for (const { call, kind } of operations.values()) cancelCall(call, kind)
          }
          const cancelEnvironments = () => {
            const environment = environmentRun
            if (!environment) return Promise.resolve()
            return environmentCancellation ??= Promise.resolve().then(() => environment.cancel())
              .catch(() => { markCleanup('tool-cleanup-failure') })
          }
          const closeProgram = () => {
            if (!closing) closing = Promise.resolve().then(() => program.close()).then(report => {
              if (report.cleanup !== 'completed') markCleanup('cleanup-failure')
              return report
            }, () => {
              markCleanup('cleanup-failure')
              return { cleanup: 'failed' as const, records: [], checkpoint: null }
            })
            return closing
          }
          const ensureRunning = () => {
            if (!accepting || controller.signal.aborted || program.signal.aborted || stateFailed) throw modelFailure('dependency-unavailable')
          }
          const persist = async <T>(work: () => Promise<T>): Promise<T> => {
            try { return await work() } catch (error) { stateFailed = true; stopOperations(); throw error }
          }
          const perform = async <T, S = never>(operation: RunOperationStart, start: (resuming: boolean) => OwnedCall<T>, observeValue: (value: T) => RunOperationObservation,
            onObserved?: (observation: RunOperationObservation) => void, onSkipped?: () => S): Promise<T | S> => {
            ensureRunning()
            const prior = await persist(() => records.getRunOperation(runId, operation.id))
            if (prior?.observation) {
              if (!sameIntent(prior.start, operation)) throw new RunFailure('state-write-failure')
              if (prior.observation.kind === 'value') return (prior.observation.tool ?? prior.observation.result) as T
              if (prior.observation.kind === 'cleanup-failed') { markCleanup(operation.kind === 'tool' ? 'tool-cleanup-failure' : 'cleanup-failure'); throw modelFailure('cleanup-failure') }
              const category = prior.observation.errorCategory
              if (category && ['invalid-tool-request','limit-exceeded','tool-unavailable','computer-worker-upgrade-required','tool-timeout','tool-cancelled','tool-cleanup-failure','state-write-failure'].includes(category)) throw new RunFailure(category as ConstructorParameters<typeof RunFailure>[0])
              throw modelFailure(category as Parameters<typeof modelFailure>[0] ?? 'dependency-unavailable')
            }
            if (operation.tool && !prior && !builtin(operation.tool.name)) {
              if (authority && !legacyAuthority) {
                const target = routeFor(operation.tool.name).grant.tool
                const key = targetKey(target.environmentId, target.targetId)
                if (!openedTargets.has(key)) {
                  const environment = scope()
                  // Computer can reserve resources in the transaction that saves the tool intent.
                  await authority.acquire(target)
                  if (!environment.openTarget(target)) {
                    await authority.closed(target, true)
                    ensureRunning()
                    throw new RunFailure('tool-unavailable')
                  }
                  openedTargets.add(key)
                }
              } else scope()
              ensureRunning()
            }
            let accepted: boolean | 'skipped'
            try { accepted = await records.startOperation(runId, operation, inputs.now(), ownerEpoch) }
            catch (error) {
              const committed = await persist(() => records.getRunOperation(runId, operation.id))
              if (!committed || !sameIntent(committed.start, operation)) { stateFailed = true; stopOperations(); throw error }
              accepted = true
            }
            if (!accepted) throw modelFailure('dependency-unavailable')
            ensureRunning()
            if (accepted === 'skipped') {
              // Session decides only at admission. Never discard an earlier owner's intent or a script's nested call.
              if (!onSkipped || prior || !operation.tool || operation.parent) throw new RunFailure('state-write-failure')
              return onSkipped()
            }
            let call: OwnedCall<T>
            try {
              // No await between this cancellation check and synchronous handle ownership.
              call = start(prior !== undefined)
              operations.set(operation.id, { call, kind: operation.kind })
              // A synchronous provider can revoke its binding while returning the handle.
              if (controller.signal.aborted) cancelCall(call, operation.kind)
            } catch (error) {
              const failure = operation.kind === 'tool' ? toolFailure(error) : normalizeModelFailure(error)
              await persist(() => records.observeOperation(runId, operation.id, { kind: 'error', errorCategory: failure.category }, inputs.now(), ownerEpoch))
              throw failure
            }
            const observing = observe(call)
            if (run) resolveStarted(run)
            const observed = await observing
            operations.delete(operation.id)
            let observation: RunOperationObservation
            if (observed.kind === 'value') observation = observeValue(observed.value)
            else if (observed.kind === 'cleanup-failed') {
              const category = operation.kind === 'tool' ? 'tool-cleanup-failure' : 'cleanup-failure'
              markCleanup(category)
              observation = { kind: 'cleanup-failed', errorCategory: category,
                ...(operation.tool && observed.value !== undefined ? { tool: toolObservation(operation.tool, observed.value) } : {}) }
            } else observation = { kind: 'error', errorCategory: operation.kind === 'tool' ? toolFailure(observed.error).category : normalizeModelFailure(observed.error).category }
            // Actual observations survive cancellation; only new operation admission is closed.
            try { await records.observeOperation(runId, operation.id, observation, inputs.now(), ownerEpoch) }
            catch (error) {
              const committed = await persist(() => records.getRunOperation(runId, operation.id))
              if (JSON.stringify(committed?.observation) !== JSON.stringify(observation)) { stateFailed = true; stopOperations(); throw error }
            }
            onObserved?.(observation)
            if (observed.kind === 'cleanup-failed') throw modelFailure('cleanup-failure')
            if (observed.kind === 'error') throw operation.kind === 'tool' ? toolFailure(observed.error) : normalizeModelFailure(observed.error)
            ensureRunning()
            return observed.value
          }
          let sealed: ProtocolConclusion | undefined
          const host: RunHost = {
            signal: controller.signal,
            async readSteers(conclusion) {
              ensureRunning()
              if (!records.readSteers) return []
              const steers = await persist(() => records.readSteers(runId, ownerEpoch, conclusion))
              if (conclusion && !steers.length) sealed = conclusion
              ensureRunning()
              return steers
            },
            perform<T>(descriptor: OperationDescriptor<T>, start: () => OwnedCall<T>) {
              return track(perform(descriptor, start, value => ({ kind: 'value', ...descriptor.observe(value) })))
            },
            async executeTools(requests, scheduling = 'serial', batchId) {
              if (scheduling !== 'serial') throw new RunFailure('invalid-tool-request')
              const batch = validateToolBatch(requests, withRunTools(program.initialization.tools, program.input), originalComputerNames(program.initialization))
              const output: (ToolObservation | SkippedTool)[] = []
              await checkAccess()
              ensureRunning()
              const ids = batch.map((_request, index) => batchId ? `${runId}:tool:${batchId}:${index}` : inputs.newId())
              if (batchId) await persist(() => records.saveRunResume(runId, ownerEpoch, { batch: { id: batchId, requests: batch, operationIds: ids } }, inputs.now()))
              for (const [index, request] of batch.entries()) {
                const operation: RunOperationStart = { id: ids[index]!, kind: 'tool', tool: request, intent: toolIntent(request) }
                acceptedTools.add(operation.id)
                const skipped: SkippedTool = { name: request.name, skipped: 'steer' }
                let value: ToolObservation | SkippedTool
                // An answer is reported as saved only once it is this call's durable observation.
                try {
                  value = await track(perform<ToolObservation, SkippedTool>(operation, resuming => executeTool(request, operation.id, resuming),
                    value => ({ kind: 'value', tool: value }),
                    observation => questions.get(operation.id)?.settle(observation.kind === 'value' ? undefined : questionError('question-unavailable')),
                    () => skipped))
                } catch (error) { questions.get(operation.id)?.settle(questionError('question-unavailable')); throw error }
                output.push(value === skipped ? skipped : toolObservation(request, value))
              }
              return Object.freeze(output)
            },
            publish(frame) {
              if (!run || controller.signal.aborted) return
              try {
                const payload = structuredClone(frame.payload)
                // Keep at most one bounded snapshot per active Run; it remains a temporary view.
                if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > 1_048_576) return
                views.set(runId, payload)
                ctx.emit(runViewEvent, Object.freeze({ sessionId: run.sessionId, runId, sequence: ++sequence,
                  frame: Object.freeze({ ...frame, payload }) }))
              } catch { /* Display observers cannot fail execution. */ }
            },
          }
          const stateFailure = { kind: 'failed', category: 'state-write-failure', error: 'run state could not be persisted' } as const
          const execute = async (): Promise<RunOutcome> => {
            run = await persist(() => records.getRun(runId))
            if (!run) throw new Error('missing accepted Run')
            const context = await persist(() => records.loadRunContext(runId))
            if (!context) throw new Error('missing accepted Run context')
            try {
              let restoredTargets: readonly ToolScopeTarget[] = []
              if (manager) {
                originalAccess = await persist(() => records.getRunEnvironmentAccess(runId))
                if (originalAccess) authority = createRunTargetScopeAuthority(manager, originalAccess, runId, revoked)
              }
              if (resume) {
                try {
                  const lifecycles = await authority?.lifecycles()
                  if (lifecycles?.legacy && manager && originalAccess) {
                    legacyAuthority = createRunScopeAuthority(manager, originalAccess, runId, revoked,
                      originalAccess.functions.every(({ grant }) => bindings?.recoverable(grant.tool.environmentId)))
                  }
                  if (!authority || legacyAuthority) scope()
                  restoredTargets = lifecycles?.targets ?? []
                  for (const target of restoredTargets) {
                    try {
                      restoreTarget(scope(), target, program.initialization, run.units, originalAccess!)
                      openedTargets.add(targetKey(target.environmentId, target.targetId))
                    }
                    catch { markCleanup('tool-cleanup-failure') }
                  }
                  if (cleanupCategory) throw new RunFailure('tool-cleanup-failure')
                } catch (error) { markCleanup('tool-cleanup-failure'); throw error }
              }
              if (run.status === 'cancelling') { reason ??= 'user-requested'; stopOperations() }
              ensureRunning()
              if (run.contextVersion !== 'native-local-v1' || (!resume && run.protocolBinding?.generationId !== program.binding.generationId) || run.protocolBinding?.protocolId !== program.binding.protocolId ||
                run.modelSnapshot?.schemaVersion !== 3 || JSON.stringify(run.modelSnapshot) !== JSON.stringify(program.modelSnapshot)) throw modelFailure('model-unavailable')
              if (resume?.state.settlement && resume.state.stage === 'settling') return resume.state.settlement
              if (!resume?.state.conclusion) {
                if (manager && !originalAccess) throw modelFailure('dependency-unavailable')
                checkTargets()
                if (legacyAuthority) await legacyAuthority.acquire(true)
                for (const target of restoredTargets) await authority?.adopt(target)
                ensureRunning()
              }
              const conclusion = resume?.state.conclusion && ['cleanup','settling'].includes(resume.state.stage) ? resume.state.conclusion : await program.execute(host)
              if (sealed !== conclusion) await persist(() => records.saveRunResume(runId, ownerEpoch, { stage: 'cleanup', conclusion }, inputs.now()))
              if (conclusion.kind === 'completed' && (typeof conclusion.output !== 'string' || Buffer.byteLength(conclusion.output, 'utf8') > runLimits.finalBytes)) throw new RunFailure('limit-exceeded')
              return conclusion.kind === 'completed'
                ? { kind: 'completed', output: conclusion.output, resultRecordIds: conclusion.resultRecordIds }
                : { kind: 'failed', error: conclusion.error, category: conclusion.category }
            } catch (error) {
              const failure = error instanceof RunFailure || isModelFailure(error) ? error : normalizeModelFailure(error)
              return stateFailed ? stateFailure : { kind: 'failed', category: failure.category, error: failure.message }
            }
          }
          // Only reconcile previously admitted identities. Losing access to the ledger
          // stops reconciliation, but must never prevent this owner's scopes from exiting.
          const reconcileTools = async (environment: ToolEnvironmentRun) => {
            const savedResume = await records.loadRunResumeState(runId)
            const pending = new Set([...acceptedTools, ...(savedResume?.batch?.operationIds ?? [])])
            // An earlier owner's script may have registered calls outside the top-level batch.
            if (scripted) for (const id of [...pending]) {
              if ((await records.getRunOperation(runId, id))?.start.tool?.name !== scriptTool.name) continue
              for (let index = 0; await records.getRunOperation(runId, scriptCallOperationId(id, index)); index++) pending.add(scriptCallOperationId(id, index))
            }
            for (const id of pending) {
              const prior = await records.getRunOperation(runId, id)
              if (stateFailed) return
              if (!prior?.start.tool || prior.observation) continue
              const tool = prior.start.tool
              let observed: Observed<ToolObservation>
              try { observed = await observe(manager || builtin(tool.name) ? executeTool(tool, id, true) : environment.execute(tool, id, true)) }
              catch (error) { observed = { kind: 'error', error } }
              if (observed.kind === 'cleanup-failed') markCleanup('tool-cleanup-failure')
              const fact: RunOperationObservation = observed.kind === 'value' ? { kind: 'value', tool: observed.value }
                : observed.kind === 'cleanup-failed' ? { kind: 'cleanup-failed', errorCategory: 'tool-cleanup-failure', ...(observed.value ? { tool: observed.value } : {}) }
                : { kind: 'error', errorCategory: toolFailure(observed.error).category }
              try { await records.observeOperation(runId, id, fact, inputs.now(), ownerEpoch) }
              catch (error) {
                const saved = await records.getRunOperation(runId, id)
                if (JSON.stringify(saved?.observation) !== JSON.stringify(fact)) throw error
              }
            }
          }
          const closeEnvironment = async (environment: ToolEnvironmentRun) => {
            let cleanup = newEnvironmentCleanup(runId)
            let recorded = false
            try {
              if (!stateFailed) await persist(() => reconcileTools(environment))
              if (!stateFailed) {
                cleanup = await persist(() => resolveEnvironmentCleanup(records, runId, resume !== undefined))
                recorded = await persist(() => records.startOperation(runId, cleanup.start, inputs.now(), ownerEpoch)) === true
              }
            } catch { await cancelEnvironments() }
            const proofs: { readonly target: ToolScopeTarget; readonly proven: boolean }[] = []
            const call = environment.close(authority && !legacyAuthority ? (target, proven) => { proofs.push({ target, proven }) } : undefined)
            const closed = await observe(call)
            if (closed.kind !== 'value') markCleanup('tool-cleanup-failure')
            if (resume && closed.kind === 'value' && !cleanupCategory) await legacyAuthority?.reconcileClose()
            // An acknowledged observation is immutable. A fresh exit failure still
            // fails this settlement even when an old successful receipt is retained.
            if (cleanup.prior?.observation && cleanup.prior.observation.kind !== 'value') markCleanup('tool-cleanup-failure')
            if (recorded && !stateFailed && !cleanup.prior?.observation) {
              try { await persist(() => records.observeOperation(runId, cleanup.start.id, closed.kind === 'value'
                ? { kind: 'value', result: environmentCleanupObservationResult(closed.value, cleanup) }
                : { kind: 'cleanup-failed', errorCategory: 'tool-cleanup-failure', ...(closed.kind === 'cleanup-failed' && closed.value !== undefined ? { result: environmentCleanupObservationResult(closed.value, cleanup) } : {}) }, inputs.now(), ownerEpoch)) }
              catch { /* The final settlement reports a state-write failure. */ }
            }
            // Record partial provider results before retiring the durable target scopes.
            // Each proof stands on its own even when another scope failed to exit.
            if (authority) {
              const releases = await Promise.allSettled(proofs.map(({ target, proven }) => authority!.closed(target, proven)))
              if (releases.some(release => release.status === 'rejected')) markCleanup('tool-cleanup-failure')
            }
          }
          const finish = async (proposed: RunOutcome): Promise<Run> => {
            stopOperations()
            // Some providers need scope-level cancellation to release their calls.
            // Start it before waiting on any individual call's actual-exit barrier.
            const cancellingEnvironments = proposed.kind !== 'completed' || reason ? cancelEnvironments() : Promise.resolve()
            const outstanding = [...operations.values()]
            await Promise.all([cancellingEnvironments, ...outstanding.map(async operation => {
              void operation.call.result.catch(() => {})
              try { await operation.call.done } catch { markCleanup(operation.kind === 'tool' ? 'tool-cleanup-failure' : 'cleanup-failure') }
            })])
            await Promise.allSettled([...managed])
            if (environmentRun) {
              await closeEnvironment(environmentRun).catch(() => { markCleanup('tool-cleanup-failure') })
              environmentRun = undefined
              await environmentCancellation
            }
            await authority?.finishPending().catch(() => { markCleanup('tool-cleanup-failure') })
            const report = await closeProgram()
            scopeExitProven = !cleanupCategory
            const settlement = (): RunOutcome => {
              let outcome: RunOutcome = proposed
              if (cleanupCategory) outcome = { kind: 'cleanup-failed', category: cleanupCategory, error: 'Run resources could not be released' }
              else if (stateFailed) outcome = stateFailure
              else if (reason) outcome = reason === 'dependency-unavailable'
                ? { kind: 'failed', category: 'dependency-unavailable', error: 'model dependency is unavailable' } : { kind: 'cancelled' }
              return !cleanupCategory && !stateFailed && !reason && resume?.state.settlement
                ? resume.state.settlement : { ...outcome, records: report.records, checkpoint: report.checkpoint }
            }
            const settle = async () => {
              // A recovered proposal is immutable. Newly observed cleanup failures may
              // still settle the Run as failed; never rewrite or reuse its old success.
              if (!stateFailed && !resume?.state.settlement) {
                await records.saveRunResume(runId, ownerEpoch, { stage: 'settling', settlement: settlement() }, inputs.now())
              }
              // Cancellation can start while the proposal is being saved. Check it
              // at the last synchronous boundary before admitting the terminal write.
              if (cancellation) await cancellation.catch(() => { stateFailed = true })
              return records.settleRun(runId, settlement(), inputs.now(), ownerEpoch)
            }
            // A lost commit acknowledgement can only retry the idempotent settlement.
            // Never enter resource teardown a second time.
            const settled = await settle().catch(() => { stateFailed = true; return settle() })
            if (settled.status === 'completed' && onCompleted) {
              try { await onCompleted(settled, report) }
              catch { /* Durable history remains available for a cache miss. */ }
            }
            return settled
          }
          const finished = Promise.resolve().then(execute)
            .catch(() => { stateFailed = true; return stateFailure })
            .then(finish)
            .finally(async () => {
              try {
                await closeProgram()
                await legacyAuthority?.closed(!cleanupCategory && scopeExitProven)
              } finally {
                program.signal.removeEventListener('abort', revoked)
                views.delete(runId)
                program.release()
              }
            })
          const entry: ActiveRun = {
            program, started, finished,
            cancel(nextReason) {
              if (!reason || reason === 'dependency-unavailable') reason = nextReason
              stopOperations()
              void cancelEnvironments()
              void closeProgram()
              // Owner shutdown and revocation can arrive together. A later signal
              // must never replace the pending durable cancellation with a no-op.
              if (nextReason !== 'dependency-unavailable' && !cancellation) {
                cancellation = records.requestCancellation(runId, inputs.now()).then(() => {})
                void cancellation.catch(() => { stateFailed = true })
              }
              return cancellation ?? Promise.resolve()
            },
            async answer(target, answer) {
              // Only legacy clients need a lookup. Pin the exact operation across the await, including after recovery.
              const legacy = typeof target === 'string'
              const resolved = legacy ? await records.resolvePendingTool(runId, target) : target
              if (resolved === 'ambiguous') throw questionError('question-ambiguous')
              if (!resolved) throw questionError('question-not-pending')
              const { operationId } = resolved
              const pending = questions.get(operationId)
              if (!pending || controller.signal.aborted || legacy && pending.requestId !== target) throw questionError('question-not-pending')
              // A retry with the same text joins the first answer; another client's different answer loses.
              if (pending.answered === undefined) pending.accept(answer)
              else if (pending.answered !== answer) throw questionError('question-answered')
              await pending.saved
              return Object.freeze({ requestId: pending.requestId, answer, ...(legacy ? {} : { operationId }) })
            },
          }
          const revoked = () => { void entry.cancel('dependency-unavailable').catch(() => {}) }
          active.set(runId, entry)
          program.signal.addEventListener('abort', revoked, { once: true })
          if (program.signal.aborted) revoked()
          void finished.then(resolveStarted, rejectStarted)
          void started.catch(() => {})
          void finished.then(() => { active.delete(runId) }, error => { active.delete(runId); rejected.set(runId, { program, finished }); failures.push(error) })
          return started
        },
        async cancel(runId, reason) {
          const entry = active.get(runId)
          if (entry) return entry.cancel(reason)
          const run = reason === 'dependency-unavailable' ? await records.getRun(runId) : await records.requestCancellation(runId, inputs.now())
          const handedOff = active.get(runId)
          if (handedOff) return handedOff.cancel(reason)
          // Untransferred accepted Runs belong to Run admission; it must close the program first.
          if (run?.status === 'running' || run?.status === 'cancelling') return
        },
        async answer(runId, target, value) {
          const answer = validateQuestionAnswer(value)
          const entry = active.get(runId)
          if (entry) return entry.answer(target, answer)
          if (!await records.getRun(runId)) throw questionError('run-not-found')
          throw questionError('question-not-pending')
        },
        wait: (id, signal) => waitFor(active.get(id)?.finished ?? rejected.get(id)?.finished ?? records.getRun(id), signal),
        getView: id => { const view = views.get(id); return view === undefined ? undefined : structuredClone(view) },
      }
      ctx.provide(runRuntimeServiceKey, service)
    },
  }
}
