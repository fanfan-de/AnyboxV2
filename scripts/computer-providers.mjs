import { createHash } from 'node:crypto'
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const providers = Object.freeze({ darwin: 'computer-macos', linux: 'computer-linux', win32: 'computer-windows' })
export const providerWorkspaces = Object.freeze(Object.values(providers))
export function providerWorkspace(platform) {
  if (!Object.hasOwn(providers, platform)) throw new Error('Unsupported Computer platform: ' + platform)
  return providers[platform]
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const json = async path => JSON.parse(await readFile(path, 'utf8'))

/** Only this build step knows about all the platform source trees. There is no runtime selector. */
export async function buildComputerProvider(platform, arch, dist) {
  const workspace = providerWorkspace(platform)
  const { build } = await import('esbuild')
  const directory = join(root, 'packages', workspace, 'src')
  const runtime = await json(join(root, 'packages/computer-runtime/package.json'))
  const { outputFiles, metafile } = await build({
    absWorkingDir: root, entryPoints: [join(directory, 'index.ts')], bundle: true,
    // Keep the host libraries shared. Bundle any JS dependencies private to this provider.
    external: Object.keys(runtime.dependencies), platform: 'node', format: 'esm', target: 'node22', write: false, metafile: true,
  })
  for (const file of Object.keys(metafile.inputs)) {
    const path = resolve(root, file)
    if (!path.startsWith(directory + sep) && !path.includes(sep + 'node_modules' + sep)) {
      throw new Error('Provider imports source outside its workspace: ' + file)
    }
  }
  for (const entry of Object.values(metafile.outputs).flatMap(output => output.imports)) {
    if (entry.external && !entry.path.startsWith('node:') && !Object.keys(runtime.dependencies).some(
      name => entry.path === name || entry.path.startsWith(name + '/'))) throw new Error('Undeclared Computer dependency: ' + entry.path)
  }
  const bytes = outputFiles[0].contents
  const receipt = { formatVersion: 1, platform, arch, provider: '@anybox/' + workspace, sha256: digest(bytes) }
  await mkdir(dist, { recursive: true })
  await writeFile(join(dist, 'provider.js'), bytes)
  await writeFile(join(dist, 'provider.json'), JSON.stringify(receipt) + '\n')
  return receipt
}

/** Check physical output after packing, including builds staged without recompilation. */
export async function verifyComputerPackage(name, directory, { os = process.platform, arch = process.arch } = {}) {
  const dist = join(directory, 'dist')
  if (name === '@anybox/computer-runtime') {
    const receipt = await json(join(dist, 'provider.json'))
    const allowed = new Set(['index.js', 'index.js.map', 'index.d.ts', 'index.d.ts.map', 'provider.js', 'provider.json'])
    if (receipt.formatVersion !== 1 || receipt.platform !== os || receipt.arch !== arch ||
        receipt.provider !== '@anybox/' + providerWorkspace(os) ||
        receipt.sha256 !== digest(await readFile(join(dist, 'provider.js'))) ||
        (await readdir(dist)).some(file => !allowed.has(file))) throw new Error('Invalid or mixed Computer provider build')
  } else if (name === '@anybox/computer-tools') {
    const native = await json(join(dist, 'platform/native/process-host.json'))
    const shell = os === 'win32' ? 'windows' : 'posix'
    const foreign = os === 'win32' ? 'posix' : 'windows'
    const supervisor = os === 'win32' ? 'anybox-process-host.exe' : 'anybox-process-host'
    const nativeFiles = await readdir(join(dist, 'platform/native'))
    const adapters = await readdir(join(dist, 'platform'))
    if (native.platform !== os || native.arch !== arch || (await readdir(dist)).includes('platform-tools') ||
        !nativeFiles.includes(supervisor) || nativeFiles.some(file => file !== supervisor && file !== 'process-host.json') ||
        !adapters.includes(shell + '.js') || adapters.some(file => file.startsWith(foreign + '.'))) {
      throw new Error('Wrong or stale Computer tools build')
    }
  }
}
