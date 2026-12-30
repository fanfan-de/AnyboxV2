#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { cliExit, cliFailure, registerApplicationClis } from '@anybox/application-api/cli'
import type { ApplicationCliRegistration } from '@anybox/application-api/cli'
import { runNodeCli } from '@anybox/application-api/cli-node'
import { harnessCliRegistration } from '@anybox/app-harness/cli/registration'

const usage = `Usage: anybox <role> [arguments]
  host [command]                 Run the application host or manage its installed packages
  migrate-desktop                Prepare the original desktop profile for installed applications
  client                         Start only the client service
  harness-server [serve]         Start only the harness server
  harness-server init [name]     Initialize server access
  computer-worker <directory>    Start only the Computer worker
  computer-worker <command> ...  serve/start/status/attach/permissions/revoke/stop
Use --help after a role to show this help without starting services.
`

const migrationUsage = `Usage: anybox migrate-desktop --user-data <folder> --profile development|packaged
       --trust <policy> --harness <archive> --personal-agent <archive>

Stop the original desktop first. Verify both signed packages and retain the existing
profile. Apply the pending versions through the managed Host after migration.
`

export const legacyRoles = ['client', 'harness-server', 'computer-worker'] as const
/** Explicit composition only. Installed package CLI discovery requires durable usage ownership. */
export const applicationClis = registerApplicationClis([harnessCliRegistration], [...legacyRoles, 'host', 'migrate-desktop'])
const roleMetadata: readonly ApplicationCliRegistration[] = [...legacyRoles, 'host', 'migrate-desktop'].map(name => ({ contractVersion: 1, appId: `anybox-role-${name}`,
  command: { name, description: `Run anybox ${name} --help` },
  load: async () => ({ async execute() { throw cliFailure('invalid-arguments', 'Place the command first, followed by its arguments', cliExit.usage) } }),
}))

async function migrate(args: readonly string[]) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { process.stdout.write(migrationUsage); return }
  const keys = ['--user-data', '--profile', '--trust', '--harness', '--personal-agent']
  const params = new Map<string, string>()
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]!, value = args[i + 1]
    if (!keys.includes(name) || params.has(name) || !value?.trim() || value.startsWith('--')) throw new Error(migrationUsage)
    params.set(name, value)
  }
  const profile = params.get('--profile')
  if (params.size !== keys.length || profile !== 'development' && profile !== 'packaged') throw new Error(migrationUsage)
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.on('SIGINT', stop); process.on('SIGTERM', stop)
  try {
    const { migrateDesktopApplications } = await import('../desktop/migration.js')
    const result = await migrateDesktopApplications({ profile, userData: params.get('--user-data')!, trustPolicyPath: params.get('--trust')!,
      archives: { agent: params.get('--harness')!, 'personal-agent': params.get('--personal-agent')! }, signal: controller.signal })
    process.stdout.write(JSON.stringify(result) + '\n')
  } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop) }
}

/** Select a role before importing its runtime or any native dependencies. */
export async function main(args: readonly string[] = process.argv.slice(2)): Promise<void> {
  const [role, ...rest] = args
  if (role === 'host') return (await import('@anybox/host/main')).main(rest)
  if (role === 'migrate-desktop') return migrate(rest)
  if (!legacyRoles.includes(role as typeof legacyRoles[number])) {
    const version = (createRequire(import.meta.url)('../../package.json') as { version: string }).version
    process.exitCode = await runNodeCli(args, [...roleMetadata, ...applicationClis], { version, description: `Anybox application CLI.\n\nLegacy roles:\n${usage}` })
    return
  }
  if (role !== 'computer-worker' && rest.length === 1 && ['--help', '-h'].includes(rest[0]!)) { process.stdout.write(usage); return }
  switch (role) {
    case 'client': return (await import('./client-main.js')).main(rest)
    case 'harness-server': return (await import('./harness-server-main.js')).main(rest)
    case 'computer-worker': return (await import('./computer-worker-main.js')).main(rest)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) void main().catch(error => {
  if (process.connected) process.disconnect()
  process.exitCode = 1
  process.stderr.write(`Anybox could not start: ${error instanceof Error ? error.message : 'startup failure'}\n`)
})
