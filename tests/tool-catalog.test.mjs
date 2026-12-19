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
  assert.ok(tools.every(tool => tool.name === tool.definition.name && !('source' in tool)))
  assert.deepEqual(new Set(tools.map(tool => tool.toolId)), new Set([...defaultToolIds, 'anybox.bash']))
  assert.equal(defaultToolIds.length, 9)
  assert.equal(defaultToolIds.includes('anybox.bash'), false)
  const chosen = createToolSelection(['claude-code.Edit', 'claude-code.Grep', 'anybox.bash'])
  assert.deepEqual(chosen.tools.map(tool => tool.definition.name).sort(), ['bash', 'edit_file', 'grep'])
  assert.ok(Object.isFrozen(chosen.tools[0].definition.parameters))
})

test('tool dependency validation does not silently alter the selected IDs', () => {
  assert.throws(() => createToolSelection(['codex.exec_command']), /dependency/)
  assert.throws(() => createToolSelection(['codex.write_stdin']), /dependency/)
  assert.deepEqual(createToolSelection(['codex.write_stdin', 'codex.exec_command']).tools.map(tool => tool.toolId), ['codex.exec_command', 'codex.write_stdin'])
  assert.deepEqual(createToolSelection([]).tools, [])
  assert.throws(() => createToolSelection(['unknown-tool']))
})

test('selection snapshots pin exact immutable definitions and keep existing contracts intact', () => {
  assert.deepEqual(legacyToolSelection.tools.map(tool => tool.definition), [bashToolDefinition, applyPatchToolDefinition])
  assert.deepEqual(validateToolSelection(structuredClone(createToolSelection())), createToolSelection())
  const changed = structuredClone(createToolSelection())
  changed.tools[0].definition.description = 'changed tool'
  assert.throws(() => validateToolSelection(changed))
  const version = structuredClone(createToolSelection())
  version.tools[0].version = 'unrecognized'
  assert.throws(() => validateToolSelection(version))
  const missing = structuredClone(createToolSelection())
  missing.tools = missing.tools.filter(tool => tool.toolId !== 'codex.write_stdin')
  assert.throws(() => validateToolSelection(missing))
  assert.throws(() => validateToolSelection({ schemaVersion: 1, tools: [legacyToolSelection.tools[0], legacyToolSelection.tools[0]] }))
})

test('a pre-rename Read snapshot retains its exact declaration without making the old name selectable', () => {
  const previous = { schemaVersion: 1, tools: [{ toolId: 'claude-code.Read', version: '1.0.0', definition: {
    name: 'claude_code_Read',
    description: 'Read an ordinary UTF-8 text file using one-based offset and optional line limit, or a static JPEG, PNG or WebP image. Does not follow symbolic links. PDF and notebooks are unsupported.',
    parameters: { type: 'object', properties: {
      file_path: { type: 'string' }, offset: { type: 'integer', minimum: 1, maximum: 2147483647 }, limit: { type: 'integer', minimum: 1, maximum: 10000 },
    }, required: ['file_path'], additionalProperties: false },
  } }] }
  assert.deepEqual(validateToolSelection(structuredClone(previous)), previous)
  const current = createToolSelection(['claude-code.Read'])
  assert.equal(current.tools[0].definition.name, 'read_file')
  const altered = structuredClone(previous)
  altered.tools[0].definition.parameters.properties.offset.minimum = 0
  assert.throws(() => validateToolSelection(altered))
  for (const retired of ['deepseek-harness.read', 'claude-code.Bash', 'anybox.apply_patch']) {
    assert.throws(() => createToolSelection([retired]))
  }
})

test('current and historical schemas reject unsupported modes and retain their own argument shapes', () => {
  assert.deepEqual(validateLibraryArguments('apply_patch', { patch: 'text' }), { patch: 'text' })
  assert.throws(() => validateLibraryArguments('apply_patch', { patch: 42 }))
  assert.throws(() => validateLibraryArguments('bash', { command: '   ' }))
  assert.deepEqual(validateLibraryArguments('exec_command', { cmd: 'pwd' }), { cmd: 'pwd' })
  assert.throws(() => validateLibraryArguments('exec_command', { cmd: 'pwd', tty: true }))
  assert.throws(() => validateLibraryArguments('write_stdin', { session_id: '1' }))
  assert.throws(() => validateLibraryArguments('read_file', { file_path: 'a', offset: 0 }))
  assert.throws(() => validateLibraryArguments('edit_file', { file_path: 'a', old_string: '', new_string: 'b' }))
  assert.deepEqual(validateLibraryArguments('codex_exec_command', { cmd: 'pwd', tty: false }), { cmd: 'pwd', tty: false })
  assert.throws(() => validateLibraryArguments('codex_exec_command', { cmd: 'pwd', tty: true }))
  assert.throws(() => validateLibraryArguments('claude_code_Bash', { command: 'pwd', run_in_background: true }))
  assert.throws(() => validateLibraryArguments('deepseek_harness_bash', { command: 'pwd' }))
  assert.deepEqual(validateLibraryArguments('deepseek_harness_bash', { description: 'Inspect directory', command: 'pwd', workdir: '/tmp' }), { description: 'Inspect directory', command: 'pwd', workdir: '/tmp' })
  assert.throws(() => validateLibraryArguments('claude_code_Read', { file_path: 'x.pdf', pages: '1' }))
  assert.throws(() => validateLibraryArguments('codex_write_stdin', { session_id: '1' }))
  assert.throws(() => validateLibraryArguments(null, {}))
  assert.throws(() => validateLibraryArguments('claude_code_Edit', { file_path: 'x', old_string: 'old', new_string: undefined }))
  assert.throws(() => validateLibraryArguments('claude_code_Edit', { file_path: 'x', old_string: '', new_string: 'new' }))
  assert.throws(() => validateLibraryArguments('deepseek_harness_grep', { pattern: 'x', include: '!*.ts' }))
  assert.throws(() => validateLibraryArguments('deepseek_harness_grep', { pattern: 'x', include: '*.ts,*.js' }))
})

test('retired planning contracts are excluded from new selections while exact historical snapshots remain valid', () => {
  const retired = ['codex.update_plan', 'claude-code.TodoWrite', 'deepseek-harness.todo_write']
  const historical = { schemaVersion: 1, tools: retired.map(toolId => {
    const tool = getToolById(toolId)
    assert.equal(tool.selectable, false)
    assert.equal(listTools().some(candidate => candidate.toolId === toolId), false)
    assert.equal(defaultToolIds.includes(toolId), false)
    assert.throws(() => createToolSelection([toolId]), /unknown or retired/)
    return { toolId, version: tool.version, definition: structuredClone(tool.definition) }
  }) }
  assert.deepEqual(validateToolSelection(historical), historical)
  const changed = structuredClone(historical)
  changed.tools[0].definition.parameters.additionalProperties = true
  assert.throws(() => validateToolSelection(changed))
  const todo = { todos: [{ content: 'Read file', status: 'in_progress' }] }
  assert.deepEqual(validateLibraryArguments('deepseek_harness_todo_write', todo), todo)
  assert.throws(() => validateLibraryArguments('claude_code_TodoWrite', todo))
  assert.deepEqual(validateLibraryArguments('claude_code_TodoWrite', { todos: [{ ...todo.todos[0], activeForm: 'Reading file' }] }).todos[0].activeForm, 'Reading file')
  assert.throws(() => validateLibraryArguments('codex_update_plan', { plan: [{ step: 'A', status: 'in_progress' }, { step: 'B', status: 'in_progress' }] }))
})
