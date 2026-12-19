import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { stageProductionClosure } from '../scripts/application-artifacts.mjs'
import { buildComputerProvider, providerWorkspaces, verifyComputerPackage } from '../scripts/computer-providers.mjs'

const platforms = { darwin: 'macos', linux: 'linux', win32: 'windows' }
async function sandbox(t) {
  const root = await mkdtemp(join(tmpdir(), 'anybox-computer-platform-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}
function assertOnly(source, platform) {
  for (const [os, prefix] of Object.entries(platforms)) {
    assert.equal(source.includes(prefix + '.system_info'), os === platform, platform + ' / ' + prefix)
  }
}

test('each provider build emits only the selected implementation, including when reusing a build directory', async t => {
  const root = await sandbox(t), dist = join(root, 'dist')
  for (const [os, prefix] of Object.entries(platforms)) {
    const receipt = await buildComputerProvider(os, process.arch, dist)
    assert.equal(receipt.provider, '@anybox/computer-' + prefix)
    assert.deepEqual((await readdir(dist)).sort(), ['provider.js', 'provider.json'])
    const bytes = await readFile(join(dist, 'provider.js'), 'utf8')
    assertOnly(bytes, os)
    await verifyComputerPackage('@anybox/computer-runtime', root, { os })
    await assert.rejects(verifyComputerPackage('@anybox/computer-runtime', root, { os, arch: 'wrong' }), /mixed/)
    await assert.rejects(verifyComputerPackage('@anybox/computer-runtime', root, { os: os === 'linux' ? 'win32' : 'linux' }), /mixed/)
  }
  await assert.rejects(buildComputerProvider('unsupported', process.arch, dist), /Unsupported Computer platform/)
  await writeFile(join(dist, 'linux.js'), '')
  await assert.rejects(verifyComputerPackage('@anybox/computer-runtime', root, { os: 'win32' }), /mixed/)
  await rm(join(dist, 'linux.js'))
  await writeFile(join(dist, 'provider.js'), 'modified')
  await assert.rejects(verifyComputerPackage('@anybox/computer-runtime', root, { os: 'win32' }), /mixed/)
})

test('the installed production Worker loads with no provider workspaces and understands a foreign manifest', async t => {
  const root = await sandbox(t)
  const { packages } = await stageProductionClosure('.', root, ['@anybox/computer-runtime'])
  const names = packages.map(item => item.name)
  assert.ok(names.includes('@anybox/computer-protocol'))
  for (const name of providerWorkspaces) assert.ok(!names.includes('@anybox/' + name))
  const modules = join(root, 'node_modules/@anybox')
  assertOnly(await readFile(join(modules, 'computer-runtime/dist/provider.js'), 'utf8'), process.platform)
  const native = await readdir(join(modules, 'computer-tools/dist/platform'))
  assert.ok(native.includes(process.platform === 'win32' ? 'windows.js' : 'posix.js'))
  assert.ok(!native.some(file => file.startsWith(process.platform === 'win32' ? 'posix.' : 'windows.')))
  const peer = process.platform === 'win32' ? 'macos' : 'windows'
  await writeFile(join(root, 'consumer.mjs'), `
    import assert from 'node:assert/strict'
    import { createWorkerToolset, workerPlatform } from '@anybox/computer-runtime'
    import { createNativeComputerToolManifest, parseNativeComputerToolManifest } from '@anybox/computer-protocol'
    const { toolManifest, native } = createWorkerToolset()
    assert.equal(workerPlatform, process.platform)
    assert.ok(toolManifest.tools.some(tool => tool.toolId === 'codex.apply_patch'))
    const report = createNativeComputerToolManifest([{ toolId: '${peer}.system_info', version: '1',
      definition: { name: '${peer}_system_info', parameters: { type: 'object' } } }])
    assert.deepEqual(parseNativeComputerToolManifest(JSON.parse(JSON.stringify(report))), report)
    assert.equal(native.has('${peer}_system_info'), false)
  `)
  await promisify(execFile)(process.execPath, ['consumer.mjs'], { cwd: root, env: { ...process.env, NODE_PATH: '' } })
  await assert.rejects(stageProductionClosure('.', root, ['@anybox/computer-' + peer]), /Unbundled Computer provider/)
})
