// Add a target-native standalone runtime to the already staged, business-free host.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const digest = async path => {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}

export async function stageNodeRuntime(host) {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (process.platform === 'win32' || process.versions.electron || major < 22 || major === 22 && minor < 15 ||
      Object.entries(process.config.variables).some(([key, shared]) => key.startsWith('node_shared') && shared === true)) {
    throw new Error('Bundling requires a standalone Unix distribution of Node.js 22.15 or newer with built-in SQLite')
  }
  const source = await realpath(process.execPath), license = join(dirname(dirname(source)), 'LICENSE')
  if (!(await lstat(license).catch(() => undefined))?.isFile()) throw new Error('The build Node distribution must include its original LICENSE next to bin/')
  const directory = join(host, 'runtime'), executable = join(directory, 'node')
  await mkdir(directory)
  await cp(source, executable)
  await chmod(executable, 0o755)
  await cp(license, join(directory, 'LICENSE'))
  const { stdout } = await execute(executable, ['-e',
    "if (!require('node:module').registerHooks || !require('node:sqlite').DatabaseSync) process.exit(1); process.stdout.write(process.version)"],
  { cwd: host, env: { PATH: '' } })
  if (stdout !== process.version) throw new Error('The staged Node runtime failed verification')
  await writeFile(join(host, 'anybox'), `#!/bin/sh
set -eu
unset NODE_PATH NODE_OPTIONS ELECTRON_RUN_AS_NODE
base=$(CDPATH= cd -P -- "\${0%/*}" && pwd)
exec "$base/runtime/node" "$base/anybox.mjs" "$@"
`, { mode: 0o755, flag: 'wx' })
  const runtime = { node: process.versions.node, path: 'runtime/node', sha256: await digest(executable), license: 'runtime/LICENSE' }
  const closureFile = join(host, 'runtime-closure.json'), closure = JSON.parse(await readFile(closureFile, 'utf8'))
  await writeFile(closureFile, JSON.stringify({ ...closure, runtime: 'Use ./anybox with the included Node.js runtime.', bundledRuntime: runtime }, null, 2) + '\n')
  return runtime
}

// Keep the trusted Electron bootstrap in ASAR. Node imports the real host tree
// so workers, package preparation and independent services run outside Electron.
export async function stageLinuxDesktop(root, host, output) {
  if (process.platform !== 'linux') throw new Error('The portable desktop builder targets native Linux')
  const { createPackage } = await import('@electron/asar')
  const { flipFuses, FuseV1Options, FuseVersion } = await import('@electron/fuses')
  const source = join(root, 'node_modules/electron/dist')
  const version = (await readFile(join(source, 'version'), 'utf8')).trim()
  const pinned = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).devDependencies.electron
  if (pinned !== version || !(await lstat(join(host, 'runtime/node'))).isFile()) throw new Error('Missing or incompatible desktop runtime')
  await cp(source, output, { recursive: true, errorOnExist: true, force: false, async filter(path) {
    if (path === join(source, 'resources/default_app.asar')) return false
    const info = await lstat(path)
    if (!info.isDirectory() && !info.isFile()) throw new Error('Desktop runtime must contain only regular files and directories')
    return true
  } })
  const resources = join(output, 'resources'), executable = join(output, 'Anybox')
  await rename(join(output, 'electron'), executable)
  await chmod(executable, 0o755)
  await cp(host, join(resources, 'host'), { recursive: true })
  const bootstrap = await mkdtemp(join(tmpdir(), 'anybox-launcher-'))
  try {
    await writeFile(join(bootstrap, 'package.json'), JSON.stringify({ name: 'anybox', productName: 'Anybox',
      version: JSON.parse(await readFile(join(host, 'package.json'), 'utf8')).version, main: 'main.mjs' }))
    // Electron waits for the ESM entry, including scheme registration before ready.
    await writeFile(join(bootstrap, 'main.mjs'), `import { app } from 'electron'
try { await import('../host/desktop.mjs') }
catch {
  console.error('Anybox desktop failed to start')
  app.exit(1)
}
`)
    await execute(process.execPath, ['--check', join(bootstrap, 'main.mjs')])
    await createPackage(bootstrap, join(resources, 'app.asar'))
  } finally { await rm(bootstrap, { recursive: true, force: true }) }
  await flipFuses(executable, { version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  })
  return { directory: 'desktop', executable: 'Anybox', electron: version, sha256: await digest(executable),
    bootstrapSha256: await digest(join(resources, 'app.asar')) }
}

/** The operator must explicitly supply an independently verified public policy.
 * This is optional and never reads keys or alias settings from application payloads. */
export async function stageHostTrust(host, source) {
  const { readApplicationTrustPolicy } = await import('@anybox/host/package-management/policy')
  const policy = await readApplicationTrustPolicy(source)
  const target = join(host, 'application-trust.json')
  await writeFile(target, JSON.stringify({ schemaVersion: 1, publishers: policy.trustedPublishers,
    applications: policy.trustedAliases, catalog: policy.catalog }, null, 2) + '\n', { flag: 'wx' })
  await writeFile(join(host, 'deployment.mjs'), `import { fileURLToPath } from 'node:url'
process.env.ANYBOX_APPLICATION_TRUST ??= fileURLToPath(new URL('./application-trust.json', import.meta.url))
`, { flag: 'wx' })
  for (const name of ['anybox.mjs', 'desktop.mjs']) {
    const file = join(host, name)
    await writeFile(file, "import './deployment.mjs'\n" + await readFile(file, 'utf8'))
  }
  return { file: 'application-trust.json', sha256: await digest(target) }
}

/** Build a local Debian archive without installing it or changing the system.
 * Only the package metadata gives Chromium's own sandbox helper its install mode. */
export async function packageLinuxDesktop(directory, target) {
  const arch = { x64: 'amd64', arm64: 'arm64' }[target.arch]
  if (!arch || target.os !== 'linux' || target.libc !== 'glibc') throw new Error('Debian desktop packages require native glibc Linux')
  const desktop = join(directory, 'desktop')
  const version = JSON.parse(await readFile(join(desktop, 'resources/host/package.json'), 'utf8')).version
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) throw new Error('Expected a numeric desktop version')
  const file = `anybox-host_${version}~preview1_${arch}.deb`
  const stage = await mkdtemp(join(tmpdir(), 'anybox-debian-'))
  try {
    await mkdir(join(stage, 'DEBIAN'))
    await mkdir(join(stage, 'usr/bin'), { recursive: true })
    await mkdir(join(stage, 'usr/share/applications'), { recursive: true })
    await cp(desktop, join(stage, 'opt/anybox-host'), { recursive: true, async filter(path) {
      const info = await lstat(path)
      if (!info.isDirectory() && !info.isFile()) throw new Error('Refusing a non-regular desktop resource')
      return true
    } })
    await writeFile(join(stage, 'DEBIAN/control'), `Package: anybox-host
Version: ${version}~preview1
Architecture: ${arch}
Section: utils
Priority: optional
Maintainer: Anybox local build <build@localhost>
Depends: libc6, libstdc++6, libgtk-3-0t64 | libgtk-3-0, libnss3, libnspr4, libasound2t64 | libasound2, libgbm1, libxkbcommon0, libx11-6, libxcomposite1, libxdamage1, libxext6, libxfixes3, libxrandr2, libxcb1, libdbus-1-3, libudev1, libcups2t64 | libcups2, libexpat1
Recommends: libsecret-1-0, xdg-utils
Description: Anybox application host (local preview)
 Desktop application manager and command-line host with bundled runtimes.
`)
    await writeFile(join(stage, 'usr/bin/anybox-host'), '#!/bin/sh\nexec /opt/anybox-host/resources/host/anybox "$@"\n', { mode: 0o755 })
    await writeFile(join(stage, 'usr/share/applications/anybox-host.desktop'), `[Desktop Entry]
Type=Application
Name=Anybox
Comment=Manage and run applications
Exec=/opt/anybox-host/Anybox
Terminal=false
Categories=Utility;
StartupWMClass=Anybox
`)
    const output = join(directory, file)
    // Work in private staging. fakeroot supplies ownership and mode metadata to dpkg-deb.
    await execute('fakeroot', ['--', 'sh', '-ec', `
      chmod -R u-s,g-s,go-w,a+rX "$1"
      chmod 0755 "$1"
      chmod 4755 "$1/opt/anybox-host/chrome-sandbox"
      dpkg-deb --root-owner-group -Zzstd -z5 --build "$1" "$2"
    `, 'build', stage, output])
    return { file, sha256: await digest(output), bytes: (await lstat(output)).size }
  } finally { await rm(stage, { recursive: true, force: true }) }
}
