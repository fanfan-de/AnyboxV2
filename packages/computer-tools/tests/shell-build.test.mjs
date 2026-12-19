import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildTools } from '../scripts/build-tools.mjs'

const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const windows = process.platform === 'win32'
const suffixes = ['.js', '.js.map', '.d.ts', '.d.ts.map']

async function assertPlatform(output, windows) {
  const platform = join(output, 'platform')
  const [target, foreign] = windows ? ['windows', 'posix'] : ['posix', 'windows']
  const files = await readdir(platform)
  for (const suffix of suffixes) {
    assert.ok(files.includes(target + suffix))
    assert.ok(!files.includes(foreign + suffix))
  }
  assert.ok(!(await readdir(output)).includes('platform-tools'))
  const code = (await Promise.all(files.filter(name => name !== 'native').map(name => readFile(join(platform, name), 'utf8')))).join('\n')
  assert.doesNotMatch(code, /process\.platform\s*[!=]==?\s*['"]win32/)
  assert.doesNotMatch(code, windows ? /\/usr\/bin\/bash|posix\.ts/ : /pwsh\.exe|execFileSync|ProgramFiles|WindowsPowerShell|windows\.ts/)
}

test('the installed process runtime contains only its host adapter and supervisor', async () => {
  await assertPlatform(dist, windows)
  const files = await readdir(join(dist, 'platform/native'))
  assert.ok(files.includes(windows ? 'anybox-process-host.exe' : 'anybox-process-host'))
  assert.ok(!files.includes(windows ? 'anybox-process-host' : 'anybox-process-host.exe'))
})

test('a build replaces stale platform files and links a single shell implementation', async t => {
  const output = await mkdtemp(join(tmpdir(), 'anybox-shell-build-'))
  t.after(() => rm(output, { recursive: true, force: true }))
  await writeFile(join(output, 'package.json'), '{"type":"module"}')
  await mkdir(join(output, 'platform'))
  await mkdir(join(output, 'platform-tools'))
  for (const suffix of suffixes) await writeFile(join(output, 'platform', (windows ? 'windows' : 'posix') + suffix), 'stale')
  await buildTools(windows ? 'linux' : 'win32', output)
  await assertPlatform(output, !windows)
  const posix = await import(pathToFileURL(join(windows ? output : dist, 'platform/shell.js')))
  assert.equal(posix.availableBash({ bashExecutable: process.execPath }), undefined)
  assert.equal(posix.availablePowerShell(), undefined)
  assert.throws(() => posix.prepareShellCommand({ command: 'echo', shell: 'cmd' }), /Unsupported shell/)
  assert.ok(posix.prepareShellCommand({ command: 'echo', shell: 'pwsh' }).args.includes('-EncodedCommand'))

  const win = await import(pathToFileURL(join(windows ? dist : output, 'platform/shell.js')))
  assert.equal(win.availableBash(), undefined)
  const powershellExecutable = join(output, 'pwsh.exe')
  assert.equal(win.availablePowerShell({ powershellExecutable }), undefined)
  if (!windows) {
    // Exercise the Windows probe protocol with an executable fixture, without requiring PowerShell.
    for (const major of [6, 7, 8]) {
      await writeFile(powershellExecutable, `#!/bin/sh\n[ "$1" = --version ] && echo "PowerShell ${major}.4.0"\n`, { mode: 0o700 })
      assert.equal(win.availablePowerShell({ powershellExecutable }), major === 7 ? powershellExecutable : undefined)
    }
  }
})
