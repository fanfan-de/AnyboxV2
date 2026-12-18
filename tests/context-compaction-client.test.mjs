import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPendingStore, createSessionController } from '../packages/app-harness/dist/web/session-client.js'
import { createRunChangeClient } from '../packages/app-harness/dist/web/run-change-client.js'
import { contextCompactionAction } from '../packages/app-harness/dist/web/context-usage.js'
import { sessionTrajectory } from '../packages/app-harness/dist/web/trajectory.js'
import { messageFor, runFailureHint } from '../packages/app-harness/dist/web/client-errors.js'

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const settle = async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve() }
const apiError = (status, code) => Object.assign(new Error(code), { status, code })
const record = { id: 'compaction-1', sessionId: 's', coveredNodeId: 'n1', instructionVersion: 1, modelId: 'model', modelRevision: 1,
  protocolId: 'chat-completions', tokensBefore: 9_000, tokensAfter: 300, createdAt: 'now' }

/** A scripted execution device: two completed turns, the second started from a summary. */
function fixture({ supported = true } = {}) {
  const storage = new Map(), calls = [], renders = []
  const nodes = [{ id: 'n1', sessionId: 's', parentId: null, input: 'first', output: 'one', sourceRunId: 'r1' },
    { id: 'n2', sessionId: 's', parentId: 'n1', input: 'second', output: 'two', sourceRunId: 'r2' }]
  const run = (id, parentNodeId, extra = {}) => ({ id, sessionId: 's', input: id, status: 'completed', revision: 1, createdAt: id,
    history: { kind: 'tree', parentNodeId }, resultNodeId: id === 'r1' ? 'n1' : 'n2', ...extra })
  const state = { runs: [run('r1', null), run('r2', 'n1', { compactionId: 'compaction-1' })], status: new Map(), summary: 'Stored summary', submit: undefined }
  const api = async (url, body) => {
    calls.push([body === undefined ? 'GET' : 'POST', url])
    const path = url.split('?')[0]
    if (path === '/sessions/s') return { id: 's', projectId: 'p', agentId: 'assistant', modelId: 'model', historyMode: 'native-local-v1', protocolId: 'chat-completions' }
    if (path === '/sessions/s/runs' && body === undefined) return state.runs
    if (path === '/sessions/s/runs') return state.submit(body)
    const compaction = /^\/sessions\/s\/nodes\/([^/]+)\/compaction(\/cancel)?$/.exec(path)
    if (compaction) {
      if (!supported) throw apiError(404, 'not-found')
      if (body !== undefined) state.status.set(compaction[1], compaction[2] ? { state: 'none' } : { state: 'running', startedAt: 'now' })
      return state.status.get(compaction[1]) ?? { state: 'none' }
    }
    if (path === '/sessions/s/compactions/compaction-1') {
      if (state.summary === undefined) throw apiError(503, 'service-unavailable')
      return { ...record, summary: state.summary }
    }
    const node = /^\/sessions\/s\/nodes\/([^/]+)\/path$/.exec(path)
    if (node) { const index = nodes.findIndex(value => value.id === node[1]); return node[1] === 'root' ? [] : nodes.slice(0, index + 1) }
    if (path === '/sessions/s/nodes') return { nodes: [] }
    if (/^\/runs\/[^/]+\/events$/.test(path)) return []
    if (/by-key/.test(path)) throw apiError(404, 'not-found')
    throw new Error(`unexpected ${url}`)
  }
  const controller = createSessionController({ sessionId: 's', projectId: 'p' }, {
    api, pending: createPendingStore({ getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }),
    messageFor, newId: () => `key-${calls.length}`, hidden: () => false, schedule: () => 0, clear() {}, missing: () => assert.fail('unexpected missing'),
    position: { viewNodeId: 'n2' },
  })
  const load = async () => { controller.attach(() => renders.push(controller.snapshot())); await controller.refresh(); await settle() }
  const requests = pattern => calls.filter(([, url]) => pattern.test(url))
  return { controller, state, calls, renders, load, requests }
}

test('the controller reads the viewed node status and the summaries its visible turns started from', async () => {
  const f = fixture()
  await f.load()
  let state = f.controller.snapshot()
  assert.deepEqual(state.compaction, { state: 'none' })
  assert.deepEqual([...state.summaries], [['compaction-1', 'Stored summary']])
  assert.equal(state.compacting, false); assert.equal(state.contextLimit, false)
  assert.equal(f.requests(/\/compactions\/compaction-1$/).length, 1)

  // A refresh re-reads the status but never the immutable summary.
  await f.controller.refresh(); await settle()
  assert.equal(f.requests(/\/compactions\/compaction-1$/).length, 1)
  assert.ok(f.requests(/\/nodes\/n2\/compaction$/).length >= 2)

  // The session start has no node to summarize and asks the device nothing.
  const before = f.requests(/\/compaction$/).length
  await f.controller.navigate(null); await settle()
  state = f.controller.snapshot()
  assert.equal(state.compaction, undefined)
  assert.equal(f.requests(/\/compaction$/).length, before)
  await f.controller.compactContext()
  assert.equal(f.requests(/\/compaction$/).filter(([method]) => method === 'POST').length, 0)
  f.controller.dispose()
})

test('manual compaction starts, follows change hints and can be cancelled', async () => {
  const f = fixture()
  await f.load()
  await f.controller.compactContext()
  assert.deepEqual(f.calls.at(-1), ['POST', '/sessions/s/nodes/n2/compaction'])
  assert.equal(f.controller.snapshot().compaction.state, 'running')
  await f.controller.compactContext()
  assert.equal(f.requests(/\/nodes\/n2\/compaction$/).filter(([method]) => method === 'POST').length, 1, 'a running generation is not started twice')

  // A hint for another node changes nothing here; one for this node re-reads the durable status.
  f.state.status.set('n2', { state: 'completed', compaction: { ...record, coveredNodeId: 'n2' } })
  const reads = f.requests(/\/nodes\/n2\/compaction$/).length
  f.controller.notifyCompaction('n1', 'completed'); await settle()
  assert.equal(f.requests(/\/nodes\/n2\/compaction$/).length, reads)
  f.controller.notifyCompaction('n2', 'completed'); await settle()
  assert.equal(f.controller.snapshot().compaction.state, 'completed')
  await f.controller.compactContext()
  assert.equal(f.requests(/\/nodes\/n2\/compaction$/).filter(([method]) => method === 'POST').length, 1, 'a stored summary is never regenerated')

  f.state.status.set('n2', { state: 'running', startedAt: 'now' })
  f.controller.notifyCompaction('n2', 'running'); await settle()
  await f.controller.cancelCompaction()
  assert.deepEqual(f.calls.at(-1), ['POST', '/sessions/s/nodes/n2/compaction/cancel'])
  assert.deepEqual(f.controller.snapshot().compaction, { state: 'none' })
  await f.controller.cancelCompaction()
  assert.equal(f.requests(/\/cancel$/).length, 1)
  f.controller.dispose()
})

test('a refused submission keeps its input and names the limit; a waiting one reports the summary in progress', async () => {
  const f = fixture()
  await f.load()
  f.controller.setDraft('a very long question')
  f.state.submit = () => { throw apiError(413, 'context-window-exceeded') }
  await f.controller.submit(); await settle()
  let state = f.controller.snapshot()
  assert.equal(state.contextLimit, true)
  assert.match(state.notice, /上下文上限/)
  assert.equal(state.draft, 'a very long question', 'the refused input is restored as the draft')
  assert.equal(state.pending, undefined)
  assert.equal(state.busy, false)

  // While the device summarizes the parent, the open submission is marked as waiting on it.
  const accepted = deferred()
  f.state.submit = () => accepted.promise
  const submitting = f.controller.submit()
  await settle()
  assert.equal(f.controller.snapshot().contextLimit, false)
  assert.equal(f.controller.snapshot().compacting, false)
  f.controller.notifyCompaction('n1', 'running')
  assert.equal(f.controller.snapshot().compacting, false, 'a summary of another node is unrelated')
  f.controller.notifyCompaction('n2', 'running')
  assert.equal(f.controller.snapshot().compacting, true)
  f.controller.notifyCompaction('n2', 'completed')
  assert.equal(f.controller.snapshot().compacting, false)
  f.controller.notifyCompaction('n2', 'running')
  accepted.resolve({ id: 'r3', sessionId: 's', input: 'a very long question', status: 'running', revision: 1, createdAt: 'r3',
    history: { kind: 'tree', parentNodeId: 'n2' }, compactionId: 'compaction-2' })
  await submitting; await settle()
  state = f.controller.snapshot()
  assert.equal(state.compacting, false)
  assert.equal(state.runs.find(run => run.id === 'r3').compactionId, 'compaction-2')
  f.controller.dispose()
})

test('an older device without the route and an unreadable summary degrade without blocking the session', async () => {
  const old = fixture({ supported: false })
  await old.load()
  assert.equal(old.controller.snapshot().compaction, undefined)
  const reads = old.requests(/\/compaction$/).length
  assert.equal(reads, 1)
  await old.controller.refresh(); await settle()
  old.controller.notifyCompaction('n2', 'completed'); await settle()
  await old.controller.compactContext()
  assert.equal(old.requests(/\/compaction$/).length, reads, 'an unsupported device is not asked again')
  assert.equal(old.controller.snapshot().loading, false)
  old.controller.dispose()

  const unreadable = fixture()
  unreadable.state.summary = undefined
  await unreadable.load()
  assert.deepEqual([...unreadable.controller.snapshot().summaries], [['compaction-1', null]])
  assert.equal(unreadable.controller.snapshot().notice, '')
  unreadable.controller.dispose()
})

test('change hints are validated before they reach a session', () => {
  let handlers
  const hints = []
  const client = createRunChangeClient({ open(_url, value) { handlers = value; return { close() {} } }, refresh() {}, connected() {},
    compaction: (...hint) => hints.push(hint) })
  client.update(['s'])
  handlers.ready()
  for (const data of ['not json', 'null', '{"sessionId":"other","nodeId":"n","state":"running"}', '{"sessionId":"s","nodeId":"","state":"running"}',
    '{"sessionId":"s","nodeId":"n","state":"deleted"}', '{"sessionId":"s","nodeId":5,"state":"running"}']) handlers.compaction(data)
  assert.deepEqual(hints, [])
  for (const state of ['running', 'failed', 'none', 'completed']) handlers.compaction(JSON.stringify({ sessionId: 's', nodeId: 'n', state }))
  assert.deepEqual(hints, ['running', 'failed', 'none', 'completed'].map(state => ['s', 'n', state]))
  client.dispose()
  handlers.compaction('{"sessionId":"s","nodeId":"n","state":"running"}')
  assert.equal(hints.length, 4, 'a disposed client delivers nothing')
})

test('the composer action is offered only for a viewed node of a writable session', () => {
  const state = extra => ({ session: { historyMode: 'native-local-v1' }, position: { viewNodeId: 'n' }, loading: false, compaction: { state: 'none' }, ...extra })
  assert.equal(contextCompactionAction(state()).state, 'idle')
  for (const hidden of [{ compaction: undefined }, { session: undefined }, { session: { historyMode: 'dialogue-v1' } }, { loading: true },
    { session: { historyMode: 'native-local-v1', archivedAt: 'now' } }, { position: { viewNodeId: null } }]) {
    assert.deepEqual(contextCompactionAction(state(hidden)), { state: 'hidden', detail: '' })
  }
  assert.equal(contextCompactionAction(state({ compaction: { state: 'running', startedAt: 'now' } })).state, 'running')
  assert.match(contextCompactionAction(state({ compaction: { state: 'completed', compaction: record } })).detail, /约 300 tokens，替代此前约 9,000 tokens/)
  assert.match(contextCompactionAction(state({ compaction: { state: 'failed', category: 'timeout', failedAt: 'now' } })).detail, /模型响应超时/)
  assert.match(messageFor(Object.assign(new Error('x'), { status: 413, code: 'context-window-exceeded' })), /压缩上下文后重发/)
  assert.match(runFailureHint('context-window-exceeded'), /压缩上下文后重发/)
})

test('the trajectory shows the summary as the context a boundary Run began from', () => {
  const run = (id, extra = {}) => ({ id, sessionId: 's', input: `input ${id}`, status: 'completed', revision: 1, createdAt: id,
    history: { kind: 'tree', parentNodeId: null }, ...extra })
  const rows = summaries => sessionTrajectory([run('a'), run('b', { compactionId: 'compaction-1' })], new Map(), new Map(), undefined, summaries)
  const context = summaries => rows(summaries).filter(row => row.role === 'context')
  const [loaded] = context(new Map([['compaction-1', 'The summary text.']]))
  assert.deepEqual({ runId: loaded.runId, label: loaded.label, input: loaded.input, preview: loaded.preview, state: loaded.state },
    { runId: 'b', label: '上下文摘要', input: 'The summary text.', preview: '此前内容已压缩为摘要', state: 'recorded' })
  assert.match(context(new Map())[0].input, /正在读取摘要正文/)
  assert.match(context(undefined)[0].input, /正在读取摘要正文/)
  assert.match(context(new Map([['compaction-1', null]]))[0].input, /暂时无法读取/)
  // The row precedes the Run's own user input, and Runs without a summary gain nothing.
  const ordered = rows(new Map()).filter(row => row.runId === 'b').map(row => row.role)
  assert.deepEqual(ordered.slice(0, 2), ['context', 'user'])
  assert.equal(rows(new Map()).filter(row => row.runId === 'a' && row.role === 'context').length, 0)
})
