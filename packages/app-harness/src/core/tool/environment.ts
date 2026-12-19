import { createHash } from 'node:crypto'
import type { PromptSnapshot } from '../prompt/domain.js'

/** Non-secret execution facts are fixed alongside the initial tool declarations. */
export function toolEnvironmentPrompt(platform: string, projectPath: string, workspace?: { name: string; prefix: string; primary?: boolean },
  native?: readonly { name: string; shell?: 'bash' | 'pwsh' }[], command = 'exec_command'): PromptSnapshot {
  const placement = workspace ? `Computer workspace ${JSON.stringify(workspace.name)}, tool name prefix ${workspace.prefix}.\n` : ''
  const handoff = workspace?.primary ? 'Each Computer has its own filesystem and process handles. Use the workspace prefix for every call. ' +
    'For a requested deployment, fix failing tests and wait for a passing result. Deliver the tested commit or artifact digest through the project’s release channel and verify that same version and its logs on the target. ' +
    'If a deployment reply is lost, query the original release request before considering another submission.\n' : ''
  const safePlatform = /^[A-Za-z0-9_-]{1,32}$/.test(platform) ? platform : 'unknown'
  const shellHint = (name: string, shell?: 'bash' | 'pwsh') => shell === 'pwsh'
    ? `${name} defaults to PowerShell 7; use PowerShell syntax${safePlatform === 'win32' ? ' and native Windows paths' : ''}. `
    : shell === 'bash' ? `${name} defaults to Bash; use POSIX shell syntax. ` : 'The default shell is unknown; select an explicit shell. '
  // Tool descriptions are data for the model's tool list. Only bounded structured facts enter system messages.
  const prefix = (workspace?.prefix ?? '')
  const instructions = native === undefined
    ? shellHint(prefix + command, platform === 'win32' ? 'pwsh' : platform === 'darwin' || platform === 'linux' ? 'bash' : undefined) +
      'An explicit shell selects that shell and its syntax. Tools named Bash or bash always execute Bash, including the native Windows Bash runtime. ' +
      'Commands use pipes, not a terminal. Processes belong to this Run and are cleaned up when the Run finishes; independent background jobs are unsupported.'
    : native.map(tool => tool.shell ? shellHint(tool.name, tool.shell) : '').join('')
  const content = placement + handoff + `Computer execution environment:\nOperating system: ${safePlatform}.\nProject directory (JSON string): ${JSON.stringify(projectPath)}.\n` + instructions
  return Object.freeze({ documentId: workspace ? 'builtin:computer-environment:' + workspace.prefix : 'builtin:computer-environment', versionId: `builtin:computer-environment:v2:${createHash('sha256').update(content).digest('hex')}`,
    kind: 'context', role: 'system', content })
}
