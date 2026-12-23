import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readModelsJsonFile } from '../dist/json-record-reader.js'

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'models-json-reader-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return join(directory, 'models.json')
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

test('legacy layouts stream just the two history arrays in file order and hash the original bytes', async t => {
  const path = await temporary(t)
  for (const schemaVersion of [1, 2, 3]) {
    const providers = schemaVersion === 1 ? 'connections' : 'providerSettings'
    const models = schemaVersion === 3 ? 'modelSettings' : 'configurations'
    const input = {
      history: {
        models: [{ id: 'm', text: '[,] } " \\ \r\n', nested: [true, null, { history: { models: [{}] } }] }, { id: 'm2' }],
        [providers]: [{ id: 'a' }], providers: [{ id: 'p' }], [models]: [{ id: 's', value: [3, 0, false] }],
      },
      [models]: [{ id: 's' }], [providers]: [], providers: [{ id: 'p' }], models: [{ id: 'm' }],
      tombstones: { [providers]: ['old'], [models]: [] }, schemaVersion,
    }
    const text = '\uFEFF\r\n' + JSON.stringify(input, null, schemaVersion === 1 ? 0 : 2).replaceAll('\n', '\r\n')
      .replace('"history"', '"hist\\u006fry"').replace('"models"', '"m\\u006fdels"') + ' \t\r\n'
    await writeFile(path, text)
    const seen = []
    const result = await readModelsJsonFile(path, (kind, record) => seen.push([kind, record]))
    assert.equal(result.digest, digest(text))
    assert.deepEqual(seen, [['models', input.history.models[0]], ['models', input.history.models[1]], ['providers', input.history.providers[0]]])
    assert.deepEqual(result.document, { ...input, history: { ...input.history, models: [], providers: [] } })
  }
})

test('missing or non-array history fields are left intact for schema validation', async t => {
  const path = await temporary(t)
  for (const text of ['{}', '{"history":null}', '{"history":{"providers":false,"models":{}}}',
    '{"history":{"providers":[]}}', '{"history":{"models":[],"other":1e-5},"__proto__":{"x":true}}']) {
    await writeFile(path, text)
    const result = await readModelsJsonFile(path, () => assert.fail('unexpected callback'))
    assert.deepEqual(result.document, JSON.parse(text))
  }
})

test('records spanning multiple chunks tolerate split UTF-8, escape sequences, keys and separators', async t => {
  const path = await temporary(t), chunk = 64 * 1024
  const prefix = '{"history":{"models":[{"name":"'
  let text = ' '.repeat(chunk - 5) + prefix
  for (const piece of ['🦊', '\\"', '\\\\', '\\u4e2d', '你好']) {
    text += 'x'.repeat(chunk - 1 - Buffer.byteLength(text) % chunk) + piece
  }
  text += '"},\n\t{"name":"ok"}],"providers":[]}, "models":[-1.23e+2, null, "foo"]}'
  const expected = JSON.parse(text)
  await writeFile(path, text)
  const records = []
  const { document, digest: actual } = await readModelsJsonFile(path, (kind, value) => {
    assert.equal(kind, 'models')
    records.push(value)
  })
  assert.equal(actual, digest(text))
  assert.deepEqual(records, expected.history.models)
  assert.deepEqual(document, { ...expected, history: { models: [], providers: [] } })
})

test('a long minified history yields to other work between the first and final callback', async t => {
  const path = await temporary(t), count = 12_000
  const row = JSON.stringify({ name: 'x'.repeat(100) })
  const text = '{"history":{"providers":[' + (row + ',').repeat(count - 1) + row + ']}}'
  await writeFile(path, text)
  let seen = 0, yielded = false, yieldedDuringRead = false
  const result = await readModelsJsonFile(path, kind => {
    assert.equal(kind, 'providers')
    if (++seen === 1) setImmediate(() => { yielded = true })
    if (seen === count) yieldedDuringRead = yielded
  })
  assert.equal(seen, count)
  assert.equal(yieldedDuringRead, true)
  assert.deepEqual(result, { document: { history: { providers: [] } }, digest: digest(text) })
})

test('invalid UTF-8, truncation, malformed JSON and repeated structural keys fail without exposing input', async t => {
  const path = await temporary(t)
  const invalid = [
    '', ' ', '{', '{}{}', '{}\u00a0', '{"private-data":1}garbage', '{"a" 1}', '{"a":1 "b":2}',
    '{"a":}', '{"a":1,}', '{"a":01}', '{"a":"\\x"}', '{"a":"private-data\n"}', '{"a":true',
    '{"history":{"models":[{]}}', '{"history":{"models":[1,]}}', '{"history":{"models":[1 2]}}',
    '{"history":{"models":[,1]}}', '{"history":{"models":[{}{}]}}', '{"history":{"models":[{"name":"private-data',
    '{"history":{"models":[{}]}} trailing', '{"history":{},"hist\\u006fry":{}}',
    '{"history":{"models":[{}],"m\\u006fdels":[]}}', '{"tombstones":{"providers":[],"providers":[]}}',
    '{"schemaVersion":1,"schemaVersion":3}',
    Buffer.concat([Buffer.from('{"a":"private-data'), Buffer.from([0xc0, 0x80]), Buffer.from('"}')]),
    Buffer.concat([Buffer.from('{}'), Buffer.from([0xf0, 0x9f])]),
  ]
  for (const bytes of invalid) {
    await writeFile(path, bytes)
    await assert.rejects(readModelsJsonFile(path, () => {}), error =>
      error.code === 'invalid-config' && !String(error).includes('private-data') && !error.cause)
  }
})

test('file and callback errors are sanitized, stop delivery and release the file', async t => {
  const path = await temporary(t)
  await assert.rejects(readModelsJsonFile(path, () => {}), error => error.code === 'storage-unavailable' && !String(error).includes(path))
  await writeFile(path, '{"history":{"models":[{},{}]}}')
  let received = 0
  await assert.rejects(readModelsJsonFile(path, () => {
    received++
    throw new Error('private-data')
  }), error => error.code === 'storage-unavailable' && !String(error).includes('private-data'))
  assert.equal(received, 1)
  await rm(path)
})
