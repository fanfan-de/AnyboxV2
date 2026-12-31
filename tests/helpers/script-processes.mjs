import { execFileSync } from 'node:child_process'

// Both macOS and Linux support these columns. Only consider this test service's direct children.
export function scriptProcesses() {
  if (process.platform === 'win32') return []
  return execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    .split('\n').flatMap(line => {
      const fields = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line)
      return fields && Number(fields[2]) === process.pid && fields[3].includes('--allow-worker') ? [Number(fields[1])] : []
    })
}
