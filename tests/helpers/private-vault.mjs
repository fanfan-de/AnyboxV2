// A private Linux Secret Service session. Never create, unlock or remove a user's real collection.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'

export async function runWithPrivateVault(args) {
  if (process.platform !== 'linux') throw new Error('The isolated Secret Service smoke requires Linux')
  const home = await mkdtemp('/tmp/anybox-vault-test.')
  const runtime = join(home, 'runtime')
  try {
    await mkdir(runtime, { mode: 0o700 })
    const child = spawn('dbus-run-session', ['--', 'bash', '-euc', `
      set -o pipefail
      "$1" -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))" |
        gnome-keyring-daemon --unlock --components=secrets >/dev/null
      gnome-keyring-daemon --start --components=secrets >/dev/null
      exec "$@"
    `, 'vault', process.execPath, ...args], { stdio: 'inherit',
      env: { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: runtime,
        XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), ANYBOX_TEST_PRIVATE_BUS: home } })
    const [code, signal] = await once(child, 'close')
    if (code !== 0 || signal) throw new Error('Isolated Secret Service smoke failed')
  } finally { await rm(home, { recursive: true, force: true }) }
}
