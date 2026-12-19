import { validateToolArguments, validateToolDescriptors, validateToolResult } from './index.js'
import type { JsonValue, ToolCall, ToolDescriptor, ToolEnvironmentResult } from './index.js'

/** All identifiers are opaque. Only the worker supplies the fixed directory. */
export interface NativeComputerInput {
  readonly arguments: Readonly<Record<string, JsonValue>>
  readonly operationId: string
  readonly runId: string
  readonly sessionId: string
  readonly workspacePath: string
  readonly signal: AbortSignal
}

/** Pure declaration suitable for publishing to another Computer client. */
export interface NativeComputerTool extends ToolDescriptor {
  readonly dependencies?: readonly string[]
  readonly shell?: 'bash' | 'pwsh'
}

/** Trusted, worker-local implementation. Each call owns all its resources through done. */
export interface ComputerWorkerTool extends NativeComputerTool {
  execute(input: NativeComputerInput): ToolCall<ToolEnvironmentResult>
}

// Third-party exceptions can contain credentials or other private implementation details.
function executionError(error: unknown, cancelled: boolean) {
  const category = error instanceof Error && 'category' in error ? error.category : undefined
  const allowed = category === 'timeout' || category === 'invalid-request' || category === 'cancelled' || category === 'cleanup-failure'
  return Object.assign(new Error('Computer tool execution failed'), {
    category: allowed ? category : cancelled ? 'cancelled' : 'unavailable',
  })
}

/** Capture one boot's declarations and handlers separately. The wire only sees the former. */
export function createNativeComputerTools(tools: readonly ComputerWorkerTool[]) {
  validateToolDescriptors(tools)
  const handlers = new Map<string, ComputerWorkerTool['execute']>()
  const descriptors = tools.map(tool => {
    if (typeof tool.execute !== 'function') throw new TypeError('missing Computer tool execution handler')
    const { toolId, version, definition, dependencies, shell } = tool
    handlers.set(definition.name, tool.execute.bind(tool))
    return structuredClone({ toolId, version, definition,
      ...(dependencies !== undefined ? { dependencies } : {}), ...(shell !== undefined ? { shell } : {}) })
  })
  const definitions = new Map(descriptors.map(({ definition }) => [definition.name, definition]))
  return {
    descriptors: structuredClone(descriptors),
    has: (name: string) => handlers.has(name),
    execute(name: string, input: NativeComputerInput): ToolCall<ToolEnvironmentResult> {
      const run = handlers.get(name), definition = definitions.get(name)
      if (!run || !definition) throw new TypeError('unknown Computer tool')
      const args = validateToolArguments(definition, input.arguments)
      input.signal.throwIfAborted()
      const controller = new AbortController()
      const signal = AbortSignal.any([input.signal, controller.signal])
      let call: ToolCall<ToolEnvironmentResult>
      try { call = run({ ...input, signal, arguments: structuredClone(args) }) }
      catch (error) { throw executionError(error, signal.aborted) }
      if (typeof call?.done?.then !== 'function' || typeof call?.result?.then !== 'function' || typeof call?.cancel !== 'function') {
        controller.abort('invalid-tool-call')
        try { call?.cancel?.('invalid-tool-call') } catch { /* The scope is already marked uncertain below. */ }
        void Promise.resolve(call).catch(() => {})
        void Promise.resolve(call?.result).catch(() => {})
        const failure = Object.assign(new Error('Invalid Computer tool handle'), { category: 'cleanup-failure' })
        const failed = (): never => { throw failure }
        return { result: Promise.reject(failure), done: Promise.resolve(call?.done).then(failed, failed), cancel() {} }
      }
      let cancelFailed = false
      const cancel = (reason: string) => {
        if (controller.signal.aborted) return
        controller.abort(reason)
        try { call.cancel(reason) } catch { cancelFailed = true }
      }
      const result = call.result.then(value => {
        const observed = { result: value.result, ...(value.images ? { images: value.images } : {}) }
        validateToolResult(observed)
        return structuredClone(observed)
      }).catch(error => {
        const failure = executionError(error, signal.aborted)
        cancel('tool-failed')
        throw failure
      })
      const done = call.done.then(() => { if (cancelFailed) throw new Error('Computer tool cancellation failed') })
      return { result, done, cancel }
    },
  }
}
