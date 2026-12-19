import { mkdir } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { desktopPaths } from '../desktop/paths.js'
import type { DesktopWorkerStart } from '../desktop/paths.js'
import { runDesktopWorker } from '@anybox/host/desktop/worker-runtime'
import type { DesktopRpc, DesktopRoleHost } from '@anybox/host/desktop/worker-runtime'
import { cliClientProfile, createClientHost } from './client-main.js'
import { readApplicationTrustPolicy } from '@anybox/host/package-management/policy'
import { connectionsServiceKey } from '@anybox/app-harness/client/connections'
import type { ConnectionsPort } from '@anybox/app-harness/client/connections'
import { connectionsServiceKey as personalConnectionsServiceKey } from '@anybox/app-personal-agent/client/connections'
import type { ConnectionsPort as PersonalConnectionsPort } from '@anybox/app-personal-agent/client/connections'

export async function startDesktopClient(options: DesktopWorkerStart, rpc: DesktopRpc): Promise<DesktopRoleHost> {
  const paths = desktopPaths(options.userData)
  await mkdir(paths.data, { recursive: true })
  const profile = options.namespace.startsWith('anybox.desktop.smoke.') ? undefined : await cliClientProfile(paths.client)
  const host = await createClientHost({ path: profile?.path ?? paths.client, packageDirectory: paths.applications, port: 0, namespace: `${options.namespace}.client`, transportSecret: options.transportSecret,
    personalAgent: { computer: { directory: `${paths.personalAgentExecution}.computer-worker` }, localPairing: {
      getLocal: signal => rpc.call('local.get', undefined, signal),
      start: signal => rpc.call<void>('local.start', undefined, signal),
      issue: signal => rpc.call('local.issue', { appId: 'personal-agent' }, signal),
      reconcile: (token, signal) => rpc.call('local.reconcile', { appId: 'personal-agent', token }, signal),
    } },
    packageTrustPolicy: process.env.ANYBOX_APPLICATION_TRUST ? await readApplicationTrustPolicy(process.env.ANYBOX_APPLICATION_TRUST) : undefined,
    computer: profile?.computer ?? { directory: `${paths.harness}.computer-worker` },
    localPairing: profile?.localPairing ?? { getLocal: signal => rpc.call('local.get', undefined, signal),
      start: signal => rpc.call<void>('local.start', undefined, signal),
      issue: signal => rpc.call('local.issue', { appId: 'agent' }, signal),
      reconcile: (token, signal) => rpc.call('local.reconcile', { appId: 'agent', token }, signal) },
    picker: { runDialog: signal => rpc.call('directory.pick', undefined, signal) } })
  if (profile) rpc.handle('startSharedHarness', async (_value, signal) => {
    const connections = host.root.get<ConnectionsPort>(connectionsServiceKey)
    if (!connections) return profile.localPairing.start!(signal)
    const result = await connections.retryLocal(signal)
    if (result.state !== 'ready') throw new Error('Shared Harness is unavailable')
  })
  rpc.handle('retryLocal', async (_value, signal) => {
    const results = await Promise.all([
      profile ? undefined : host.root.get<ConnectionsPort>(connectionsServiceKey)?.retryLocal(signal),
      host.root.get<PersonalConnectionsPort>(personalConnectionsServiceKey)?.retryLocal(signal),
    ])
    return results.find(result => result !== undefined)
  })
  return { ready: { url: host.url }, prepareClose: host.prepareClose, close: host.close }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) runDesktopWorker('client', startDesktopClient, async keyring => (await import('../desktop/native-smoke.js')).nativeDesktopSmoke(keyring))
