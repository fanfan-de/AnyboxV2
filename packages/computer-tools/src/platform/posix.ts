import { constants } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { baseEnvironment, configured, firstFile, fromPath, shellCommand, type NativePlatform, type ShellRuntimeOptions } from './shell-common.js'

function bashExecutable(options: ShellRuntimeOptions = {}): string {
  return options.bashExecutable ?? configured('ANYBOX_BASH') ?? firstFile(['/bin/bash', '/usr/bin/bash']) ?? fromPath('bash') ?? 'bash'
}
function powershellExecutable(options: ShellRuntimeOptions = {}): string {
  const runtime = options.runtimeDirectory
  const found = options.powershellExecutable ?? configured('ANYBOX_POWERSHELL') ??
    firstFile([runtime && join(runtime, 'powershell/pwsh')]) ?? fromPath('pwsh')
  if (!found) throw new Error('PowerShell 7 is unavailable')
  return found
}
function toolEnvironment(): NodeJS.ProcessEnv {
  const env = baseEnvironment()
  env.PATH ??= '/usr/bin:/bin'
  env.HOME ??= ''
  return env
}

export const native: NativePlatform = {
  supervisor: { filename: 'anybox-process-host', access: constants.X_OK, detached: true },
  bashExecutable, powershellExecutable, toolEnvironment,
  availableBash(options) {
    try {
      const executable = bashExecutable(options)
      return isAbsolute(executable) && basename(executable).toLowerCase() === 'bash' ? firstFile([executable]) : undefined
    } catch { return undefined }
  },
  availablePowerShell: () => undefined,
  prepareShellCommand(input, options) {
    const executable = input.bash ? bashExecutable(options) : input.shell ?? bashExecutable(options)
    return shellCommand(executable, basename(executable).toLowerCase(), input, toolEnvironment())
  },
}
