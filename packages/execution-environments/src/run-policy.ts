import { pruneDependencies } from './catalog.js'
import { isDeepStrictEqual } from 'node:util'
import type { ToolDefinition } from '@anybox/tool-api'
import type { StorageReader } from '@anybox/storage-sqlite/port'
import type { EnvironmentWork, ExecutionEnvironmentManager } from './index.js'
import { environmentError, targetKey } from './contracts.js'
import type { AgentGrants, EnvironmentTool } from './contracts.js'
import { resolveRunAccess, runGrants, validateDeclaredNames } from './bindings.js'
import type { FunctionBindings, RunEnvironmentAccess } from './bindings.js'
import type { ToolEnvironmentSnapshot } from './snapshot.js'

interface DeclaredTools {
  readonly tools: readonly ToolDefinition[]
}

/** The app decodes its own history and supplies any prerequisites of its tool contracts. */
export function createToolAccessPlanner<I extends DeclaredTools>(snapshotFor: (initialization: I) => ToolEnvironmentSnapshot,
  prerequisites: (tool: EnvironmentTool) => readonly string[]) {
  return (bindings: FunctionBindings, grants: AgentGrants, initialization: I, contextualTargets: ReadonlyMap<string, string> | undefined,
    search: EnvironmentTool | undefined, fixed: boolean, supports: (tool: EnvironmentTool) => boolean = () => true, reader?: StorageReader) => {
    const snapshot = snapshotFor(initialization)
    const definitions = new Map(snapshot.environments.flatMap(environment => environment.tools.map(tool => [tool.definition.name, tool.definition] as const)))
    const names = initialization.tools.map(tool => tool.name)
    if (initialization.tools.some(tool => !isDeepStrictEqual(tool, definitions.get(tool.name)))) throw environmentError('environment-authorization-changed', 409)
    const routes = bindings.routes(snapshot.environments, names, contextualTargets, reader).filter(route => supports(route.tool))
    const resolved = resolveRunAccess(grants, routes, search)
    // Resolve prerequisites from the same directory read as the tool binding. Only legacy routes use the app fallback.
    const dependencies = new Map(routes.map(route => [route.name, route.dependencies ?? prerequisites(route.tool)]))
    const groups = new Map<string, { ids: Set<string>; dependencies: Map<string, readonly string[]> }>()
    for (const { name, grant: { tool } } of resolved.functions) {
      const key = targetKey(tool.environmentId, tool.targetId)
      const group = groups.get(key) ?? { ids: new Set<string>(), dependencies: new Map<string, readonly string[]>() }
      group.ids.add(tool.toolId)
      group.dependencies.set(tool.toolId, dependencies.get(name)!)
      groups.set(key, group)
    }
    for (const group of groups.values()) pruneDependencies(group.ids, id => group.dependencies.get(id)!)
    const functions = resolved.functions.filter(({ grant: { tool } }) => groups.get(targetKey(tool.environmentId, tool.targetId))!.ids.has(tool.toolId))
    const selected = new Set(functions.map(route => route.name))
    const tools = initialization.tools.filter(tool => selected.has(tool.name))
    if (fixed && tools.length !== names.length) throw environmentError('environment-authorization-changed', 409)
    return { access: { ...resolved, functions }, initialization: tools.length === names.length ? initialization : Object.freeze({ ...initialization, tools }) }
  }
}

/** Models consumes the frozen declarations structurally. Provider-specific encoding stays in the protocol driver. */
export function managedModelTools(manager: ExecutionEnvironmentManager, runId: string, access: RunEnvironmentAccess,
  initialization: DeclaredTools, checkTargets?: () => void) {
  validateDeclaredNames(access, initialization.tools)
  const grants = runGrants(access)
  return {
    functions: initialization.tools,
    bindingId: JSON.stringify(grants),
    ...(access.search ? { hostedSearchTarget: access.search.tool.targetId } : {}),
    runSend<T>(exchangeId: string, start: (signal: AbortSignal) => EnvironmentWork<T>, signal: AbortSignal) {
      return manager.runModel(access.agentId, grants, JSON.stringify([runId, 'model', exchangeId]), admitted => {
        // This callback precedes transport ownership, so a rejected target check has a proven exit.
        try { checkTargets?.() } catch (error) { return { result: Promise.reject(error), done: Promise.resolve() } }
        return start(admitted)
      }, signal)
    },
  }
}
