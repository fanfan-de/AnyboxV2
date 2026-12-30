import type { ApplicationPackageRuntimeContext } from '@anybox/application-api/node'
import { personalAgentClientApplication } from '../client/registration.js'
import type { PersonalAgentClientRuntimeOptions } from '../client/runtime.js'
import { installedPersonalAgentConfig, parsePersonalAgentServerConfig } from '../server-config.js'

export function createRegistration(context?: ApplicationPackageRuntimeContext, config: PersonalAgentClientRuntimeOptions = {}) {
  const startWorker = context?.phase === 'runtime' ? context.startIndependentWorker : undefined
  const localPairing = context?.services?.agent
  const directory = (localPairing ? installedPersonalAgentConfig(localPairing.dataDirectory) : parsePersonalAgentServerConfig({})).harnessDatabasePath + '.computer-worker'
  return personalAgentClientApplication({ ...config, ...(localPairing ? { localPairing } : {}),
    ...(startWorker ? { computer: { directory, ...config.computer,
      launch: (directory, signal) => startWorker(['serve', directory], signal) } } : {}) })
}
