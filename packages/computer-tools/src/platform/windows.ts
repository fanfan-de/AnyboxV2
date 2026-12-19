import { execFileSync } from 'node:child_process'
import { constants } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { baseEnvironment, configured, firstFile, fromPath as findExecutable, shellCommand, type NativePlatform, type ShellRuntimeOptions } from './shell-common.js'

const systemLauncher = /[\\/]windows[\\/](?:system32|sysnative)[\\/]/i
const fromPath = (name: string) => findExecutable(name, process.env.PATH ?? process.env.Path)

/** Never select Windows' bash.exe/wsl.exe launcher for a native Bash contract. */
function bashExecutable(options: ShellRuntimeOptions = {}): string {
  const explicit = options.bashExecutable ?? configured('ANYBOX_BASH')
  if (explicit) {
    if (systemLauncher.test(explicit)) throw new Error('WSL is not a native Bash runtime')
    return explicit
  }
  const git = fromPath('git.exe'), runtime = options.runtimeDirectory
  const found = firstFile([
    runtime && join(runtime, 'bash/bin/bash.exe'),
    git && resolve(dirname(git), '../bin/bash.exe'),
    git && resolve(dirname(git), '../../bin/bash.exe'),
    process.env.ProgramFiles && join(process.env.ProgramFiles, 'Git/bin/bash.exe'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs/Git/bin/bash.exe'),
  ])
  if (!found) throw new Error('Native Bash is unavailable; install the complete Anybox runtime or configure ANYBOX_BASH')
  return found
}
function powershellExecutable(options: ShellRuntimeOptions = {}): string {
  const runtime = options.runtimeDirectory
  const found = options.powershellExecutable ?? configured('ANYBOX_POWERSHELL') ?? firstFile([
    runtime && join(runtime, 'powershell/pwsh.exe'), fromPath('pwsh.exe'),
    process.env.ProgramFiles && join(process.env.ProgramFiles, 'PowerShell/7/pwsh.exe'),
  ])
  if (!found) throw new Error('PowerShell 7 is unavailable; install the complete Anybox runtime or configure ANYBOX_POWERSHELL')
  return found
}
function toolEnvironment(): NodeJS.ProcessEnv {
  const keys = Object.keys(process.env)
  function read(name: string) {
    const key = keys.find(key => key.toLowerCase() === name.toLowerCase())
    return key === undefined ? undefined : process.env[key]
  }
  const env = baseEnvironment(read)
  for (const name of ['SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']) {
    const value = read(name)
    if (value !== undefined) env[name] = value
  }
  env.PATH ??= ''
  env.HOME ??= env.USERPROFILE ?? ''
  return env
}

export const native: NativePlatform = {
  supervisor: { filename: 'anybox-process-host.exe', access: constants.F_OK, detached: false },
  bashExecutable, powershellExecutable, toolEnvironment,
  availableBash: () => undefined,
  // Only probe at catalog initialization. Commands reuse the selected executable.
  availablePowerShell(options) {
    try {
      const executable = powershellExecutable(options)
      if (!isAbsolute(executable) || basename(executable).toLowerCase() !== 'pwsh.exe' || !firstFile([executable])) return undefined
      const version = execFileSync(executable, ['--version'], {
        env: toolEnvironment(), timeout: 3000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 4096,
      })
      return /^PowerShell 7\./.test(version.trim()) ? executable : undefined
    } catch { return undefined }
  },
  prepareShellCommand(input, options) {
    let executable = input.bash ? bashExecutable(options) : input.shell ?? powershellExecutable(options)
    const kind = basename(executable).toLowerCase().replace(/\.exe$/, '')
    if (['wsl', 'wslhost'].includes(kind) || kind === 'bash' && systemLauncher.test(executable)) throw new Error('WSL is not a native shell')
    if (!isAbsolute(executable)) {
      if (kind === 'bash') executable = bashExecutable(options)
      else if (kind === 'pwsh') executable = powershellExecutable(options)
      else if (kind === 'powershell') executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
      else if (kind === 'cmd') executable = process.env.ComSpec ?? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/cmd.exe')
      else executable = fromPath(executable.endsWith('.exe') ? executable : executable + '.exe') ?? executable
    }
    const env = toolEnvironment()
    // cmd parses its command tail itself instead of following Windows CRT argv rules.
    if (kind === 'cmd') return { executable, args: ['/d', '/s', '/c', `"${input.command}"`], env, windowsVerbatimArguments: true }
    return shellCommand(executable, kind, input, env)
  },
}
