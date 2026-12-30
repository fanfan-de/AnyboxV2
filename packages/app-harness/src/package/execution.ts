import { harnessServerApplication } from '../registration.js'
import { installedHarnessConfig, parseHarnessServerConfig } from '../server-config.js'
import type { ApplicationPackageRuntimeContext } from '@anybox/application-api/node'
import type { HarnessServerConfig } from '../server-config.js'

export { setupServer } from './server-setup.js'

/** Defaults are deterministic construction data; preparation never reads the environment. */
export function createRegistration(context?: ApplicationPackageRuntimeContext, config: HarnessServerConfig = context?.dataDirectory ? installedHarnessConfig(context.dataDirectory) : parseHarnessServerConfig({})) {
  const startWorker = context?.phase === 'runtime' ? context.startIndependentWorker : undefined
  return harnessServerApplication(config, startWorker ? { localWorkerLaunch: (directory, signal) => startWorker(['serve', directory], signal) } : {})
}
