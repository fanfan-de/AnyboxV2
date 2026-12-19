import { machine, release } from 'node:os'
import type { ComputerWorkerTool } from '@anybox/tool-api/computer'
import { availableBash } from '@anybox/computer-tools/platform/shell'
import { acceptsWithShell, availableFile, runProgram, type PlatformProvider } from '@anybox/computer-shared'

const parameters = { type: 'object', properties: {}, additionalProperties: false }
const swVers = '/usr/bin/sw_vers'
const pmset = '/usr/bin/pmset'
const df = '/bin/df'

export function parseMacosVersion(text: string) {
  const version = /^ProductVersion:[ \t]*(\d{1,3}(?:\.\d{1,3}){1,3})[ \t]*$/m.exec(text)?.[1]
  const build = /^BuildVersion:[ \t]*([A-Za-z0-9.]{1,32})[ \t]*$/m.exec(text)?.[1]
  if (!version || !build) throw new Error('Invalid macOS version report')
  return { version, build }
}

export function parseMacosBattery(text: string) {
  const source = /^Now drawing from '(AC Power|Battery Power|UPS Power)'/m.exec(text)?.[1]
  if (!source) throw new Error('Invalid macOS power source')
  const line = text.split('\n').find(row => row.includes('InternalBattery-'))
  if (!line || /present:\s*false/i.test(line)) return { source, battery: null }
  // pmset also prints hardware identifiers. Only extract charge and time fields.
  const charge = /\s(\d{1,3})%;\s*([^;]+);/.exec(line)
  if (!charge || Number(charge[1]) > 100) throw new Error('Invalid macOS battery report')
  const state = charge[2].trim().toLowerCase()
  const estimate = /\b(\d{1,3}):([0-5]\d) remaining/.exec(line)
  return { source, battery: {
    percent: Number(charge[1]),
    state: ['charging', 'discharging', 'charged', 'not charging', 'finishing charge'].includes(state) ? state : 'unknown',
    estimateMinutes: estimate ? Number(estimate[1]) * 60 + Number(estimate[2]) : null,
  } }
}

export function parseMacosDisk(text: string) {
  const volumes = JSON.parse(text)?.['storage-system-information']?.filesystem
  const volume = Array.isArray(volumes) && volumes.length === 1 ? volumes[0] : undefined
  const filesystem = volume?.type
  if (typeof filesystem !== 'string' || !/^[A-Za-z0-9._+-]{1,32}$/.test(filesystem)) throw new Error('Invalid macOS volume report')
  const blocks = (key: string): number => {
    const count = volume[key]
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid macOS volume capacity')
    return count
  }
  // APFS volumes can share a container, so available space is independent of this volume's used space.
  return { filesystem, totalKiB: blocks('total-blocks'), usedKiB: blocks('used-blocks'), availableKiB: blocks('available-blocks') }
}

const macosTools: readonly (ComputerWorkerTool & { program: string })[] = [
  {
    program: swVers, toolId: 'macos.system_info', version: '1',
    definition: { name: 'macos_system_info', description: 'Read the macOS version, build, machine architecture and Darwin kernel release.', parameters },
    execute: input => runProgram(input, swVers, [], text => ({
      ...parseMacosVersion(text), architecture: machine(), kernel: release(),
    })),
  },
  {
    program: pmset, toolId: 'macos.battery', version: '1',
    definition: { name: 'macos_battery', description: 'Check Mac power source, charge percentage, state and estimated minutes. Battery is null on desktop Macs.', parameters },
    execute: input => runProgram(input, pmset, ['-g', 'batt'], parseMacosBattery),
  },
  {
    program: df, toolId: 'macos.disk_info', version: '1',
    definition: { name: 'macos_disk_info', description: 'Read the filesystem type and total, used and available space in KiB for the current workspace volume.', parameters },
    execute: input => runProgram(input, df, ['--libxo', 'json', '-kY', '.'], parseMacosDisk),
  },
]

export function availableMacosTools(executable = availableFile): readonly ComputerWorkerTool[] {
  return macosTools.filter(({ program }) => executable(program)).map(({ program, ...tool }) => tool)
}

export const provider: PlatformProvider = {
  platform: 'darwin', defaultShell: 'bash',
  resolve: options => ({
    accepts: acceptsWithShell(availableBash(options) ? 'bash' : undefined),
    tools: availableMacosTools(),
  }),
}
