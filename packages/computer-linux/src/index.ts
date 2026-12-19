import { constants, statSync } from 'node:fs'
import { open, statfs } from 'node:fs/promises'
import { availableParallelism, machine, release } from 'node:os'
import type { ComputerWorkerTool } from '@anybox/tool-api/computer'
import { availableBash } from '@anybox/computer-tools/platform/shell'
import { acceptsWithShell, availableFile, readOnly, runProgram, type PlatformProvider } from '@anybox/computer-shared'

const noArguments = { type: 'object', properties: {}, additionalProperties: false }
const serviceName = /^[A-Za-z0-9_][A-Za-z0-9_.:@+-]*\.service$/
const systemctl = '/usr/bin/systemctl'

// procfs often reports a zero size. Limit actual bytes read and always join the file close.
async function text(path: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const buffer = Buffer.alloc(65_537)
    let offset = 0
    while (offset < buffer.length) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, null)
      if (!bytesRead) return buffer.toString('utf8', 0, offset)
      offset += bytesRead
    }
    throw new Error('Linux status file too large')
  } finally {
    try { await file.close() } catch {
      throw Object.assign(new Error('Linux status file close failed'), { category: 'cleanup-failure' })
    }
  }
}

async function optionalText(path: string, signal: AbortSignal): Promise<string | undefined> {
  try { return await text(path, signal) } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return
    throw error
  }
}

// Interpret only the display fields. Never source os-release as shell code.
export function parseOsRelease(value: string) {
  const fields = new Map<string, string>()
  for (const line of value.split('\n')) {
    const match = /^(ID|NAME|VERSION_ID)=(?:"([^"]*)"|'([^']*)'|([^\s"']+))$/.exec(line)
    if (match) fields.set(match[1], (match[2] ?? match[3] ?? match[4]).slice(0, 128))
  }
  return { id: fields.get('ID') ?? null, name: fields.get('NAME') ?? null, version: fields.get('VERSION_ID') ?? null }
}

function bytes(value: string, multiplier = 1): number {
  const amount = Number(value) * multiplier
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(amount)) throw new Error('Invalid Linux memory counter')
  return amount
}

export function parseMeminfo(value: string) {
  const fields = new Map<string, number>()
  for (const line of value.split('\n')) {
    const match = /^(MemTotal|MemAvailable|MemFree|SwapTotal|SwapFree):\s+(\d+)\s+kB$/.exec(line)
    if (match) fields.set(match[1], bytes(match[2], 1024))
  }
  const totalBytes = fields.get('MemTotal')
  if (!totalBytes) throw new Error('Missing Linux memory total')
  return { totalBytes, availableBytes: fields.get('MemAvailable') ?? null, freeBytes: fields.get('MemFree') ?? null,
    swapTotalBytes: fields.get('SwapTotal') ?? null, swapFreeBytes: fields.get('SwapFree') ?? null }
}

export function memoryGroup(cgroups: string): string | undefined {
  const path = /^0::(\/[^\n]*)$/m.exec(cgroups)?.[1]
  if (!path || path.length > 4096 || path.split('/').some(segment => segment === '.' || segment === '..')) return
  return '/sys/fs/cgroup' + (path === '/' ? '' : path)
}

async function cgroupMemory(signal: AbortSignal) {
  const group = memoryGroup(await optionalText('/proc/self/cgroup', signal) ?? '')
  if (!group) return null
  const limit = (await optionalText(group + '/memory.max', signal))?.trim()
  const current = (await optionalText(group + '/memory.current', signal))?.trim()
  if (!limit || !current) return null
  return { currentBytes: bytes(current), maxBytes: limit === 'max' ? null : bytes(limit) }
}

export function parseLoad(load: string, uptime: string) {
  const averages = load.trim().split(/\s+/, 3)
  const seconds = uptime.trim().split(/\s+/, 1)[0]
  if (averages.length !== 3 || [...averages, seconds].some(value => !/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value)))) {
    throw new Error('Invalid Linux load counters')
  }
  return { load1m: Number(averages[0]), load5m: Number(averages[1]), load15m: Number(averages[2]), uptimeSeconds: Number(seconds) }
}

export function parseServiceStatus(output: string) {
  const fields = new Map<string, string>()
  for (const line of output.split('\n')) {
    const match = /^(LoadState|ActiveState|SubState|UnitFileState|Result)=([a-z][a-z0-9-]{0,63})$/.exec(line)
    if (match) fields.set(match[1], match[2])
  }
  const loadState = fields.get('LoadState'), activeState = fields.get('ActiveState')
  if (!loadState || !activeState) throw new Error('Missing systemd service state')
  return { loadState, activeState, subState: fields.get('SubState') ?? null,
    unitFileState: fields.get('UnitFileState') ?? null, lastResult: fields.get('Result') ?? null }
}

const linuxTools: readonly ComputerWorkerTool[] = [
  {
    toolId: 'linux.system_info', version: '1',
    definition: { name: 'linux_system_info', description: 'Read the Linux distribution, kernel release, architecture and available CPU parallelism.', parameters: noArguments },
    execute: input => readOnly(input, async signal => {
      const os = await optionalText('/etc/os-release', signal) ?? await optionalText('/usr/lib/os-release', signal)
      return { distribution: parseOsRelease(os ?? ''), kernelRelease: release(), architecture: machine(), availableParallelism: availableParallelism() }
    }),
  },
  {
    toolId: 'linux.memory', version: '1',
    definition: { name: 'linux_memory', description: 'Read Linux RAM and swap counters in bytes. Includes the worker’s own cgroup v2 current usage and local maximum when available. A null maxBytes means no limit at this level.', parameters: noArguments },
    execute: input => readOnly(input, async signal => ({
      ...parseMeminfo(await text('/proc/meminfo', signal)), cgroup: await cgroupMemory(signal),
    })),
  },
  {
    toolId: 'linux.load', version: '1',
    definition: { name: 'linux_load', description: 'Read Linux load averages over 1, 5 and 15 minutes and uptime in seconds.', parameters: noArguments },
    execute: input => readOnly(input, async signal => parseLoad(await text('/proc/loadavg', signal), await text('/proc/uptime', signal))),
  },
  {
    toolId: 'linux.filesystem', version: '1',
    definition: { name: 'linux_filesystem', description: 'Check capacity, free space and space available to unprivileged users in MiB on the current workspace filesystem.', parameters: noArguments },
    execute: input => readOnly(input, async signal => {
      signal.throwIfAborted()
      const { blocks, bfree, bavail, bsize } = await statfs(input.workspacePath, { bigint: true })
      const mib = (count: bigint) => Number(count * bsize / 1_048_576n)
      return { totalMiB: mib(blocks), freeMiB: mib(bfree), availableMiB: mib(bavail) }
    }),
  },
  {
    toolId: 'linux.service_status', version: '1',
    definition: { name: 'linux_service_status', description: 'Check one exact systemd system service for load, activity, substate, unit file state and last result. Requires systemctl and a running system manager.',
      parameters: { type: 'object', properties: { unit: { type: 'string', maxLength: 255, pattern: serviceName.source, description: 'Exact service name such as nginx.service.' } },
        required: ['unit'], additionalProperties: false } },
    execute(input) {
      const unit = input.arguments.unit
      if (typeof unit !== 'string' || unit.length > 255 || !serviceName.test(unit)) throw new TypeError('Invalid service name')
      return runProgram(input, systemctl, ['--system', '--no-pager', 'show',
        '--property=LoadState,ActiveState,SubState,UnitFileState,Result', '--', unit], parseServiceStatus)
    },
  },
]

function hasSystemManager(): boolean {
  try {
    return statSync('/run/systemd/system').isDirectory() && statSync('/run/systemd/private').isSocket()
  } catch { return false }
}

export function availableLinuxTools(file = availableFile, systemManager = hasSystemManager) {
  return linuxTools.filter(({ toolId }) => {
    switch (toolId) {
      case 'linux.memory': return file('/proc/meminfo', constants.R_OK)
      case 'linux.load': return file('/proc/loadavg', constants.R_OK) && file('/proc/uptime', constants.R_OK)
      case 'linux.service_status': return file(systemctl) && systemManager()
      default: return true
    }
  })
}

export const provider: PlatformProvider = {
  platform: 'linux', defaultShell: 'bash',
  resolve: options => ({
    accepts: acceptsWithShell(availableBash(options) ? 'bash' : undefined),
    tools: availableLinuxTools(),
  }),
}
