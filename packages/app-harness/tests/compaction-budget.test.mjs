import assert from 'node:assert/strict'
import { test } from 'node:test'
import { contextBudget, contextPressure } from '../dist/core/compaction/budget.js'

test('the soft threshold is the smaller of 75% and 200,000 tokens, and the hard threshold is 90%', () => {
  assert.deepEqual(contextBudget(128_000), { limit: 128_000, soft: 96_000, hard: 115_200 })
  assert.deepEqual(contextBudget(200_000), { limit: 200_000, soft: 150_000, hard: 180_000 })
  // A large window is compacted on the absolute value long before its ratio.
  assert.deepEqual(contextBudget(1_000_000), { limit: 1_000_000, soft: 200_000, hard: 900_000 })
  assert.deepEqual(contextBudget(1), { limit: 1, soft: 0, hard: 0 })
  assert.ok(Object.isFrozen(contextBudget(128_000)))
})

test('an unknown or invalid limit has no budget', () => {
  for (const limit of [undefined, null, 0, -1, 1.5, NaN, Infinity, '128000', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(contextBudget(limit), undefined)
  }
})

test('pressure moves through the fixed thresholds and is unknown without a budget or estimate', () => {
  const budget = contextBudget(100_000)
  assert.deepEqual([0, 74_999, 75_000, 89_999, 90_000, 99_999, 100_000, 250_000].map(tokens => contextPressure(budget, tokens)),
    ['below', 'below', 'soft', 'soft', 'hard', 'hard', 'exceeded', 'exceeded'])
  assert.equal(contextPressure(undefined, 1_000_000), 'unknown')
  for (const estimate of [undefined, -1, 1.5, NaN, Infinity]) assert.equal(contextPressure(budget, estimate), 'unknown')
  // Between the absolute soft value and the hard ratio a large window only compacts in the background.
  const large = contextBudget(1_000_000)
  assert.equal(contextPressure(large, 199_999), 'below')
  assert.equal(contextPressure(large, 200_000), 'soft')
  assert.equal(contextPressure(large, 899_999), 'soft')
  assert.equal(contextPressure(large, 900_000), 'hard')
})
