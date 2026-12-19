import { native } from './target.js'

export type { ShellCommand, ShellRuntimeOptions } from './shell-common.js'
export const { bashExecutable, powershellExecutable, availableBash, availablePowerShell, prepareShellCommand, toolEnvironment } = native
