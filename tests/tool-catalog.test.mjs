import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listTools, getToolById, createToolSelection, validateToolSelection, validateLibraryArguments, defaultToolIds, legacyToolSelection } from '../packages/app-harness/dist/core/tool/catalog.js'
import { bashToolDefinition } from '@anybox/computer-tools/bash'
import { applyPatchToolDefinition } from '@anybox/computer-tools/apply-patch'

test('the built-in catalog uses one public name per tool and leaves Bash opt-in', () => {
  const tools = listTools()
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'apply_patch', 'bash', 'edit_file', 'exec_command', 'glob', 'grep', 'read_file', 'view_image', 'write_file', 'write_stdin',
  ])
  assert.ok(tools.every(tool => tool.toolId === tool.name && tool.name === tool.definition.name && !('source' in tool)))
  assert.deepEqual(new Set(tools.map(tool => tool.toolId)), new Set([...defaultToolIds, 'bash']))
  assert.equal(defaultToolIds.length, 9)
  assert.equal(defaultToolIds.includes('bash'), false)
  const chosen = createToolSelection(['edit_file', 'grep', 'bash'])
  assert.deepEqual(chosen.tools.map(tool => tool.definition.name).sort(), ['bash', 'edit_file', 'grep'])
  assert.ok(Object.isFrozen(chosen.tools[0].definition.parameters))
})

test('tool dependency validation does not silently alter the selected IDs', () => {
  assert.throws(() => createToolSelection(['exec_command']), /dependency/)
  assert.throws(() => createToolSelection(['write_stdin']), /dependency/)
  assert.deepEqual(createToolSelection(['write_stdin', 'exec_command']).tools.map(tool => tool.toolId), ['exec_command', 'write_stdin'])
  assert.deepEqual(createToolSelection([]).tools, [])
  assert.throws(() => createToolSelection(['unknown-tool']))
})

test('selection snapshots pin exact immutable definitions and dependencies', () => {
  assert.deepEqual(legacyToolSelection.tools.map(tool => tool.toolId), ['bash', 'apply_patch'])
  assert.deepEqual(legacyToolSelection.tools.map(tool => tool.definition), [bashToolDefinition, applyPatchToolDefinition])
  assert.deepEqual(validateToolSelection(structuredClone(createToolSelection())), createToolSelection())
  const changed = structuredClone(createToolSelection())
  changed.tools[0].definition.description = 'changed tool'
  assert.throws(() => validateToolSelection(changed))
  const version = structuredClone(createToolSelection())
  version.tools[0].version = 'unrecognized'
  assert.throws(() => validateToolSelection(version))
  const missing = structuredClone(createToolSelection())
  missing.tools = missing.tools.filter(tool => tool.toolId !== 'write_stdin')
  assert.throws(() => validateToolSelection(missing))
  assert.throws(() => validateToolSelection({ schemaVersion: 1, tools: [legacyToolSelection.tools[0], legacyToolSelection.tools[0]] }))
})

test('an undeclared tool ID cannot select or validate a built-in declaration by its call name', () => {
  const snapshot = structuredClone(createToolSelection(['read_file']))
  snapshot.tools[0].toolId = 'other.read_file'
  assert.equal(getToolById('other.read_file'), undefined)
  assert.throws(() => createToolSelection(['other.read_file']), /unknown tool/)
  assert.throws(() => validateToolSelection(snapshot), /invalid tool selection/)
})

test('tool argument validation rejects unsupported modes and invalid arguments', () => {
  assert.deepEqual(validateLibraryArguments('apply_patch', { patch: 'text' }), { patch: 'text' })
  assert.throws(() => validateLibraryArguments('apply_patch', { patch: 42 }))
  assert.throws(() => validateLibraryArguments('bash', { command: '   ' }))
  assert.deepEqual(validateLibraryArguments('exec_command', { cmd: 'pwd' }), { cmd: 'pwd' })
  assert.throws(() => validateLibraryArguments('exec_command', { cmd: 'pwd', tty: true }))
  assert.throws(() => validateLibraryArguments('write_stdin', { session_id: '1' }))
  assert.throws(() => validateLibraryArguments('read_file', { file_path: 'a', offset: 0 }))
  assert.throws(() => validateLibraryArguments('edit_file', { file_path: 'a', old_string: '', new_string: 'b' }))
  assert.throws(() => validateLibraryArguments(null, {}))
  assert.throws(() => validateLibraryArguments('edit_file', { file_path: 'x', old_string: 'old', new_string: undefined }))
  assert.throws(() => validateLibraryArguments('grep', { pattern: 'x', include: '*.ts' }))
})
