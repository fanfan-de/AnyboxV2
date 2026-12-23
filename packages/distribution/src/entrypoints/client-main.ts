import type { Context } from '@nya/core'
import { createDirectoryPickerComponent, directoryPickerCapabilityId, directoryPickerCapabilityVersion, directoryPickerServiceKey, directoryPickerSupported } from '@anybox/directory-picker'
import { pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { createClientHost as createApplicationClientHost } from '@anybox/host/client'
import { readApplicationTrustPolicy } from '@anybox/host/package-management/policy'
import type { ApplicationTrustPolicy } from '@anybox/host/package-management/policy'
import type { DirectoryPickerOptions } from '@anybox/directory-picker'
import { harnessClientApplication } from '@anybox/app-harness/client/registration'
import { personalAgentClientApplication } from '@anybox/app-personal-agent'
import type { PersonalAgentClientRuntimeOptions } from '@anybox/app-personal-agent'
import { parsePersonalAgentServerConfig } from '@anybox/app-personal-agent/server-config'
import type { HarnessClientRuntimeOptions } from '@anybox/app-harness/client/runtime'
import type { ApplicationRegistration } from '@anybox/application-api/nya'
import { defaultModelsConfigPath } from '@anybox/app-harness/server-config'
import { modelsConfigStoragePaths } from '@anybox/models/config-paths'
import { describeError } from './error-report.js'
import { installProcessShutdown } from './process-shutdown.js'

/** Keep the desktop launcher's pinned connection and its normal client profile intact. */
export async function cliClientProfile(path: string) {
  if (process.env.ANYBOX_HARNESS_CLI_PAIR !== '1') return
  const { managedLocalPairing } = await import('@anybox/app-harness/cli/managed')
  const { managedHome } = await import('@anybox/app-harness/cli/managed-ipc')
  const profile = path + '.harness-cli'
  return { path: profile, localPairing: managedLocalPairing(profile),
    computer: { directory: join(managedHome(process.env), 'harness.sqlite.computer-worker') } }
}

export interface DefaultClientHostOptions extends HarnessClientRuntimeOptions {
  readonly root?: Context
  readonly applications?: readonly ApplicationRegistration[]
  readonly picker?: DirectoryPickerOptions
  readonly path: string
  readonly port?: number
  readonly transportSecret?: string
  readonly packageDirectory?: string
  readonly packageTrustPolicy?: ApplicationTrustPolicy
  readonly personalAgent?: PersonalAgentClientRuntimeOptions
  readonly personalAgentOnly?: boolean
}

/** The default composition selects applications and the native adapter; each application owns its business services. */
export async function createClientHost(options: DefaultClientHostOptions) {
  const personalAgent = { openEntry: options.openEntry, fetch: options.fetch,
    namespace: options.namespace, ...options.personalAgent,
    computer: options.personalAgent?.computer ?? { directory: `${parsePersonalAgentServerConfig(process.env, options.path).harnessDatabasePath}.computer-worker` } }
  return createApplicationClientHost({ root: options.root, path: options.path, port: options.port, transportSecret: options.transportSecret, packageDirectory: options.packageDirectory, packageTrustPolicy: options.packageTrustPolicy,
    packageRoleConfig: { 'personal-agent': personalAgent },
    providers: [{ id: directoryPickerCapabilityId, version: directoryPickerCapabilityVersion, services: [directoryPickerServiceKey],
      supported: directoryPickerSupported(options.picker?.platform), create: () => createDirectoryPickerComponent(options.picker) }],
    applications: options.applications ?? (options.personalAgentOnly ? [personalAgentClientApplication(personalAgent)] : [
      harnessClientApplication({ localInstanceId: options.localInstanceId, computer: options.computer, namespace: options.namespace, openEntry: options.openEntry, fetch: options.fetch, localPairing: options.localPairing }),
      personalAgentClientApplication(personalAgent),
    ]) })
}

export async function main(args: readonly string[] = process.argv.slice(2)) {
  if (args.length) throw new Error('The client role takes no arguments; configure it with ANYBOX_CLIENT_* and ANYBOX_WEB_PORT')
  const database = process.env.ANYBOX_CLIENT_DATABASE ?? './data/client.sqlite'
  const profile = await cliClientProfile(database)
  const path = profile?.path ?? database
  const legacyModelsPath = process.env.ANYBOX_MODELS_DATABASE?.trim() ?? './data/models.sqlite'
  const forbidden = [process.env.ANYBOX_HARNESS_DATABASE?.trim() ?? './data/harness.sqlite', legacyModelsPath,
    ...modelsConfigStoragePaths(process.env.ANYBOX_MODELS_CONFIG?.trim() ?? defaultModelsConfigPath(legacyModelsPath)),
    process.env.ANYBOX_MODELS_CATALOG_DATABASE?.trim() ?? join(dirname(legacyModelsPath), 'models-catalog.sqlite')]
  if (forbidden.some(other => resolve(other) === resolve(path))) throw new Error('Client and execution databases must be different files')
  const port = Number(process.env.ANYBOX_WEB_PORT ?? 3000)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid client port')
  const host = await createClientHost({ path, port, packageDirectory: process.env.ANYBOX_APPLICATION_DIRECTORY ?? `${path}.applications`,
    packageTrustPolicy: process.env.ANYBOX_APPLICATION_TRUST ? await readApplicationTrustPolicy(process.env.ANYBOX_APPLICATION_TRUST) : undefined,
    namespace: process.env.ANYBOX_CLIENT_NAMESPACE, localInstanceId: profile ? undefined : process.env.ANYBOX_LOCAL_INSTANCE_ID,
    localPairing: profile?.localPairing,
    computer: profile?.computer ?? { directory: process.env.ANYBOX_COMPUTER_WORKER_DIRECTORY ?? `${process.env.ANYBOX_HARNESS_DATABASE ?? './data/harness.sqlite'}.computer-worker` } })
  process.stdout.write(`Anybox Client: ${host.url}\n`)
  process.send?.({ type: 'ready', role: 'client', url: host.url }, () => {})
  installProcessShutdown(host.close, error => { process.stderr.write(`Client shutdown failed: ${describeError(error)}\n`) })
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main().catch(error => {
  if (process.connected) process.disconnect()
  process.exitCode = 1; process.stderr.write(`Client could not start: ${error instanceof Error ? error.message : 'startup failure'}\n`)
})
