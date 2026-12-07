import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { probeClaude } from './claude-probe.mjs'
import { probeCodex } from './codex-probe.mjs'

const help = `Usage: npm run coding-workbench:probe -- [options]
  --provider claude|codex|all   Default: all
  --protocol                  Start native control protocols without sending model input
  --live                      Explicitly start isolated native processes and model probes
  --claude PATH               Absolute native Claude executable override
  --codex PATH                Absolute Codex executable override
  --claude-config PATH        Dedicated test CLAUDE_CONFIG_DIR (never the default profile)
  --codex-config PATH         Dedicated test CODEX_HOME (never the default profile)
  --claude-model ID           Optional model for Claude live checks
  --codex-model ID            Optional model for Codex live checks
  --timeout-ms NUMBER         Per native operation, default 30000 (100..300000)
With neither mode flag, only package metadata and executable existence are read.
--protocol uses fresh temporary profiles; it cannot combine with --live, config or model options.
Native modes create disposable sibling project/config directories; no credentials are copied.
Exit: 0 selected scope passed, 1 failed check, 2 incomplete scope. P0 remains incomplete.
JSON goes to stdout; protocol success does not imply authenticated model acceptance.
`

export function parseProbeArguments(args) {
  const options = { live: false, provider: 'all', timeoutMs: 30_000 }
  const values = { '--provider': 'provider', '--claude': 'claude', '--codex': 'codex',
    '--claude-config': 'claudeConfig', '--codex-config': 'codexConfig',
    '--claude-model': 'claudeModel', '--codex-model': 'codexModel', '--timeout-ms': 'timeoutMs' }
  const seen = new Set()
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (seen.has(argument)) throw new Error('duplicate-option')
    seen.add(argument)
    if (argument === '--help') { options.help = true; continue }
    if (argument === '--protocol') { options.protocolOnly = true; continue }
    if (argument === '--live') { options.live = true; continue }
    const key = values[argument], value = args[++index]
    if (!key || !value || value.startsWith('--')) throw new Error('invalid-option')
    options[key] = key === 'timeoutMs' ? Number(value) : value
  }
  if (!['all', 'claude', 'codex'].includes(options.provider)) throw new Error('invalid-provider')
  if (options.protocolOnly && (options.live || options.claudeConfig || options.codexConfig || options.claudeModel || options.codexModel)) throw new Error('conflicting-protocol-options')
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 100 || options.timeoutMs > 300_000) throw new Error('invalid-timeout')
  for (const key of ['claude', 'codex', 'claudeConfig', 'codexConfig']) {
    if (options[key] !== undefined && !isAbsolute(options[key])) throw new Error('absolute-path-required')
  }
  return options
}

export function evaluateProbeScope(report) {
  if (report.error || report.providers.some(provider => provider.cleanup.state === 'unknown' ||
      provider.checks.some(check => check.status === 'failed'))) return 'failed'
  if (report.cancelled || report.providers.length !== report.requestedProviders.length ||
      report.requestedProviders.some(provider => !report.providers.some(result => result.provider === provider))) return 'incomplete'
  if (report.mode === 'inspect') return report.providers.every(provider => provider.executable.available &&
    (provider.provider !== 'claude' || provider.sdkVersion)) ? 'passed' : 'incomplete'
  if (report.mode !== 'protocol') return 'incomplete'
  return report.providers.every(provider => {
    const required = ['initialize', 'model-input-not-sent', 'process-exit',
      ...(provider.provider === 'codex' ? ['thread-scope', 'thread-read'] : [])]
    return provider.cleanup.state === 'exited' && required.every(name =>
      provider.checks.some(check => check.name === name && check.status === 'passed'))
  }) ? 'passed' : 'incomplete'
}

export const probeExitCode = report => report.scopeStatus === 'failed' ? 1 : report.scopeStatus === 'passed' ? 0 : 2

export async function runProbes(options, { signal, probeImplementations } = {}) {
  const providers = options.provider === 'all' ? ['claude', 'codex'] : [options.provider]
  const report = { schemaVersion: 1, mode: options.protocolOnly ? 'protocol' : options.live ? 'live' : 'inspect',
    evidenceSource: probeImplementations ? 'controlled' : 'installed-tools', requestedProviders: providers,
    platform: process.platform, arch: process.arch, node: process.version,
    p0Status: 'incomplete', providers: [],
    remainingGates: ['authenticated-completion-resume-approvals', 'approval-allow-and-question', 'background-work-ownership', 'startup-cancellation',
      'crash-and-exclusive-native-session-ownership'],
  }
  let root, retain = false
  try {
    if (options.live || options.protocolOnly) root = await realpath(await mkdtemp(join(tmpdir(), 'anybox-workbench-p0-')))
    for (const provider of providers) {
      if (signal?.aborted) break
      let cwd, configDirectory
      if (root) {
        cwd = join(root, `${provider}-project`)
        configDirectory = options[`${provider}Config`] ?? join(root, `${provider}-config`)
        await mkdir(cwd, { mode: 0o700 })
        if (!options[`${provider}Config`]) await mkdir(configDirectory, { mode: 0o700 })
      }
      const probe = probeImplementations ? probeImplementations[provider] : provider === 'claude' ? probeClaude : probeCodex
      const result = await probe({ live: options.live, protocolOnly: options.protocolOnly, cwd, configDirectory, signal,
        executable: options[provider], model: options[`${provider}Model`], timeoutMs: options.timeoutMs })
      report.providers.push(result)
      if (result.cleanup.state === 'unknown') { retain = true; break }
      if (signal?.aborted) break
    }
  } catch {
    // Unexpected probe errors have unknown ownership. Never erase potentially live native state.
    retain = true
    report.error = 'probe-failed'
  } finally {
    if (root) {
      if (retain) report.retainedDirectory = root
      else {
        try { await rm(root, { recursive: true, force: true }); report.temporaryDataRemoved = true }
        catch { report.retainedDirectory = root; report.error = 'temporary-cleanup-failed' }
      }
    }
  }
  if (signal?.aborted) report.cancelled = true
  report.scopeStatus = evaluateProbeScope(report)
  return report
}

async function main() {
  let options
  try { options = parseProbeArguments(process.argv.slice(2)) }
  catch { process.stderr.write('Invalid probe options. Use --help.\n'); process.exitCode = 1; return }
  if (options.help) { process.stdout.write(help); return }
  const abort = new AbortController(), cancel = () => abort.abort()
  process.on('SIGINT', cancel); process.on('SIGTERM', cancel)
  try {
    const report = await runProbes(options, { signal: abort.signal })
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
    process.exitCode = probeExitCode(report)
  } finally { process.off('SIGINT', cancel); process.off('SIGTERM', cancel) }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
