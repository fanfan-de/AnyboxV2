import type { ApplicationPackageRuntimeContext } from '@anybox/application-api/node'
import { personalAgentServerApplication } from '../registration.js'
import { installedPersonalAgentConfig, parsePersonalAgentServerConfig } from '../server-config.js'
import type { HarnessServerConfig } from '../server-config.js'

export function createRegistration(context?: ApplicationPackageRuntimeContext, config: HarnessServerConfig = context?.dataDirectory ? installedPersonalAgentConfig(context.dataDirectory) : parsePersonalAgentServerConfig({})) {
  const startWorker = context?.phase === 'runtime' ? context.startIndependentWorker : undefined
  return personalAgentServerApplication(config, startWorker ? { localWorkerLaunch: (directory, signal) => startWorker(['serve', directory], signal) } : {})
}
