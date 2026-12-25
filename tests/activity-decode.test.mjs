import assert from 'node:assert/strict'
import test from 'node:test'
import { mapResourceIds, scopedId } from '../packages/app-harness/dist/web/harness-client.js'
import { decodeOverview, decodeStages } from '../packages/app-harness/dist/web/protocols/activity-decode.js'

const frame = { envelopeVersion: 1, viewSchemaVersion: 2, sessionId: 's', runId: 'r', protocolId: 'chat-completions',
  status: 'committed', viewRevision: 7, exchanges: [] }
const envelope = { version: 1, sessionId: 's', runId: 'r', protocolId: frame.protocolId, status: frame.status,
  revision: frame.viewRevision, latestExchangeId: 'answer' }
const position = (record, block) => ({ record, block, sub: 0, exchangeId: 'ex-' + record, blockId: 'block-' + block })
const call = record => ({ ...position(record, 2), requestId: 'call-' + record, name: 'bash', occurrence: 0 })
const progress = { kind: 'content', page: { fields: [], snapshot: { ...frame,
  exchanges: [{ id: 'ex-2', blocks: [{ id: 'block-1', type: 'chat.content', text: 'Working' }] }] } } }
const first = { kind: 'process', first: position(1, 0), last: position(2, 0), reasoning: 2, callStart: 0, callCount: 1 }
const second = { kind: 'process', first: position(2, 2), last: position(3, 0), reasoning: 1, callStart: 1, callCount: 1 }
const parent = { kind: 'process', first: first.first, last: second.last, whole: true, staged: true,
  reasoning: 3, calls: [call(1), call(2)] }
const stages = { ...envelope, offset: 0, total: 3, segments: [first, progress, second] }

test('a stage window borrows the already scoped tool coordinates of its parent, including a cold jump', () => {
  const scope = value => scopedId('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', value)
  const remote = value => mapResourceIds(value, scope)
  const model = remote(frame)
  const [whole] = decodeOverview(remote({ ...envelope, segments: [parent, progress] }), model).segments
  assert.equal(whole.staged, true)
  const page = decodeStages(remote(stages), model, whole)
  const [a, text, b] = page.segments
  assert.equal(a.calls[0], whole.calls[0])
  assert.equal(b.calls[0], whole.calls[1])
  assert.equal(b.first.exchangeId, scope('ex-2'))
  assert.equal(b.calls[0].blockId, scope('block-2'))
  assert.equal(b.calls[0].requestId, 'call-2')
  assert.equal(text.page.snapshot.exchanges[0].id, b.first.exchangeId)
  assert.deepEqual(decodeStages(remote({ ...stages, segments: [second], offset: 2 }), model, whole),
    { offset: 2, total: 3, segments: [b] })
})

test('a stage cannot claim a different run, revision, parent range, or set of calls', () => {
  for (const change of [
    { runId: 'other' }, { revision: 6 }, { total: 2 }, { offset: -1 }, { older: 1 },
    { total: 25, segments: Array(25).fill(progress) },
    { segments: [second, progress, first] }, { segments: [first, progress, { ...second, last: position(3, 1) }] },
    { segments: [first, { ...progress, page: { ...progress.page, snapshot: { ...progress.page.snapshot, viewRevision: 2 } } }, second] },
  ]) assert.equal(decodeStages({ ...stages, ...change }, frame, parent), undefined)
  for (const change of [
    { callStart: 1 }, { callCount: 0 }, { callCount: 2 }, { callCount: 0.5 }, { reasoning: 1 }, { whole: true }, { staged: true },
    { calls: [call(1)] }, { first: { ...first.first, exchangeId: 'wrong' } }, { first: { ...first.first, blockId: 'wrong' } },
  ]) assert.equal(decodeStages({ ...stages, segments: [{ ...first, ...change }, progress, second] }, frame, parent), undefined)
  assert.equal(decodeStages(stages, frame, { ...parent, staged: undefined }), undefined)
  assert.equal(decodeOverview(stages, frame), undefined)
})

test('ordinary windows can contain only content and never mix a whole turn with pagination', () => {
  const page = { ...envelope, segments: [progress] }
  assert.equal(decodeOverview(page, frame).segments[0].kind, 'content')
  assert.equal(decodeOverview({ ...page, older: 9 }, frame).older, 9)
  for (const older of [0, -1, 1.5, '2']) assert.equal(decodeOverview({ ...page, older }, frame), undefined)
  assert.equal(decodeOverview({ ...page, older: 1, segments: [parent, progress] }, frame), undefined)
  assert.equal(decodeOverview({ ...page, segments: [{ ...parent, whole: undefined }] }, frame), undefined)
})

test('a reasoning-only stage keeps the history cursor without consuming any tool calls', () => {
  const last = { ...second.last, sub: 42 }
  const reasoning = { ...second, first: last, last, callCount: 0 }
  const turn = { ...parent, last, calls: [call(1)] }
  const page = { ...stages, segments: [first, progress, reasoning] }
  const span = decodeStages(page, frame, turn).segments[2]
  assert.deepEqual(span.calls, [])
  assert.equal(span.last.sub, 42)
  assert.equal(decodeStages(page, frame, { ...turn, calls: parent.calls }), undefined)
})
