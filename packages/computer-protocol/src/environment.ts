import { equalToolJson } from '@anybox/tool-api'
import type { JsonValue, ToolCall, ToolDescriptor, ToolEnvironment, ToolEnvironmentDescriptor, ToolEnvironmentResult,
  ToolEnvironmentScope, ToolEnvironmentScopeContext, ToolRequest } from '@anybox/tool-api'

export const computerToolEnvironmentId = 'computer'
export const computerToolEnvironmentVersion = '1.0.0'

export function computerToolTarget(binding: { readonly attachmentId: string; readonly unitId: string; readonly epoch: number }): string {
  return JSON.stringify([binding.attachmentId, binding.unitId, binding.epoch, computerToolEnvironmentVersion])
}

interface ComputerEnvironmentOperationScope {
  execute(operationId: string): ToolCall<ToolEnvironmentResult>
  cancel(): Promise<void>
  close(): ToolCall<JsonValue>
}

interface AcceptedComputerEnvironmentOperation {
  /** The operation ledger owns the descriptor for independently discovered worker tools. */
  readonly tool?: ToolDescriptor
  readonly request: Pick<ToolRequest, 'name' | 'arguments'>
  /** Recorded retired tools can return a historical result without acquiring Computer resources. */
  readonly historicalResult?: () => JsonValue
}

export interface ComputerEnvironmentExecution {
  getAcceptedOperation(scopeId: string, operationId: string): Promise<AcceptedComputerEnvironmentOperation | undefined>
  /** Resolve the original caller binding, including when restoring a scope. */
  openRunScope(context: ToolEnvironmentScopeContext): Promise<ComputerEnvironmentOperationScope | undefined>
  hasRunResources(scopeId: string): Promise<boolean>
}

const unavailable = () => Object.assign(new Error('tool environment unavailable'), { name: 'ToolEnvironmentError', category: 'unavailable' })
const cancelled = () => Object.assign(new Error('tool environment cancelled'), { name: 'ToolEnvironmentError', category: 'cancelled' })

/** Takes synchronous ownership of an asynchronous adapter setup and its eventual underlying call. */
function deferred<T>(start: (cancelled: () => boolean) => Promise<ToolCall<T>>, cleanup = false): ToolCall<T> {
  let reason: string | undefined
  const handle = Promise.resolve().then(() => start(() => reason !== undefined))
  const result = handle.then(call => call.result)
  const done = handle.then(call => call.done, error => { if (cleanup) throw error })
  void result.catch(() => {}); void done.catch(() => {})
  return { result, done, cancel(value) {
    reason ??= value
    void handle.then(call => call.cancel(value), () => {}).catch(() => {})
  } }
}

/** Dispatch only operations already accepted by the owning ledger. No worker catalog is imported here. */
export function bindComputerOperations(descriptor: ToolEnvironmentDescriptor, execution: ComputerEnvironmentExecution,
  historicalTool: (toolId: string) => ToolDescriptor | undefined): ToolEnvironment {
  const openScope = (context: ToolEnvironmentScopeContext): ToolEnvironmentScope => {
    let preparing: Promise<ComputerEnvironmentOperationScope> | undefined
    let cancellation: Promise<void> | undefined, closing: ToolCall<JsonValue> | undefined, stopped = false
    const getScope = () => preparing ??= (async () => {
      const scope = await execution.openRunScope(context)
      if (!scope) throw unavailable()
      return scope
    })()
    return {
      execute(request) {
        if (stopped) throw cancelled()
        return deferred<ToolEnvironmentResult>(async isCancelled => {
          const original = await execution.getAcceptedOperation(context.scopeId, request.operationId)
          const tool = original?.tool ?? historicalTool(request.toolId)
          if (!tool || tool.toolId !== request.toolId || tool.version !== request.version || !original || original.request.name !== tool.definition.name ||
            !equalToolJson(original.request.arguments, request.arguments)) throw unavailable()
          if (original.historicalResult) {
            if (isCancelled() && !request.resuming) throw cancelled()
            return { result: Promise.resolve({ result: original.historicalResult() }), done: Promise.resolve(), cancel() {} }
          }
          const current = await getScope()
          if (isCancelled() && !request.resuming) throw cancelled()
          const owned = current.execute(request.operationId)
          return { result: owned.result.then(value => ({ result: value.result, ...(value.images ? { images: value.images } : {}) })),
            done: owned.done, cancel: reason => owned.cancel(reason) }
        })
      },
      hasResources: () => preparing !== undefined,
      cancel() {
        if (!cancellation) cancellation = (async () => {
          // Cancellation must also reconcile a scope retained by an earlier Runtime.
          if (!preparing && !await execution.hasRunResources(context.scopeId)) return
          await (await getScope()).cancel()
        })()
        return cancellation
      },
      close() {
        if (closing) return closing
        stopped = true
        closing = deferred<JsonValue>(async () => {
          if (!preparing && !await execution.hasRunResources(context.scopeId)) return { result: Promise.resolve({ processes: [] }), done: Promise.resolve(), cancel() {} }
          await cancellation
          return (await getScope()).close()
        }, true)
        return closing
      },
    }
  }
  return { ...descriptor, openScope, restoreScope: openScope }
}
