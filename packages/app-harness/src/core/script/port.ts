import type { ScriptEngineIdentity } from './domain.js'
import type { ScriptRun, ScriptRunInput } from './engine.js'

export const scriptsServiceKey = 'harness.scripts'

/** Runs restricted programs in script processes owned by this component. No process or thread type crosses this boundary. */
export interface ScriptsPort {
  /**
   * The engine a program would run on, learned once from the script runtime. Undefined when this deployment
   * has no supported independent Node.js, or after the runtime was found to have changed underneath the service.
   */
  identity(signal?: AbortSignal): Promise<ScriptEngineIdentity | undefined>
  /** Ownership of the returned handle is acquired synchronously. Throws when `identity` has not resolved to an engine. */
  run(input: ScriptRunInput): ScriptRun
}
