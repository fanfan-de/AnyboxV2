import type { JsonValue } from '@anybox/tool-api'
import type { ComputerWorkerTool, NativeComputerInput } from '@anybox/tool-api/computer'
import { availablePowerShell, prepareShellCommand, type ShellRuntimeOptions } from '@anybox/computer-tools/platform/shell'
import { acceptsWithShell, runProgram, type PlatformProvider } from '@anybox/computer-shared'

/** Script source comes exclusively from the shipped provider. Query parameters are process-local data. */
function runPowerShell(shell: string, input: NativeComputerInput, script: string, values?: Readonly<Record<string, string>>) {
  const command = "$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n" +
    '$result = & {\n' + script + '\n}\nConvertTo-Json -InputObject $result -Depth 6 -Compress'
  const { executable, args } = prepareShellCommand({ command, shell, login: false })
  return runProgram(input, executable, args, text => JSON.parse(text) as JsonValue, values)
}

// Keep both the PowerShell source and the CIM projections fixed. User filters are data.
const systemInfo = `
$os = Get-CimInstance -ClassName Win32_OperatingSystem -Property Caption,Version,BuildNumber,OSArchitecture,LastBootUpTime,TotalVisibleMemorySize,FreePhysicalMemory
[pscustomobject]@{
  edition = $os.Caption
  version = $os.Version
  build = $os.BuildNumber
  architecture = $os.OSArchitecture
  lastBootUtc = $os.LastBootUpTime.ToUniversalTime().ToString('o')
  totalMemoryKiB = $os.TotalVisibleMemorySize
  freeMemoryKiB = $os.FreePhysicalMemory
}`

const drives = `
$disks = Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DriveType = 3 OR DriveType = 2' -Property DeviceID,DriveType,FileSystem,Size,FreeSpace
[pscustomobject]@{
  drives = @($disks | Where-Object { -not $env:ANYBOX_TOOL_DRIVE -or $_.DeviceID -eq $env:ANYBOX_TOOL_DRIVE } |
    Sort-Object -Property DeviceID | Select-Object -First 26 | ForEach-Object {
      [pscustomobject]@{ drive = $_.DeviceID; removable = $_.DriveType -eq 2; fileSystem = $_.FileSystem; sizeBytes = $_.Size; freeBytes = $_.FreeSpace }
    })
}`

const services = `
$rows = @(Get-CimInstance -ClassName Win32_Service -Property Name,State,StartMode |
  Where-Object {
    (-not $env:ANYBOX_TOOL_NAME -or $_.Name -eq $env:ANYBOX_TOOL_NAME) -and
    (-not $env:ANYBOX_TOOL_STATUS -or $_.State -eq $env:ANYBOX_TOOL_STATUS)
  } | Sort-Object -Property Name)
$page = @($rows | Select-Object -Skip ([int]$env:ANYBOX_TOOL_OFFSET) -First ([int]$env:ANYBOX_TOOL_LIMIT) |
  ForEach-Object { [pscustomobject]@{ name = $_.Name; status = $_.State; startMode = $_.StartMode } })
[pscustomobject]@{ total = $rows.Count; hasMore = $rows.Count -gt ([int]$env:ANYBOX_TOOL_OFFSET + $page.Count); services = $page }`

const processes = `
$rows = @(Get-CimInstance -ClassName Win32_Process -Property Name,ProcessId,WorkingSetSize |
  Where-Object {
    (-not $env:ANYBOX_TOOL_NAME -or $_.Name -eq $env:ANYBOX_TOOL_NAME) -and
    (-not $env:ANYBOX_TOOL_PID -or $_.ProcessId -eq [uint32]$env:ANYBOX_TOOL_PID)
  } | Sort-Object -Property @{ Expression = 'WorkingSetSize'; Descending = $true },ProcessId)
$page = @($rows | Select-Object -Skip ([int]$env:ANYBOX_TOOL_OFFSET) -First ([int]$env:ANYBOX_TOOL_LIMIT) |
  ForEach-Object { [pscustomobject]@{ name = $_.Name; pid = $_.ProcessId; workingSetBytes = $_.WorkingSetSize } })
[pscustomobject]@{ total = $rows.Count; hasMore = $rows.Count -gt ([int]$env:ANYBOX_TOOL_OFFSET + $page.Count); processes = $page }`

const pagination = {
  limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
  offset: { type: 'integer', minimum: 0, maximum: 2_147_483_647, default: 0 },
}
function selection({ arguments: args }: NativeComputerInput) {
  return {
    ANYBOX_TOOL_NAME: String(args.name ?? ''),
    ANYBOX_TOOL_LIMIT: String(args.limit ?? 25),
    ANYBOX_TOOL_OFFSET: String(args.offset ?? 0),
  }
}

type Query = (input: NativeComputerInput, script: string, values?: Readonly<Record<string, string>>) => ReturnType<typeof runProgram>

export function createWindowsTools(run: Query): readonly ComputerWorkerTool[] {
  return [
    {
      toolId: 'windows.system_info', version: '1',
      definition: {
        name: 'windows_system_info',
        description: 'Read this Windows installation’s edition, version, build, architecture, last boot time in UTC and physical memory in KiB.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
      execute: input => run(input, systemInfo),
    },
    {
      toolId: 'windows.drives', version: '1',
      definition: {
        name: 'windows_drives',
        description: 'Read file system, total bytes and available bytes for local fixed and removable Windows drives. Offline media can have null sizes.',
        parameters: { type: 'object', additionalProperties: false, properties: {
          letter: { type: 'string', pattern: '^[a-zA-Z]:?$', description: 'Optional drive letter such as C or C:.' },
        } },
      },
      execute: input => run(input, drives, { ANYBOX_TOOL_DRIVE: input.arguments.letter ? String(input.arguments.letter)[0].toUpperCase() + ':' : '' }),
    },
    {
      toolId: 'windows.services', version: '1',
      definition: {
        name: 'windows_services',
        description: 'List local Windows services by name with their current state and start mode. Filters are combined. Use offset and limit to page results.',
        parameters: { type: 'object', additionalProperties: false, properties: {
          name: { type: 'string', minLength: 1, maxLength: 256, description: 'Exact service name, e.g. Spooler. Case insensitive.' },
          status: { type: 'string', enum: ['running', 'stopped', 'paused'] },
          ...pagination,
        } },
      },
      execute: input => run(input, services, { ...selection(input), ANYBOX_TOOL_STATUS: String(input.arguments.status ?? '') }),
    },
    {
      toolId: 'windows.processes', version: '1',
      definition: {
        name: 'windows_processes',
        description: 'List local Windows image names, PIDs and working set bytes, largest first. Filters are combined. Use offset and limit to page results.',
        parameters: { type: 'object', additionalProperties: false, properties: {
          name: { type: 'string', minLength: 1, maxLength: 260, description: 'Exact executable name including extension, e.g. node.exe. Case insensitive.' },
          pid: { type: 'integer', minimum: 0, maximum: 4_294_967_295 },
          ...pagination,
        } },
      },
      execute: input => run(input, processes, { ...selection(input), ANYBOX_TOOL_PID: String(input.arguments.pid ?? '') }),
    },
  ]
}

export function resolveWindowsTools(options?: ShellRuntimeOptions, resolve = availablePowerShell) {
  const executable = resolve(options)
  return {
    accepts: acceptsWithShell(executable ? 'pwsh' : undefined),
    tools: executable ? createWindowsTools((...args) => runPowerShell(executable, ...args)) : [],
  }
}

export const provider: PlatformProvider = {
  platform: 'win32', defaultShell: 'pwsh',
  resolve: options => resolveWindowsTools(options),
}
