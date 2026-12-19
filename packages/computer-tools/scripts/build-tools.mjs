import { rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = fileURLToPath(new URL('..', import.meta.url))
const diagnostics = errors => new Error(ts.formatDiagnostics(errors, {
  getCanonicalFileName: name => name, getCurrentDirectory: () => root, getNewLine: () => '\n',
}))

/** Compile exactly one platform, including its maps and declarations. Never rewrite source files. */
export async function buildTools(platform = process.platform, outDir = join(root, 'dist')) {
  if (!['win32', 'linux', 'darwin'].includes(platform)) throw new Error('Unsupported native process platform')
  const [target, foreign] = platform === 'win32' ? ['windows', 'posix'] : ['posix', 'windows']
  const config = ts.getParsedCommandLineOfConfigFile(join(root, 'tsconfig.json'), { outDir }, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic(error) { throw diagnostics([error]) },
  })
  if (config.errors.length) throw diagnostics(config.errors)
  const excluded = join(root, 'src/platform', foreign + '.ts')
  const program = ts.createProgram(config.fileNames.filter(file => resolve(file) !== excluded), config.options)
  const result = program.emit()
  if (result.emitSkipped) throw diagnostics(result.diagnostics)

  // A direct workspace build may follow a build for another OS or the old multi-OS catalog.
  await rm(join(outDir, 'platform-tools'), { recursive: true, force: true })
  for (const suffix of ['.js', '.js.map', '.d.ts', '.d.ts.map']) {
    await rm(join(outDir, 'platform', foreign + suffix), { force: true })
  }
  await writeFile(join(outDir, 'platform/target.js'), `export { native } from './${target}.js'\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildTools()
