import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { stageProductionClosure } from '../../../scripts/application-artifacts.mjs'

test('a protocol-only consumer validates a remote directory without a worker or platform catalog', async t => {
  const consumer = await mkdtemp(join(tmpdir(), 'anybox-computer-protocol-'))
  t.after(() => rm(consumer, { recursive: true, force: true }))
  const root = fileURLToPath(new URL('../../..', import.meta.url))
  const { packages } = await stageProductionClosure(root, consumer, ['@anybox/computer-protocol'])
  assert.deepEqual(packages.map(item => item.name).sort(), ['@anybox/computer-protocol', '@anybox/tool-api'])
  const entry = join(consumer, 'index.mjs')
  await writeFile(entry, "export * from '@anybox/computer-protocol'\n")
  const protocol = await import(pathToFileURL(entry))
  const { createNativeComputerToolManifest, parseNativeComputerToolManifest, computerToolTarget } = protocol
  assert.equal('createNativeComputerTools' in protocol, false)
  const tool = { toolId: 'remote.build', version: '7', definition: { name: 'remote_build', parameters: { type: 'object' } } }
  const wire = JSON.parse(JSON.stringify(createNativeComputerToolManifest([tool])))
  const parsed = parseNativeComputerToolManifest(wire)
  assert.deepEqual(parsed, wire)
  wire.tools[0].execute = 'local code'
  assert.equal(parseNativeComputerToolManifest(wire), undefined)
  assert.equal('execute' in parsed.tools[0], false)
  assert.deepEqual(parseNativeComputerToolManifest(createNativeComputerToolManifest([])).tools, [])
  assert.equal(computerToolTarget({ attachmentId: 'attachment', unitId: 'unit', epoch: 5 }), '["attachment","unit",5,"1.0.0"]')
})
