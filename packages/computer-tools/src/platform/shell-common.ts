import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

export interface ShellRuntimeOptions { readonly runtimeDirectory?: string; readonly bashExecutable?: string; readonly powershellExecutable?: string }
export interface ShellInput { readonly command: string; readonly shell?: string; readonly login?: boolean; readonly bash?: boolean }
export interface ShellCommand { readonly executable: string; readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv; readonly windowsVerbatimArguments?: boolean }

export interface NativePlatform {
  readonly supervisor: { readonly filename: string; readonly access: number; readonly detached: boolean }
  bashExecutable(options?: ShellRuntimeOptions): string
  powershellExecutable(options?: ShellRuntimeOptions): string
  availableBash(options?: ShellRuntimeOptions): string | undefined
  availablePowerShell(options?: ShellRuntimeOptions): string | undefined
  prepareShellCommand(input: ShellInput, options?: ShellRuntimeOptions): ShellCommand
  toolEnvironment(): NodeJS.ProcessEnv
}

export function firstFile(paths: readonly (string | undefined)[]): string | undefined {
  return paths.find((path): path is string => {
    if (!path) return false
    try {
      accessSync(path, constants.X_OK)
      return statSync(path).isFile()
    } catch { return false }
  })
}
export function fromPath(name: string, path = process.env.PATH): string | undefined {
  const paths = (path ?? '').split(delimiter).filter(Boolean)
  return firstFile(paths.map(path => join(path, name)))
}
export function configured(name: 'ANYBOX_BASH' | 'ANYBOX_POWERSHELL'): string | undefined {
  const value = process.env[name]
  if (value === undefined) return undefined
  if (!isAbsolute(value) || !existsSync(value)) throw new Error(`${name} must name an installed shell by absolute path`)
  return value
}

/** Deliberately excludes provider credentials and application configuration. */
export function baseEnvironment(read: (name: string) => string | undefined = name => process.env[name]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TEMP', 'TMP']) {
    const value = read(name)
    if (value !== undefined) env[name] = value
  }
  env.LANG ??= 'C.UTF-8'
  return env
}

/** Encode the script separately from argv so stdin remains available to the program. */
export function shellCommand(executable: string, kind: string, input: ShellInput, env: NodeJS.ProcessEnv): ShellCommand {
  if (kind === 'pwsh' || kind === 'powershell') {
    const script = '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding;\n' + input.command
    return { executable, args: ['-NoLogo', '-NonInteractive', '-OutputFormat', 'Text', ...(input.login === true ? [] : ['-NoProfile']), '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], env }
  }
  if (!['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(kind)) throw new Error('Unsupported shell')
  return { executable, args: [input.login === false ? '-c' : '-lc', input.command], env }
}
