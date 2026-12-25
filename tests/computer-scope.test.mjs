import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computerScopeAllowsTool } from '../packages/app-harness/dist/core/unit/domain.js'

test('Computer tool grants reject empty selections and preserve explicit stable tool IDs', () => {
  const scope = { kind: 'computer', projects: 'all', tools: ['apply_patch'] }
  assert.equal(computerScopeAllowsTool(scope, 'apply_patch'), true)
  assert.equal(computerScopeAllowsTool(scope, 'bash'), false)
  assert.equal(computerScopeAllowsTool({ ...scope, tools: [] }, 'bash'), false)
  assert.equal(computerScopeAllowsTool({ ...scope, tools: 'all' }, 'bash'), true)
  assert.equal(computerScopeAllowsTool(null, 'bash'), false)
  assert.equal(computerScopeAllowsTool({ kind: 'models', access: 'manage', configurations: 'all' }, 'bash'), false)
})
