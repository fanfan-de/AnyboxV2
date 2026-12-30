import { installedHarnessConfig } from '../server-config.js'
import { harnessClientApplication } from '../client/registration.js'
import type { ApplicationPackageRuntimeContext } from '@anybox/application-api/node'
import type { HarnessClientRuntimeOptions } from '../client/runtime.js'

/** Pure package preparation; application resources belong to the later runtime. */
export function createRegistration(context?: ApplicationPackageRuntimeContext, config: HarnessClientRuntimeOptions = {}) {
  const startWorker = context?.phase === 'runtime' ? context.startIndependentWorker : undefined
  const localPairing = context?.services?.agent
  const directory = localPairing ? installedHarnessConfig(localPairing.dataDirectory).harnessDatabasePath + '.computer-worker' : './data/harness.sqlite.computer-worker'
  return harnessClientApplication({ ...config, ...(localPairing ? { localPairing } : {}),
    ...(startWorker ? { computer: { directory, ...config.computer,
      launch: (directory, signal) => startWorker(['serve', directory], signal) } } : {}) })
}
