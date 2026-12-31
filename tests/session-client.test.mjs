import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPendingStore, createSessionController, pendingKey } from '../packages/app-harness/dist/web/session-client.js'
import { createDraftStore, draftFromInput } from '../packages/app-harness/dist/web/draft-client.js'
import { deferred } from './helpers/controlled-models.mjs'

function fixture() {
  const storage = new Map(), timers = new Map(), calls = [], rows = new Map(), nodes = new Map(), positions = new Map()
  const store = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }
  const pending = createPendingStore(store)
  let next = 0, hidden = false, interceptor
  const api = async (url, body, signal) => {
    calls.push({ url, body, signal })
    if (interceptor) { const reply = interceptor(url, body, signal); if (reply !== undefined) return reply }
    const parts = url.split('?')[0].split('/').map(decodeURIComponent)
    const sessionId = parts[2]
    if (parts[1] === 'sessions') {
      if (parts.length === 3) return { id: sessionId, projectId: `p-${sessionId}`, agentId: 'assistant', createdAt: '0', modelId: null, historyMode: 'native-local-v1', protocolId: 'chat-completions' }
      if (parts[3] === 'nodes') {
        if (parts[5] === 'path') {
          const path = []; let node = nodes.get(parts[4])
          while (node) { path.unshift(node); node = nodes.get(node.parentId) }
          return path
        }
        const parent = new URL(`http://local${url}`).searchParams.get('parentNodeId')
        return { nodes: [...nodes.values()].filter(node => node.sessionId === sessionId && node.parentId === (parent === 'root' ? null : parent)) }
      }
      if (parts[4] === 'by-key') {
        const run = [...rows.values()].find(run => run.sessionId === sessionId && run.key === parts[5])
        if (!run) throw Object.assign(new Error('not found'), { status: 404, code: 'not-found' })
        return { ...run }
      }
      if (body) {
        let run = [...rows.values()].find(run => run.sessionId === sessionId && run.key === body.idempotencyKey)
        if (!run) { run = { id: `r-${++next}`, sessionId, input: body.input, history: { kind: 'tree', parentNodeId: body.parentNodeId }, key: body.idempotencyKey, status: 'running', revision: 1, createdAt: String(next).padStart(4, '0') }; rows.set(run.id, run) }
        return { ...run }
      }
      return [...rows.values()].filter(run => run.sessionId === sessionId).map(run => ({ ...run }))
    }
    if (parts[1] === 'runs') {
      if (parts[3] === 'events') return []
      const run = rows.get(parts[2])
      if (parts[3] === 'cancel') { run.status = 'cancelled'; run.revision++ }
      return { ...run }
    }
    throw new Error(url)
  }
  const make = (id, extra = {}) => createSessionController({ sessionId: id, projectId: `p-${id}` }, {
    api, pending, messageFor: e => e.message, newId: () => `key-${++next}`,
    hidden: () => hidden, schedule: (callback, ms) => { const id = ++next; timers.set(id, { callback, ms }); return id },
    clear: id => timers.delete(id), missing: () => assert.fail('unexpected missing'),
    savePosition: p => positions.set(id, p), ...extra,
  })
  const load = async controller => { controller.attach(() => {}); await controller.refresh(); await Promise.resolve() }
  const finish = (id, status = 'completed') => {
    const run = rows.get(id); run.status = status; run.revision++
    if (status === 'completed') {
      run.resultNodeId = `node-${id}`; run.output = `answer ${run.input}`
      nodes.set(run.resultNodeId, { id: run.resultNodeId, sessionId: run.sessionId, parentId: run.history.parentNodeId, input: run.input, output: run.output, sourceRunId: id })
    }
  }
  return { make, load, finish, storage, store, timers, calls, rows, nodes, positions, pending,
    intercept: fn => { interceptor = fn }, hide: () => { hidden = true }, show: () => { hidden = false } }
}

const recordedTraceRun = (id, parentNodeId = null) => ({ id, sessionId: 'a', input: `Input ${id}`, status: 'completed', revision: 1,
  createdAt: '2026-10-02T01:00:00.000Z', updatedAt: '2026-10-02T01:00:10.000Z', history: { kind: 'tree', parentNodeId },
  protocolBinding: { protocolId: 'chat-completions' } })
const recordedTraceView = (id, text = 'Recorded model output') => ({ envelopeVersion: 1, viewSchemaVersion: 2,
  protocolId: 'chat-completions', sessionId: 'a', runId: id, viewRevision: 1, status: 'committed',
  exchanges: [{ id: 'exchange', blocks: [{ id: 'text', type: 'chat.content', text }] }] })
const flushReads = () => new Promise(resolve => setImmediate(resolve))
const seedTraceRuns = (f, ids) => ids.forEach((id, index) => f.rows.set(id, { ...recordedTraceRun(id, 'other-parent'), createdAt: `2026-10-02T01:00:0${index}.000Z` }))

async function historyReads(t) {
  const f = fixture(), a = f.make('a'), requests = []
  await f.load(a); t.after(() => a.dispose())
  for (const id of ['one', 'two', 'three', 'four']) a.protocolView(recordedTraceView(id))
  f.intercept((url, _body, signal) => {
    if (!url.includes('/view?')) return
    const gate = deferred()
    requests.push({ url, signal, ...gate })
    return gate.promise // Intentionally delay even after cancellation, as a slow transport may do.
  })
  const read = (id, signal = new AbortController().signal, query = { history: '1' }) =>
    a.readHistory(id, new URLSearchParams(query), signal)
  return { f, a, requests, read }
}

test('history pages and text segments across turns share two slots and release them on errors', async t => {
  const { read, requests } = await historyReads(t)
  const one = read('one'), two = read('two', undefined, { record: '5', block: '1', part: '0', offset: '8000' })
  const three = read('three'), four = read('four')
  await flushReads()
  assert.deepEqual(requests.map(item => item.url), ['/runs/one/view?history=1', '/runs/two/view?record=5&block=1&part=0&offset=8000'])
  requests[1].reject(new Error('offline'))
  await assert.rejects(two, /offline/); await flushReads()
  assert.deepEqual(requests.slice(2).map(item => item.url), ['/runs/three/view?history=1'])
  requests[0].resolve('first'); await flushReads()
  assert.equal(requests[3].url, '/runs/four/view?history=1')
  requests[2].resolve('third'); requests[3].resolve('fourth')
  assert.deepEqual(await Promise.all([one, three, four]), ['first', 'third', 'fourth'])
})

test('history cancellation drops queued work and retains an in-flight slot until the transport exits', async t => {
  const { read, requests } = await historyReads(t)
  const active = new AbortController(), queued = new AbortController()
  await assert.rejects(read('unknown'), { name: 'AbortError' })
  await assert.rejects(read('one', AbortSignal.abort()), { name: 'AbortError' })
  const first = assert.rejects(read('one', active.signal), { name: 'AbortError' })
  const second = read('two')
  const third = assert.rejects(read('three', queued.signal), { name: 'AbortError' })
  const fourth = read('four')
  queued.abort(); await third
  active.abort(); await flushReads()
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(requests[1].signal.aborted, false)
  assert.equal(requests.length, 2)
  requests[0].resolve('stale'); await first; await flushReads()
  assert.deepEqual(requests.slice(2).map(item => item.url), ['/runs/four/view?history=1'])
  requests[1].resolve('second'); requests[2].resolve('fourth')
  assert.deepEqual(await Promise.all([second, fourth]), ['second', 'fourth'])
})

test('detaching invalidates active and queued history reads without cancelling runs or leaking stale results on reattach', async t => {
  const { f, a, read, requests } = await historyReads(t)
  const stale = ['one', 'two', 'three'].map(id => assert.rejects(read(id), { name: 'AbortError' }))
  a.detach()
  await stale[2]
  await assert.rejects(read('four'), { name: 'AbortError' })
  assert.equal(requests.length, 2)
  assert.ok(requests.every(item => item.signal.aborted))
  await f.load(a)
  const fresh = read('one')
  await flushReads()
  assert.equal(requests.length, 2)
  requests[0].resolve('late'); requests[1].resolve('late')
  await Promise.all(stale); await flushReads()
  assert.deepEqual(requests.slice(2).map(item => item.url), ['/runs/one/view?history=1'])
  requests[2].resolve('fresh')
  assert.equal(await fresh, 'fresh')
  assert.equal(f.calls.some(call => call.url.endsWith('/cancel')), false)
})

test('SSE incompatibility shows an upgrade notice once without refreshing or replacing safe history', async t => {
  const f = fixture(), a = f.make('a')
  let emissions = 0; a.attach(() => { emissions++ }); await a.refresh(); await flushReads(); t.after(() => a.dispose())
  a.protocolView(recordedTraceView('history', 'Safe committed history'))
  emissions = 0
  const reads = f.calls.length
  a.incompatibleView('future-run')
  assert.match(a.snapshot().notice, /协议展示版本不兼容.*客户端一起升级/)
  assert.equal(a.snapshot().views.get('history').exchanges[0].blocks[0].text, 'Safe committed history')
  a.incompatibleView('future-run'); a.incompatibleView('another-run')
  assert.equal(emissions, 1); assert.equal(f.calls.length, reads)
  a.detach(); a.incompatibleView('after-detach')
  assert.equal(emissions, 1); assert.equal(f.calls.length, reads)
})

test('visible and searchable history share two read slots across event and view requests', async t => {
  const f = fixture(), waiting = new Map(), arrivals = [], a = f.make('a')
  seedTraceRuns(f, ['one', 'two', 'three', 'four'])
  await f.load(a); t.after(() => a.dispose())
  let inFlight = 0, maximum = 0
  f.intercept(url => {
    if (!/^\/runs\/[^/]+\/(events|view)/.test(url)) return undefined
    const delayed = deferred(); arrivals.push(url); waiting.set(url, delayed)
    inFlight++; maximum = Math.max(maximum, inFlight)
    return delayed.promise.finally(() => { inFlight-- })
  })
  a.setViewMode('runs'); a.setTraceViewport(['one']); a.setTraceSearch('output')
  await flushReads()
  assert.equal(arrivals.length, 2)
  assert.equal(a.snapshot().traceLoading.pending, 4)
  waiting.get('/runs/one/events?afterSeq=0').resolve([]); await flushReads()
  assert.equal(arrivals.at(-1), '/runs/one/view')
  assert.equal(inFlight, 2, 'a view cannot create a third request alongside event reads')
  waiting.get('/runs/one/view').resolve(recordedTraceView('one')); await flushReads()
  assert.equal(arrivals.at(-1), '/runs/three/events?afterSeq=0')
  assert.equal(a.snapshot().traceLoading.loaded, 1)
  a.setTraceSearch(''); a.setTraceViewport([])
  for (const [url, delayed] of waiting) if (!url.includes('/one/')) delayed.resolve(url.endsWith('/view') ? recordedTraceView(url.split('/')[2]) : [])
  await flushReads()
  assert.equal(arrivals.some(url => url.includes('/four/')), false, 'clearing search removes history work that has not started')
  assert.equal(maximum, 2)
  assert.equal(a.snapshot().views.has('one'), true, 'clearing search retains committed cached content')
})

test('focusing a queued run takes priority over remaining search history', async t => {
  const f = fixture(), waiting = new Map(), arrivals = [], a = f.make('a')
  seedTraceRuns(f, ['one', 'two', 'three', 'focus'])
  await f.load(a); t.after(() => a.dispose())
  f.intercept(url => {
    if (url.includes('/events?')) { const delayed = deferred(); waiting.set(url.split('/')[2], delayed); arrivals.push(url.split('/')[2]); return delayed.promise }
    if (url.endsWith('/view')) return recordedTraceView(url.split('/')[2])
  })
  a.setViewMode('runs'); a.setTraceSearch('text'); await flushReads()
  assert.deepEqual(arrivals, ['one', 'two'])
  a.focusRun('focus')
  waiting.get('one').resolve([]); await flushReads()
  assert.deepEqual(arrivals, ['one', 'two', 'focus'])
  a.setTraceSearch('')
  waiting.get('two').resolve([]); waiting.get('focus').resolve([]); await flushReads()
  assert.equal(arrivals.includes('three'), false)
})

test('terminal history and committed SSE views are cached across polls and detach/attach', async t => {
  const f = fixture(), a = f.make('a')
  f.rows.set('history', recordedTraceRun('history', 'other-parent'))
  f.intercept(url => url.endsWith('/history/view') ? recordedTraceView('history') : undefined)
  await f.load(a); t.after(() => a.dispose())
  a.protocolView(recordedTraceView('history', 'Committed SSE output'))
  a.setTraceViewport(['history']); a.setViewMode('runs'); await flushReads()
  assert.equal(a.snapshot().traceLoading.loaded, 1)
  const readCount = () => f.calls.filter(call => call.url.startsWith('/runs/history/')).length
  const before = readCount()
  assert.equal(f.calls.some(call => call.url === '/runs/history/view'), false, 'a committed SSE projection satisfies the view read')
  await a.refresh(); await a.refresh()
  assert.equal(readCount(), before)
  a.detach(); await f.load(a); await flushReads()
  assert.equal(readCount(), before, 'reattaching keeps terminal event and projection caches')
  assert.equal(a.snapshot().views.get('history').status, 'committed')
})

test('a terminal transition discards provisional frames, reads final events, and then stops rereading', async t => {
  const f = fixture(), a = f.make('a'), eventCalls = []
  const run = { ...recordedTraceRun('live'), status: 'running' }; f.rows.set(run.id, run)
  let final = false
  f.intercept(url => {
    if (url.startsWith('/runs/live/events?')) {
      eventCalls.push(url)
      return final ? [{ seq: 1, kind: 'operation-started' }, { seq: 2, kind: 'run-completed' }] : [{ seq: 1, kind: 'operation-started' }]
    }
    if (url === '/runs/live/view') return { ...recordedTraceView('live', final ? 'final output' : 'partial output'), status: final ? 'committed' : 'provisional' }
  })
  await f.load(a); t.after(() => a.dispose())
  a.protocolView({ ...recordedTraceView('live', 'SSE provisional'), viewRevision: 2, status: 'provisional' })
  assert.equal(a.snapshot().views.get('live').status, 'provisional')
  run.status = 'completed'; run.revision = 2; final = true
  await a.refresh(); await flushReads()
  assert.equal(a.snapshot().views.get('live').status, 'committed')
  assert.equal(a.snapshot().views.get('live').exchanges[0].blocks[0].text, 'final output')
  assert.deepEqual(a.snapshot().events.get('live').map(event => event.seq), [1, 2], 'incremental reads do not duplicate a repeated event')
  assert.match(eventCalls.at(-1), /afterSeq=1$/)
  const count = eventCalls.length; await a.refresh()
  assert.equal(eventCalls.length, count)
  a.protocolView({ ...recordedTraceView('live', 'late stale SSE'), viewRevision: 99, status: 'provisional' })
  assert.equal(a.snapshot().views.get('live').exchanges[0].blocks[0].text, 'final output')
})

test('failed history remains distinguishable from unloaded history and supports explicit retry', async t => {
  const f = fixture(), a = f.make('a')
  seedTraceRuns(f, ['failed', 'unloaded'])
  await f.load(a); t.after(() => a.dispose())
  f.intercept(url => url === '/runs/failed/view' ? Promise.reject(new Error('Device temporarily offline')) : undefined)
  a.setViewMode('runs'); a.setTraceViewport(['failed']); await flushReads()
  assert.equal(a.snapshot().traceLoading.states.get('failed'), 'failed')
  assert.equal(a.snapshot().traceLoading.states.get('unloaded'), 'unloaded')
  assert.equal(a.snapshot().traceLoading.failed, 1)
  assert.equal(a.snapshot().traceLoading.errors.get('failed'), 'Device temporarily offline')
  const eventCalls = f.calls.filter(call => call.url.startsWith('/runs/failed/events?')).length
  f.intercept(url => url === '/runs/failed/view' ? recordedTraceView('failed') : undefined)
  a.retryTrace('failed'); await flushReads()
  assert.equal(a.snapshot().traceLoading.states.get('failed'), 'loaded')
  assert.equal(a.snapshot().traceLoading.errors.has('failed'), false)
  assert.equal(f.calls.filter(call => call.url.startsWith('/runs/failed/events?')).length, eventCalls, 'retry retains already-loaded durable events')
})

for (const status of ['failed', 'cancelled', 'interrupted']) test(`${status} partial content remains until committed diagnostics replace it and reloads at its original branch`, async t => {
  const f = fixture(), a = f.make('a')
  const run = { ...recordedTraceRun('partial'), status: 'running' }
  f.rows.set(run.id, run)
  const provisional = { ...recordedTraceView(run.id, 'Received private-api-key'), status: 'provisional', viewRevision: 2 }
  const committed = { ...recordedTraceView(run.id, 'Received [redacted]'), viewRevision: 3,
    exchanges: [{ ...recordedTraceView(run.id, 'Received [redacted]').exchanges[0], nativeState: { type: 'chat.state', diagnostic: true, partial: true } }] }
  const requested = deferred(), finalView = deferred()
  let final = false
  f.intercept(url => {
    if (url === `/runs/${run.id}/view`) {
      if (final) { requested.resolve(); return finalView.promise }
      return provisional
    }
  })
  await f.load(a); t.after(() => a.dispose())
  assert.equal(a.snapshot().views.get(run.id).status, 'provisional')
  f.finish(run.id, status); final = true
  const refresh = a.refresh()
  await requested.promise
  assert.equal(a.snapshot().runs[0].status, status)
  assert.equal(a.snapshot().views.get(run.id).exchanges[0].blocks[0].text, 'Received private-api-key', 'already visible output remains during the durable read')
  a.protocolView({ ...provisional, viewRevision: 99, exchanges: recordedTraceView(run.id, 'Late event must not appear').exchanges })
  assert.equal(a.snapshot().views.get(run.id).exchanges[0].blocks[0].text, 'Received private-api-key')
  finalView.resolve(committed)
  await refresh
  assert.deepEqual(a.snapshot().views.get(run.id), committed)
  assert.equal(a.snapshot().runs[0].resultNodeId, undefined)
  assert.deepEqual(a.snapshot().path, [])
  assert.equal(f.nodes.size, 0)
  a.protocolView({ ...provisional, viewRevision: 100 })
  assert.deepEqual(a.snapshot().views.get(run.id), committed, 'late provisional frames cannot replace committed diagnostics')

  a.detach()
  const reopened = f.make('a'); t.after(() => reopened.dispose())
  await f.load(reopened)
  assert.deepEqual(reopened.snapshot().views.get(run.id), committed, 'a fresh controller reads terminal partial content without opening the trajectory')
  reopened.setDraft('A fresh attempt'); await reopened.submit()
  const posted = f.calls.findLast(call => call.body && call.url === '/sessions/a/runs')
  assert.equal(posted.body.parentNodeId, null, 'partial output never becomes the next request ancestry')
})

test('detach cancels search reads and its queued history without cancelling any run', async t => {
  const f = fixture(), a = f.make('a'), delayed = deferred()
  seedTraceRuns(f, ['one', 'two', 'three'])
  await f.load(a); t.after(() => a.dispose())
  f.intercept(url => url.includes('/events?') ? delayed.promise : undefined)
  a.setViewMode('runs'); a.setTraceSearch('search'); await flushReads()
  const requests = f.calls.filter(call => call.url.includes('/events?'))
  assert.equal(requests.length, 2)
  a.detach()
  assert.equal(requests.every(request => request.signal.aborted), true)
  delayed.resolve([{ seq: 1, kind: 'run-completed' }]); await flushReads()
  assert.equal(a.snapshot().events.size, 0)
  assert.equal(f.calls.some(call => call.url.includes('/runs/three/')), false)
  assert.equal(f.calls.some(call => call.url.endsWith('/cancel')), false)
})

test('hidden panels stop queued history and resume the retained search when visible', async t => {
  const f = fixture(), a = f.make('a'), delayed = deferred()
  seedTraceRuns(f, ['one', 'two', 'three', 'four'])
  await f.load(a); t.after(() => a.dispose())
  f.intercept(url => url.includes('/events?') ? delayed.promise : url.endsWith('/view') ? recordedTraceView(url.split('/')[2]) : undefined)
  a.setViewMode('runs'); a.setTraceSearch('search'); await flushReads()
  assert.equal(f.calls.filter(call => call.url.includes('/events?')).length, 2)
  f.hide(); await a.refresh()
  delayed.resolve([]); await flushReads()
  assert.equal(f.calls.filter(call => call.url.includes('/events?')).length, 2)
  assert.equal(f.calls.some(call => call.url.endsWith('/view')), false, 'hidden history does not admit the next view read')
  assert.equal(a.snapshot().traceLoading.pending, 4)
  f.show(); await a.refresh(); await flushReads()
  assert.equal(a.snapshot().traceLoading.loaded, 4)
})

test('a failed trace read still follows a successful Run result and keeps its display error visible', async t => {
  const f = fixture(), a = f.make('a'); await f.load(a); t.after(() => a.dispose())
  a.setDraft('follow this result'); await a.submit(); await flushReads()
  const run = a.snapshot().runs[0]
  a.protocolView({ ...recordedTraceView(run.id, 'partial output'), status: 'provisional' })
  f.rows.get(run.id).protocolBinding = { protocolId: 'chat-completions' }
  f.intercept(url => url === `/runs/${run.id}/view` ? Promise.reject(new Error('Trace temporarily unavailable')) : undefined)
  f.finish(run.id)
  await a.refresh(); await flushReads()
  assert.equal(a.snapshot().position.viewNodeId, `node-${run.id}`)
  assert.equal(a.snapshot().path.at(-1).sourceRunId, run.id)
  assert.equal(a.snapshot().path.at(-1).output, `answer ${run.input}`)
  assert.equal(a.snapshot().views.has(run.id), false, 'saved output replaces a provisional frame when the final projection fails')
  assert.equal(a.snapshot().traceLoading.states.get(run.id), 'failed')
  assert.equal(a.snapshot().traceLoading.errors.get(run.id), 'Trace temporarily unavailable')
  assert.equal(a.snapshot().loading, false)
})

test('cross-project controllers submit/cancel independently and closing only aborts reads/timers', async () => {
  const f = fixture(), a = f.make('a'), b = f.make('b')
  await Promise.all([f.load(a), f.load(b)])
  a.setDraft('first'); b.setDraft('second')
  await Promise.all([a.submit(), b.submit()])
  const ar = a.snapshot().runs[0], br = b.snapshot().runs[0]
  assert.equal(ar.sessionId, 'a'); assert.equal(br.sessionId, 'b')
  await a.cancel(ar.id)
  assert.equal(f.rows.get(ar.id).status, 'cancelled'); assert.equal(f.rows.get(br.id).status, 'running')
  a.detach(); b.detach()
  assert.equal(f.timers.size, 0)
  assert.equal(f.calls.filter(call => call.url.endsWith('/cancel')).length, 1)
})

test('a detached late read cannot publish or overwrite a newly attached generation', async () => {
  const f = fixture(), delayed = deferred(), a = f.make('a')
  let publications = 0
  f.intercept(url => url === '/sessions/a' ? delayed.promise : undefined)
  a.attach(() => publications++)
  const old = a.refresh()
  await Promise.resolve()
  a.detach()
  assert.equal(f.calls[0].signal.aborted, true)
  delayed.resolve({ id: 'a', projectId: 'p-a', agentId: 'obsolete' })
  await old
  assert.equal(publications, 0)
  assert.equal(a.snapshot().session, undefined)
  f.intercept(undefined)
  await f.load(a)
  assert.equal(a.snapshot().session.agentId, 'assistant')
  a.detach()
})

test('accepted runs release submission state; out-of-order completion never guesses a new parent', async () => {
  const f = fixture(), a = f.make('a'); await f.load(a)
  a.setDraft('one'); await a.submit()
  const first = a.snapshot().runs[0]
  assert.equal(a.snapshot().pending, undefined)
  a.setDraft('two'); await a.submit()
  const second = a.snapshot().runs[1]
  assert.equal(first.history.parentNodeId, null); assert.equal(second.history.parentNodeId, null)
  await a.navigate(null)
  a.setDraft('keep this draft')
  f.finish(second.id); f.finish(first.id)
  await a.refresh()
  assert.equal(a.snapshot().position.viewNodeId, null)
  assert.equal(a.snapshot().draft, 'keep this draft')
  await a.navigate(second.id.replace('r-', 'node-r-'))
  a.setDraft('child'); await a.submit()
  assert.equal(a.snapshot().runs.at(-1).history.parentNodeId, `node-${second.id}`)
  a.detach()
})

test('explicitly followed submission navigates on completion and drafts belong to their parent', async () => {
  const f = fixture(), a = f.make('a'); await f.load(a)
  a.setDraft('one'); await a.submit()
  const run = a.snapshot().runs[0]
  f.finish(run.id); await a.refresh()
  assert.equal(a.snapshot().position.viewNodeId, `node-${run.id}`)
  assert.equal(a.snapshot().draft, '')
  a.setDraft('child draft')
  await a.navigate(null)
  a.setDraft('root draft')
  await a.navigate(`node-${run.id}`)
  assert.equal(a.snapshot().draft, 'child draft')
  a.detach()
})

test('followed completion retains the visible frame until result path and children commit together', async t => {
  const f = fixture(), parent = { id: 'parent', sessionId: 'a', parentId: null, input: 'previous', output: 'previous answer' }
  f.nodes.set(parent.id, parent)
  const a = f.make('a', { position: { viewNodeId: parent.id } }), emissions = []
  a.attach(() => { const state = a.snapshot(); emissions.push({ nodeId: state.position.viewNodeId,
    path: state.path.map(node => node.id), loading: state.loading, text: state.views.get(state.runs.at(-1)?.id)?.exchanges[0].blocks[0].text }) })
  await a.refresh(); await flushReads(); t.after(() => a.dispose())
  a.setDraft('next'); await a.submit(); await flushReads()
  const run = a.snapshot().runs.at(-1), follow = a.snapshot().position.follow
  f.rows.get(run.id).protocolBinding = { protocolId: 'chat-completions' }
  a.protocolView({ ...recordedTraceView(run.id, 'partial answer'), status: 'provisional', viewRevision: 10 })
  const view = deferred(), path = deferred(), page = deferred(), enteredView = deferred(), enteredPath = deferred(), enteredPage = deferred()
  f.intercept(url => {
    if (url === `/runs/${run.id}/view`) { enteredView.resolve(); return view.promise }
    if (url === `/sessions/a/nodes/node-${run.id}/path`) { enteredPath.resolve(); return path.promise }
    if (url === `/sessions/a/nodes?parentNodeId=node-${run.id}`) { enteredPage.resolve(); return page.promise }
  })
  emissions.length = 0
  f.finish(run.id)
  const refresh = a.refresh(); await enteredView.promise
  assert.equal(a.snapshot().views.get(run.id).exchanges[0].blocks[0].text, 'partial answer')
  a.protocolView({ ...recordedTraceView(run.id, 'late provisional'), status: 'provisional', viewRevision: 99 })
  assert.equal(a.snapshot().views.get(run.id).exchanges[0].blocks[0].text, 'partial answer')
  view.resolve(recordedTraceView(run.id, 'final answer')); await enteredPath.promise
  assert.deepEqual(a.snapshot().path, [parent])
  assert.equal(a.snapshot().position.viewNodeId, parent.id)
  assert.equal(a.snapshot().position.follow, follow)
  assert.equal(a.snapshot().loading, false)
  const result = f.nodes.get(`node-${run.id}`), child = { id: 'child', sessionId: 'a', parentId: result.id, input: 'child', output: 'child answer' }
  path.resolve([parent, result]); await enteredPage.promise
  assert.deepEqual(a.snapshot().path, [parent], 'the new path cannot appear under the old position while its children are pending')
  a.setViewMode('runs')
  page.resolve({ nodes: [child], nextCursor: 'next' }); await refresh
  assert.equal(a.snapshot().position.viewNodeId, result.id)
  assert.equal(a.snapshot().position.viewMode, 'runs')
  assert.equal(a.snapshot().position.follow, undefined)
  assert.deepEqual(a.snapshot().path, [parent, result])
  assert.deepEqual(a.snapshot().children, [child])
  assert.equal(a.snapshot().moreChildren, true)
  assert.ok(emissions.length)
  for (const state of emissions) {
    assert.equal(state.loading, false, 'completion never enters the empty loading screen')
    assert.equal(state.path.at(-1), state.nodeId, 'each render has content for its displayed position')
    assert.ok(['partial answer', 'final answer'].includes(state.text), 'a visible answer survives every completion render')
  }
})

test('failed result location reads preserve the current answer and follow for retry', async t => {
  const f = fixture(), a = f.make('a'); await f.load(a); t.after(() => a.dispose())
  a.setDraft('keep visible'); await a.submit(); await flushReads()
  const run = a.snapshot().runs[0], follow = a.snapshot().position.follow
  a.protocolView({ ...recordedTraceView(run.id, 'partial answer'), status: 'provisional' })
  f.finish(run.id)
  for (const failedUrl of [`/sessions/a/nodes/node-${run.id}/path`, `/sessions/a/nodes?parentNodeId=node-${run.id}`]) {
    f.intercept(url => url === failedUrl ? Promise.reject(new Error('Result temporarily unavailable')) : undefined)
    await a.refresh()
    assert.equal(a.snapshot().position.viewNodeId, null)
    assert.equal(a.snapshot().position.follow, follow)
    assert.deepEqual(a.snapshot().path, [])
    assert.equal(a.snapshot().views.get(run.id).exchanges[0].blocks[0].text, 'partial answer')
    assert.equal(a.snapshot().loading, false)
    assert.equal(a.snapshot().notice, 'Result temporarily unavailable')
  }
  f.intercept(() => undefined); await a.refresh()
  assert.equal(a.snapshot().position.viewNodeId, `node-${run.id}`)
  assert.equal(a.snapshot().path.at(-1).output, `answer ${run.input}`)
  assert.equal(a.snapshot().views.has(run.id), false)
  assert.equal(a.snapshot().notice, '')
})

test('completion deferred by concurrent branch paging follows immediately after paging exits', async t => {
  const f = fixture(), a = f.make('a')
  f.intercept(url => url === '/sessions/a/nodes?parentNodeId=root' ? { nodes: [], nextCursor: 'next' } : undefined)
  await f.load(a); t.after(() => a.dispose())
  a.setDraft('one'); await a.submit(); await flushReads()
  const run = a.snapshot().runs[0], path = deferred(), page = deferred(), enteredPath = deferred(), enteredPage = deferred()
  f.finish(run.id)
  f.intercept(url => {
    if (url === '/sessions/a/nodes/root/path') { enteredPath.resolve(); return path.promise }
    if (url === '/sessions/a/nodes?parentNodeId=root&cursor=next') { enteredPage.resolve(); return page.promise }
  })
  const refresh = a.refresh(); await enteredPath.promise
  const paging = a.moreChildren(); await enteredPage.promise
  path.resolve([]); await refresh
  assert.equal(a.snapshot().position.viewNodeId, null)
  assert.ok(a.snapshot().position.follow)
  page.resolve({ nodes: [] }); await paging; await flushReads()
  assert.equal(a.snapshot().position.viewNodeId, `node-${run.id}`, 'paging completion resumes follow without waiting for the calibration timer')
  assert.equal(a.snapshot().position.follow, undefined)
})

test('user actions during a result read prevent a late automatic position change', async t => {
  for (const action of ['text', 'image', 'file', 'navigate', 'focus', 'detach']) {
    await t.test(action, async t => {
      const f = fixture(), upload = deferred(), a = f.make('a', { uploadImage: () => upload.promise })
      await f.load(a); t.after(() => { upload.resolve(imageRef('new-image')); a.dispose() })
      a.setDraft('one'); await a.submit(); await flushReads()
      const run = a.snapshot().runs[0], path = deferred(), entered = deferred()
      f.finish(run.id)
      f.intercept(url => {
        if (url === `/sessions/a/nodes/node-${run.id}/path`) { entered.resolve(); return path.promise }
      })
      const refresh = a.refresh(); await entered.promise
      const request = f.calls.find(call => call.url === `/sessions/a/nodes/node-${run.id}/path`)
      if (action === 'text') a.setDraft('new draft')
      if (action === 'image') a.addImages([{ name: 'new.png', type: 'image/png', size: 100 }])
      if (action === 'file') a.setFiles([{ id: 'new-file', selection: { kind: 'project-file', path: 'next.txt' } }])
      if (action === 'navigate') await a.navigate(null)
      if (action === 'focus') a.focusRun(run.id)
      if (action === 'detach') a.detach()
      if (['navigate', 'focus', 'detach'].includes(action)) assert.equal(request.signal.aborted, true)
      path.resolve([f.nodes.get(`node-${run.id}`)]); await refresh
      assert.equal(a.snapshot().position.viewNodeId, null)
      assert.equal(a.snapshot().position.follow, undefined)
      assert.deepEqual(a.snapshot().path, [])
      assert.equal(f.calls.some(call => call.url === `/sessions/a/nodes?parentNodeId=node-${run.id}`), false, 'stale follow does not start another read')
      assert.equal(f.calls.some(call => call.url.endsWith('/cancel')), false)
      if (action === 'text') assert.equal(a.snapshot().draft, 'new draft')
      if (action === 'image') assert.equal(a.snapshot().images[0].name, 'new.png')
      if (action === 'file') assert.equal(a.snapshot().files[0].id, 'new-file')
    })
  }
})

test('controllers restore a supported view mode and default old or invalid modes to dialogue', () => {
  for (const [viewMode, expected] of [[undefined, 'dialogue'], ['unknown', 'dialogue'], ['dialogue', 'dialogue'], ['runs', 'runs']]) {
    const f = fixture(), a = f.make('a', { position: { viewNodeId: 'parent', viewMode, focusedRunId: 'run' } })
    assert.deepEqual(a.snapshot().position, { viewNodeId: 'parent', viewMode: expected, focusedRunId: 'run' })
    a.dispose()
  }
  const f = fixture(), a = f.make('a')
  assert.deepEqual(a.snapshot().position, { viewNodeId: null, viewMode: 'dialogue' })
  a.dispose()
})

test('switching views preserves the branch, attachments and follow while an in-flight path read settles', async () => {
  const f = fixture(), drafts = createDraftStore(), entered = deferred(), path = deferred()
  const parent = { id: 'parent', sessionId: 'a', parentId: null, input: 'previous input', output: 'previous answer' }
  const follow = { runId: 'active', parentNodeId: parent.id }
  f.nodes.set(parent.id, parent)
  f.rows.set('active', { id: 'active', sessionId: 'a', input: 'working', history: { kind: 'tree', parentNodeId: parent.id }, status: 'running', revision: 1, createdAt: '0' })
  drafts.set('a', parent.id, draftFromInput('branch draft', [imageRef('photo')], [fileRef]))
  drafts.set('a', null, draftFromInput('root draft'))
  f.intercept(url => {
    if (url === '/sessions/a/nodes/parent/path') { entered.resolve(); return path.promise }
  })
  const a = f.make('a', { drafts, position: { viewNodeId: parent.id, focusedRunId: 'active', follow } })
  let notifications = 0
  a.attach(() => notifications++)
  const refresh = a.refresh(); await entered.promise
  const before = a.snapshot(), callCount = f.calls.length, priorNotifications = notifications
  const request = f.calls.find(call => call.url === '/sessions/a/nodes/parent/path')
  a.setViewMode('runs')
  assert.deepEqual(a.snapshot().position, { ...before.position, viewMode: 'runs' })
  assert.equal(a.snapshot().draft, before.draft)
  assert.deepEqual(a.snapshot().images, before.images)
  assert.deepEqual(a.snapshot().files, before.files)
  assert.equal(a.snapshot().pending, before.pending)
  assert.equal(f.positions.get('a').viewMode, 'runs')
  assert.equal(notifications, priorNotifications + 1)
  assert.equal(f.calls.length, callCount)
  assert.equal(request.signal.aborted, false)
  path.resolve([parent]); await refresh
  assert.deepEqual(a.snapshot().path, [parent])
  assert.deepEqual(a.snapshot().position.follow, follow)
  a.setViewMode('dialogue'); a.setViewMode('runs')
  await a.navigate(null)
  assert.equal(a.snapshot().position.viewMode, 'runs')
  assert.equal(a.snapshot().draft, 'root draft')
  await a.navigate(parent.id)
  assert.equal(a.snapshot().position.viewMode, 'runs')
  assert.equal(a.snapshot().draft, 'branch draft')
  assert.deepEqual(a.snapshot().images, before.images)
  assert.deepEqual(a.snapshot().files, before.files)
  a.dispose()
})

test('followed success advances the conversation in the background without changing the selected runs view', async () => {
  const f = fixture(), a = f.make('a'); await f.load(a)
  a.setDraft('one'); await a.submit()
  const run = a.snapshot().runs[0], follow = a.snapshot().position.follow
  a.setViewMode('runs')
  assert.deepEqual(a.snapshot().position.follow, follow)
  f.finish(run.id); await a.refresh()
  assert.equal(a.snapshot().position.viewNodeId, `node-${run.id}`)
  assert.equal(a.snapshot().position.viewMode, 'runs')
  assert.equal(a.snapshot().position.follow, undefined)
  assert.equal(a.snapshot().path.at(-1).sourceRunId, run.id)
  assert.equal(f.positions.get('a').viewMode, 'runs')
  a.dispose()
})

test('failed, cancelled and interrupted runs keep the records view and report failure without creating a node', async () => {
  for (const [status, message, category] of [['failed', /本次运行失败：provider failed/],
    ['failed', /工作区所属设备上升级并重启 Computer worker/, 'computer-worker-upgrade-required'],
    ['cancelled', /本次运行已取消/], ['interrupted', /本次运行意外中断/]]) {
    const f = fixture(), a = f.make('a'); await f.load(a)
    a.setDraft('one'); await a.submit()
    const run = a.snapshot().runs[0]
    a.setViewMode('runs')
    if (status === 'failed') Object.assign(f.rows.get(run.id), { error: 'provider failed', errorCategory: category })
    f.finish(run.id, status); await a.refresh()
    assert.equal(a.snapshot().runs[0].status, status)
    assert.equal(a.snapshot().runs[0].resultNodeId, undefined)
    assert.deepEqual(a.snapshot().position, { viewNodeId: null, viewMode: 'runs', focusedRunId: run.id, follow: undefined })
    assert.deepEqual(a.snapshot().path, [])
    assert.deepEqual(a.snapshot().children, [])
    assert.equal(f.nodes.size, 0)
    assert.match(a.snapshot().notice, message)
    a.dispose()
  }
})

test('a missing restored node falls back to the root while preserving the records view', async () => {
  const f = fixture(), a = f.make('a', { position: { viewNodeId: 'missing', viewMode: 'runs' } })
  f.intercept(url => url === '/sessions/a/nodes/missing/path'
    ? Promise.reject(Object.assign(new Error('not found'), { status: 404, code: 'not-found' })) : undefined)
  await f.load(a)
  assert.deepEqual(a.snapshot().position, { viewNodeId: null, viewMode: 'runs' })
  assert.equal(f.positions.get('a').viewMode, 'runs')
  assert.match(a.snapshot().notice, /原查看节点不存在/)
  a.dispose()
})

test('expanding a completed run outside the selected branch loads its events and safe model view immediately', async t => {
  const f = fixture(), eventsEntered = deferred(), events = deferred(), viewEntered = deferred(), view = deferred(), shown = deferred()
  const selected = { id: 'selected-node', sessionId: 'a', parentId: null, input: 'Selected input', output: 'Selected answer', sourceRunId: 'selected-run' }
  f.nodes.set(selected.id, selected)
  f.rows.set('other-branch', recordedTraceRun('other-branch', 'another-parent'))
  f.intercept(url => {
    if (url.startsWith('/runs/other-branch/events?')) { eventsEntered.resolve(); return events.promise }
    if (url === '/runs/other-branch/view') { viewEntered.resolve(); return view.promise }
  })
  const a = f.make('a', { position: { viewNodeId: selected.id, viewMode: 'runs' } })
  t.after(() => a.dispose())
  a.attach(() => { if (a.snapshot().views.has('other-branch')) shown.resolve() }); await a.refresh()
  assert.equal(f.calls.some(call => call.url.startsWith('/runs/other-branch/')), false)
  const position = { ...a.snapshot().position }, sessionReads = f.calls.filter(call => call.url === '/sessions/a').length
  a.toggleTrace('other-branch')
  assert.equal(a.snapshot().expanded.has('other-branch'), true)
  await eventsEntered.promise
  assert.equal(f.calls.some(call => call.url === '/runs/other-branch/view'), false)
  const recordedEvents = [{ kind: 'operation-started', operationId: 'exchange', operationKind: 'model', seq: 1, at: '2026-10-02T01:00:01.000Z' }]
  events.resolve(recordedEvents); await viewEntered.promise
  const unsafeExtra = { ...recordedTraceView('other-branch'), credential: 'private-key', continuation: 'private-continuation' }
  unsafeExtra.exchanges[0].blocks[0].nativeReasoning = 'private-reasoning'
  view.resolve(unsafeExtra); await shown.promise
  assert.deepEqual(a.snapshot().events.get('other-branch'), recordedEvents)
  assert.deepEqual(a.snapshot().views.get('other-branch'), recordedTraceView('other-branch'))
  assert.deepEqual(a.snapshot().position, position)
  assert.deepEqual(a.snapshot().path, [selected])
  assert.equal(f.calls.filter(call => call.url === '/sessions/a').length, sessionReads, 'opening a trace does not wait for polling')
  const viewReads = f.calls.filter(call => call.url === '/runs/other-branch/view').length
  f.intercept(url => url.startsWith('/runs/other-branch/events?') ? [] : undefined)
  a.toggleTrace('other-branch'); a.toggleTrace('other-branch')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.calls.filter(call => call.url === '/runs/other-branch/view').length, viewReads, 'a committed cached projection is reused')
  assert.equal(a.snapshot().expanded.has('other-branch'), true)
})

test('view cache eviction retains an expanded off-branch trace until the user closes it', async t => {
  const f = fixture(), a = f.make('a')
  t.after(() => a.dispose())
  f.rows.set('expanded', recordedTraceRun('expanded', 'another-parent'))
  for (let index = 0; index < 65; index++) f.rows.set(`cached-${index}`, recordedTraceRun(`cached-${index}`, 'another-parent'))
  await f.load(a)
  a.protocolView(recordedTraceView('expanded')); a.toggleTrace('expanded')
  await new Promise(resolve => setImmediate(resolve))
  for (let index = 0; index < 65; index++) a.protocolView(recordedTraceView(`cached-${index}`))
  assert.equal(a.snapshot().views.size, 64)
  assert.equal(a.snapshot().views.has('expanded'), true)
  assert.equal(a.snapshot().views.has('cached-0'), false)
  assert.equal(a.snapshot().views.has('cached-64'), true)
  assert.deepEqual(a.snapshot().path, [])
  a.toggleTrace('expanded'); a.protocolView(recordedTraceView('newest'))
  assert.equal(a.snapshot().views.size, 64)
  assert.equal(a.snapshot().views.has('expanded'), false, 'closed off-branch history becomes eligible for eviction')
  assert.equal(a.snapshot().views.has('newest'), true)
})

test('closing a panel aborts an in-flight trace view read and prevents its late publication', async t => {
  const f = fixture(), entered = deferred(), delayed = deferred()
  f.rows.set('history', recordedTraceRun('history', 'another-parent'))
  f.intercept(url => {
    if (url === '/runs/history/view') { entered.resolve(); return delayed.promise }
  })
  const a = f.make('a'); t.after(() => a.dispose())
  let publications = 0
  a.attach(() => publications++); await a.refresh()
  a.toggleTrace('history'); await entered.promise
  const request = f.calls.find(call => call.url === '/runs/history/view')
  assert.equal(request.signal.aborted, false)
  a.detach()
  const before = publications
  assert.equal(request.signal.aborted, true)
  delayed.resolve(recordedTraceView('history'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(a.snapshot().views.size, 0)
  assert.equal(publications, before)
  assert.equal(f.calls.some(call => call.url.endsWith('/cancel')), false)
})

test('lost response recovers by key without changing ancestry or duplicating the run', async () => {
  const f = fixture(), a = f.make('a'); await f.load(a)
  const response = deferred()
  f.intercept((url, body) => {
    if (body && url === '/sessions/a/runs') {
      f.rows.set('accepted', { id: 'accepted', sessionId: 'a', input: body.input, key: body.idempotencyKey, history: { kind: 'tree', parentNodeId: body.parentNodeId }, status: 'running', revision: 1, createdAt: '0' })
      return response.promise
    }
  })
  a.setDraft('once'); const submit = a.submit(); a.detach()
  response.reject(new Error('lost response')); await submit
  assert.equal(f.pending.get('a').parentNodeId, null)
  f.intercept(undefined)
  const restored = f.make('a'); await f.load(restored)
  assert.equal(f.rows.size, 1); assert.equal(f.pending.get('a'), undefined)
  assert.equal(f.calls.filter(call => call.body && call.url === '/sessions/a/runs').length, 1)
  restored.detach()
})

test('pending store supports old records, rejects broken entries and preserves other sessions', async () => {
  const f = fixture()
  f.storage.set(pendingKey, JSON.stringify({ a: { sessionId: 'a', input: 'legacy', idempotencyKey: 'old' }, b: { bad: true } }))
  const store = createPendingStore(f.store)
  assert.equal(store.get('a').parentNodeId, undefined); assert.equal(store.get('b'), undefined)
  store.set('b', { sessionId: 'b', input: 'new', idempotencyKey: 'new', parentNodeId: null })
  store.set('a', undefined)
  assert.equal(store.get('b').input, 'new')
  const failing = createPendingStore({ getItem: () => null, setItem: () => { throw new Error('blocked') } })
  assert.throws(() => failing.set('x', { sessionId: 'x' }), /blocked/)
  assert.equal(failing.get('x'), undefined)
})

test('unknown legacy pending restores input for explicit confirmation, never posts automatically', async () => {
  const f = fixture()
  f.pending.set('a', { sessionId: 'a', input: 'legacy input', idempotencyKey: 'old' })
  const a = f.make('a'); await f.load(a)
  assert.equal(a.snapshot().draft, 'legacy input')
  assert.match(a.snapshot().notice, /选定对话位置/)
  assert.equal(f.calls.some(call => call.body), false)
  a.detach()
})

const summaryOf = ({ input, output, modelSnapshot, images, files, error, ...facts }) => ({ ...facts, inputPreview: input.slice(0, 6) + '…' })

test('Web reads summary pages and restores complete trajectory details only when needed', async t => {
  const f = fixture(), a = f.make('a')
  t.after(() => a.dispose())
  seedTraceRuns(f, ['one', 'two'])
  Object.assign(f.rows.get('two'), { output: 'hidden full text', files: [{ path: 'file' }] })
  f.intercept(url => {
    if (url === '/sessions/a/runs?summary=1') return { runs: [summaryOf(f.rows.get('one'))], nextCursor: 'one & two' }
    if (url === '/sessions/a/runs?summary=1&cursor=one%20%26%20two') return { runs: [summaryOf(f.rows.get('two'))] }
    if (url.endsWith('/view')) return recordedTraceView(url.split('/')[2])
  })
  await f.load(a)
  assert.deepEqual(a.snapshot().runs.map(run => run.id), ['one', 'two'])
  assert.equal(f.calls.filter(call => call.url.startsWith('/runs/')).length, 0)
  a.setViewMode('runs'); a.setTraceViewport(['two']); await flushReads()
  const detail = a.snapshot().runs[1]
  assert.equal(detail.input, 'Input two')
  assert.equal(detail.output, 'hidden full text')
  assert.deepEqual(detail.files, [{ path: 'file' }])
  assert.equal(f.calls.some(call => call.url.startsWith('/runs/one')), false)
  await a.refresh()
  assert.equal(a.snapshot().runs[1], detail, 'a summary never replaces the same revision of a full Run')
  a.setTraceSearch('full text'); await flushReads()
  assert.equal(a.snapshot().runs[0].input, 'Input one')
  assert.equal(f.calls.filter(call => call.url === '/runs/two').length, 1)
})

test('wide native branches need no sibling bodies, keep expanded choices and regenerate only the original input', async t => {
  const f = fixture(), a = f.make('a')
  t.after(() => a.dispose())
  const insert = id => {
    const row = { ...recordedTraceRun(id), input: 'unabridged ' + id, resultNodeId: 'node-' + id }
    f.rows.set(id, row)
    f.nodes.set(row.resultNodeId, { sessionId: 'a', id: row.resultNodeId, parentId: null, sourceRunId: id, input: row.input, output: 'full text' })
  }
  for (let i = 1; i <= 55; i++) insert(String(i))
  f.intercept(url => {
    if (url === '/sessions/a/runs?summary=1') return { runs: [...f.rows.values()].map(summaryOf) }
    if (url.endsWith('/view')) return recordedTraceView(url.split('/')[2])
  })
  await f.load(a)
  assert.equal(a.snapshot().children.length, 50)
  assert.ok(a.snapshot().moreChildren)
  await a.moreChildren()
  assert.equal(a.snapshot().children.length, 55)
  assert.equal(a.snapshot().moreChildren, false)
  insert('56')
  a.notifyChange({ runId: '56', revision: 1 })
  await flushReads()
  assert.ok(a.snapshot().moreChildren)
  await a.moreChildren()
  assert.equal(a.snapshot().children.length, 56)
  assert.equal(f.calls.some(call => call.url.includes('/nodes?')), false)
  const selected = a.snapshot().children.find(node => node.id === 'node-42')
  assert.notEqual(selected.input, 'unabridged 42')
  await a.navigate(selected.id)
  await a.regenerate(a.snapshot().path.at(-1))
  assert.equal(f.calls.find(call => call.body?.idempotencyKey).body.input, 'unabridged 42')
})

test('a long Web path loads earlier turns on request and ignores a page delayed across navigation', async t => {
  const f = fixture(), a = f.make('a', { position: { viewNodeId: 'last' } })
  t.after(() => a.dispose())
  const node = (id, parentId) => ({ id, parentId, sessionId: 'a', input: 'full input ' + id, output: 'answer ' + id, sourceRunId: null })
  const first = node('first', null), second = node('second', 'first'), last = node('last', 'second')
  let gate
  f.intercept(url => {
    if (url === '/sessions/a/runs?summary=1') return { runs: [] }
    if (url.includes('/nodes/last/path?limit=')) return [last]
    if (url.includes('/nodes/second/path?limit=')) return [second]
    if (url.includes('/nodes/first/path?limit=')) return gate?.promise ?? [first]
  })
  await f.load(a)
  assert.deepEqual(a.snapshot().path, [last])
  assert.ok(a.snapshot().morePath)
  await a.morePath()
  const path = a.snapshot().path
  assert.deepEqual(path, [second, last])
  await a.refresh()
  assert.equal(a.snapshot().path, path)
  assert.equal(f.calls.filter(call => call.url.includes('/nodes/last/path')).length, 1)
  gate = deferred()
  const pending = a.morePath()
  const request = f.calls.at(-1)
  assert.match(request.url, /nodes\/first\/path/)
  await a.navigate(null)
  assert.equal(request.signal.aborted, true, 'navigation cancels the old path request')
  gate.resolve([first]); await pending
  assert.deepEqual(a.snapshot().path, [])
  assert.equal(a.snapshot().morePath, false)
})

test('Run hints coalesce by ID, keep other branches cold, and reconcile hints arriving during reads', async t => {
  const f = fixture(), a = f.make('a')
  t.after(() => a.dispose())
  seedTraceRuns(f, ['one', 'two'])
  const gate = deferred(), entered = deferred()
  let pause = true
  f.intercept(url => {
    if (url === '/sessions/a/runs?summary=1') return { runs: [...f.rows.values()].map(summaryOf) }
    if (url === '/runs/one' && pause) { pause = false; entered.resolve(); return gate.promise }
    if (url.endsWith('/view')) return recordedTraceView(url.split('/')[2])
  })
  await f.load(a)
  const initial = a.snapshot(), timer = [...f.timers.values()][0]
  f.calls.length = 0
  const hint = revision => a.notifyChange({ runId: 'one', revision })
  const changed = { ...f.rows.get('one'), revision: 2 }
  hint(2); hint(2)
  await entered.promise
  f.rows.set('one', { ...changed, revision: 3 })
  hint(3); hint(3)
  gate.resolve(changed)
  await flushReads()
  assert.equal(a.snapshot().runs[0].revision, 3)
  assert.equal(a.snapshot().runs[1], initial.runs[1])
  assert.deepEqual(f.calls.map(call => call.url), ['/runs/one', '/runs/one'])
  hint(2); await flushReads()
  assert.equal(f.calls.length, 2)
  assert.equal([...f.timers.values()][0], timer, 'a busy stream cannot postpone calibration')
  a.notifyChange(); await flushReads()
  assert.ok(f.calls.some(call => call.url === '/sessions/a/runs?summary=1'))
})

test('a Run listing is merged as a batch and unchanged polls keep list and row identity', async t => {
  const f = fixture(), a = f.make('a')
  t.after(() => a.dispose())
  let keysRead = 0
  const rows = Array.from({ length: 512 }, (_, index) => ({ ...recordedTraceRun(String(512 - index)),
    createdAt: String(index % 7), revision: 5 }))
  const expected = rows.slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  const listing = () => rows.map(row => ({ ...row, get createdAt() { keysRead++; return row.createdAt } }))
  f.intercept(url => url === '/sessions/a/runs?summary=1' ? listing() : undefined)
  await f.load(a)
  const first = a.snapshot().runs
  assert.ok(keysRead < 64 * rows.length, `read ${keysRead} sort keys for ${rows.length} rows`)
  assert.deepEqual(first.map(run => run.id), expected.map(run => run.id))
  keysRead = 0
  await a.refresh()
  assert.ok(a.snapshot().runs === first)
  assert.ok(keysRead <= 2 * rows.length)
  // Overlap with a partial reply, including a stale duplicate and a different Session.
  const changed = { ...first[9], revision: 6, output: 'newer' }
  f.intercept(url => url === '/sessions/a/runs?summary=1'
    ? [changed, { ...first[10] }, { ...first[9], revision: 4 }, { ...first[0], revision: 8, sessionId: 'foreign' }] : undefined)
  await a.refresh()
  const next = a.snapshot().runs
  assert.equal(next.length, first.length)
  assert.equal(next[9].output, 'newer')
  assert.ok(next.every((run, index) => index === 9 || run === first[index]))
})

test('unchanged Run revisions preserve events but still accept later polling and SSE frames', async t => {
  const f = fixture(), a = f.make('a')
  t.after(() => a.dispose())
  const row = { ...recordedTraceRun('live'), status: 'running' }
  f.rows.set(row.id, row)
  let revision = 1
  const frame = () => ({ ...recordedTraceView(row.id, `text ${revision}`), status: 'provisional', viewRevision: revision })
  f.intercept(url => url === '/runs/live/view' ? frame() : undefined)
  await f.load(a)
  const first = a.snapshot(), initialEvents = first.events.get(row.id)
  assert.equal(first.views.get(row.id).viewRevision, 1)
  revision++
  await a.refresh()
  assert.equal(a.snapshot().views.get(row.id).viewRevision, 2)
  assert.equal(a.snapshot().runs, first.runs)
  assert.equal(a.snapshot().events.get(row.id), initialEvents)
  revision++
  a.protocolView(frame())
  assert.equal(a.snapshot().views.get(row.id).viewRevision, 3)
  row.updatedAt = 'takeover'
  await a.refresh()
  assert.equal(a.snapshot().runs[0].updatedAt, 'takeover')
})

test('refresh merges monotone run revisions and uses one fallback timer', async () => {
  const f = fixture(), a = f.make('a'); await f.load(a)
  a.setDraft('one'); await a.submit()
  const run = a.snapshot().runs[0]
  f.finish(run.id); await a.refresh()
  f.intercept(url => url === '/sessions/a/runs?summary=1' ? [{ ...run, status: 'running', revision: 1 }] : undefined)
  f.hide(); await a.refresh()
  assert.equal(a.snapshot().runs[0].status, 'completed')
  assert.equal(f.timers.size, 1)
  assert.equal([...f.timers.values()][0].ms, 5000)
  a.detach()
})

test('live changes use a calibration timer and retain notifications during an in-flight refresh', async () => {
  const f = fixture(), a = f.make('a'); await f.load(a)
  a.setLive(true)
  assert.deepEqual([...f.timers.values()].map(timer => timer.ms), [30000])
  const first = deferred(), entered = deferred()
  let listing = 0
  f.intercept(url => {
    if (url === '/sessions/a/runs?summary=1' && ++listing === 1) { entered.resolve(); return first.promise }
  })
  const refresh = a.refresh(); await entered.promise
  f.rows.set('new', { id: 'new', sessionId: 'a', revision: 2, status: 'running', createdAt: '0' })
  a.notifyChange(); a.notifyChange()
  first.resolve([])
  await refresh
  assert.equal(listing, 2)
  assert.equal(a.snapshot().runs[0].id, 'new')
  a.setLive(false)
  assert.deepEqual([...f.timers.values()].map(timer => timer.ms), [5000])
  a.detach(); a.notifyChange()
  assert.equal(f.timers.size, 0)
})

test('notifications while POST is pending refresh after settlement and discover the committed result node', async () => {
  const f = fixture(), a = f.make('a'); await f.load(a)
  a.setLive(true)
  const response = deferred()
  f.intercept((url, body) => {
    if (url === '/sessions/a/runs' && body) {
      f.rows.set('new', { id: 'new', sessionId: 'a', input: body.input, history: { kind: 'tree', parentNodeId: null },
        key: body.idempotencyKey, revision: 0, status: 'running', createdAt: '0' })
      return response.promise
    }
  })
  a.setDraft('new run'); const posting = a.submit()
  const before = f.calls.length
  a.notifyChange(); a.notifyChange()
  assert.equal(f.calls.length, before)
  const accepted = { ...f.rows.get('new') }
  f.finish('new')
  response.resolve(accepted)
  await posting
  await a.refresh()
  assert.equal(a.snapshot().runs[0].status, 'completed')
  assert.equal(a.snapshot().position.viewNodeId, 'node-new')
  a.detach()
})

test('a live notification received by a hidden view is reconciled when the view refreshes', async () => {
  const f = fixture(), a = f.make('a'); await f.load(a)
  a.setLive(true); f.hide()
  const before = f.calls.length
  f.rows.set('background', { id: 'background', sessionId: 'a', revision: 4, status: 'completed', createdAt: '0' })
  a.notifyChange()
  assert.equal(f.calls.length, before)
  await a.refresh()
  assert.equal(a.snapshot().runs[0].id, 'background')
  assert.deepEqual([...f.timers.values()].map(timer => timer.ms), [30000])
  a.detach()
})

test('a notification during node navigation schedules a fresh node query after navigation settles', async () => {
  const f = fixture(), a = f.make('a'); await f.load(a)
  const page = deferred(), entered = deferred()
  let first = true
  f.intercept(url => {
    if (first && url === '/sessions/a/nodes?parentNodeId=root') { first = false; entered.resolve(); return page.promise }
  })
  const navigation = a.navigate(null); await entered.promise
  f.nodes.set('new-node', { id: 'new-node', sessionId: 'a', parentId: null, input: 'hello', output: 'done' })
  a.notifyChange(); await a.refresh()
  page.resolve({ nodes: [] }); await navigation; await a.refresh()
  assert.equal(a.snapshot().children[0].id, 'new-node')
  a.detach()
})

test('a successful POST settles its original session after close and does not notify the detached view', async () => {
  const f = fixture(), a = f.make('a'), b = f.make('b'), accepted = deferred()
  await Promise.all([f.load(a), f.load(b)])
  f.intercept((url, body) => url === '/sessions/a/runs' && body ? accepted.promise : undefined)
  a.setDraft('in flight'); const submission = a.submit()
  const key = f.pending.get('a').idempotencyKey
  a.detach()
  b.setDraft('independent'); await b.submit()
  accepted.resolve({ id: 'late-run', sessionId: 'a', input: 'in flight', history: { kind: 'tree', parentNodeId: null }, revision: 1, status: 'running', createdAt: '1' })
  await submission
  assert.equal(f.pending.get('a'), undefined)
  assert.equal(a.snapshot().position.follow, undefined)
  assert.equal(a.snapshot().runs[0].id, 'late-run')
  assert.equal(b.snapshot().runs.length, 1)
  assert.equal(f.calls.filter(call => call.url.endsWith('/cancel')).length, 0)
  assert.equal(f.calls.find(call => call.body?.idempotencyKey === key).url, '/sessions/a/runs')
  b.detach()
})

test('a failed durable pending write prevents a POST and preserves the draft', async () => {
  const pending = createPendingStore({ getItem: () => null, setItem() { throw new Error('quota') } })
  const calls = []
  const a = createSessionController({ sessionId: 'a', projectId: 'p' }, {
    pending, api: async (url, body) => {
      calls.push({ url, body })
      if (url === '/sessions/a') return { id: 'a', projectId: 'p', historyMode: 'native-local-v1', protocolId: 'chat-completions' }
      if (url.includes('/nodes?')) return { nodes: [] }
      return []
    }, messageFor: String, newId: () => 'key', hidden: () => false,
    schedule: () => 1, clear() {}, missing() {},
  })
  a.attach(() => {}); await a.refresh()
  a.setDraft('keep me'); await a.submit()
  assert.equal(calls.some(call => call.body), false)
  assert.equal(a.snapshot().draft, 'keep me')
  assert.match(a.snapshot().notice, /无法保存/)
  a.detach()
})

test('typing while a followed run is active stops automatic navigation when it completes', async () => {
  const f = fixture(), a = f.make('a'); await f.load(a)
  a.setDraft('one'); await a.submit()
  const run = a.snapshot().runs[0]
  a.setDraft('new unsent input')
  f.finish(run.id); await a.refresh()
  assert.equal(a.snapshot().position.viewNodeId, null)
  assert.equal(a.snapshot().draft, 'new unsent input')
  assert.equal(a.snapshot().position.follow, undefined)
  a.detach()
})

const imageRef = id => ({ assetId: id, sha256: 'a'.repeat(64), mediaType: 'image/png', byteLength: 4, width: 2, height: 2, expiresAt: '2030-01-01T00:00:00.000Z' })

test('image-only submission persists pending v2 and sends only ordered asset IDs', async () => {
  const f = fixture(), drafts = createDraftStore(f.store), images = [imageRef('second'), imageRef('first')]
  drafts.set('a', null, draftFromInput('', images))
  let persisted
  f.intercept((url, body) => {
    if (url.endsWith('/images/renew')) { persisted = f.pending.get('a'); return { valid: images, invalid: [] } }
  })
  const a = f.make('a', { drafts }); await f.load(a); await a.submit()
  assert.equal(persisted.schemaVersion, 3)
  assert.deepEqual(persisted.images, images)
  const submitted = f.calls.find(call => call.url === '/sessions/a/runs' && call.body)
  assert.equal(submitted.body.input, '')
  assert.deepEqual(submitted.body.images, [{ assetId: 'second' }, { assetId: 'first' }])
  assert.equal(a.snapshot().images.length, 0)
  a.dispose()
})

test('edited siblings and regenerated nodes preserve images and reject expired refs without a Run POST', async () => {
  const f = fixture(), drafts = createDraftStore(), images = [imageRef('photo')]
  const a = f.make('a', { drafts }); await f.load(a)
  await a.navigate(null, 'edited', images)
  assert.equal(a.snapshot().images[0].image.assetId, 'photo')
  f.intercept(url => url.endsWith('/images/renew') ? { valid: [], invalid: ['photo'] } : undefined)
  await a.submit()
  assert.equal(f.calls.some(call => call.url === '/sessions/a/runs' && call.body), false)
  assert.equal(a.snapshot().images[0].status, 'expired')
  assert.equal(a.snapshot().draft, 'edited')
  f.intercept(url => url.endsWith('/images/renew') ? { valid: images, invalid: [] } : undefined)
  await a.regenerate({ id: 'old', sessionId: 'a', parentId: null, input: 'original', images, output: 'answer', sourceRunId: 'old-run' })
  const posted = f.calls.find(call => call.url === '/sessions/a/runs' && call.body)
  assert.equal(posted.body.input, 'original')
  assert.deepEqual(posted.body.images, [{ assetId: 'photo' }])
  a.dispose()
})

test('unknown or malformed pending image schemas restore visibly and never post automatically', async () => {
  for (const input of [
    { schemaVersion: 99, images: [imageRef('photo')] },
    { schemaVersion: 2, images: [{ assetId: 'lost-metadata' }] },
  ]) {
    const f = fixture()
    f.storage.set(pendingKey, JSON.stringify({ a: { sessionId: 'a', input: 'keep text', idempotencyKey: 'key', parentNodeId: null, ...input } }))
    const a = f.make('a', { pending: createPendingStore(f.store) }); await f.load(a)
    assert.equal(a.snapshot().draft, 'keep text')
    assert.ok(a.snapshot().images.length)
    assert.equal(f.calls.some(call => call.url === '/sessions/a/runs' && call.body), false)
    a.dispose()
  }
})

test('accepted image pending is recovered before changed model capabilities or expired draft checks', async () => {
  const f = fixture(), image = { ...imageRef('expired'), expiresAt: '2000-01-01T00:00:00.000Z' }
  f.pending.set('a', { schemaVersion: 2, sessionId: 'a', parentNodeId: null, input: '', images: [image], idempotencyKey: 'accepted-key',
    modelId: 'deleted', protocolId: 'unavailable-protocol' })
  f.rows.set('accepted', { id: 'accepted', sessionId: 'a', key: 'accepted-key', history: { kind: 'tree', parentNodeId: null }, input: '', images: [image], status: 'failed', revision: 2, createdAt: '0' })
  const a = f.make('a', { models: () => [] }); await f.load(a)
  assert.equal(a.snapshot().runs[0].id, 'accepted')
  assert.equal(f.pending.get('a'), undefined)
  assert.equal(f.calls.some(call => call.body), false)
  a.dispose()
})

test('unaccepted image pending with changed capabilities or protocol restores its original parent draft and unlocks edits', async () => {
  for (const [protocolId, modelProtocol, imageInput] of [
    [undefined, 'chat-completions', false],
    [undefined, 'anthropic-messages', true],
    ['anthropic-messages', 'chat-completions', true],
  ]) {
    const f = fixture(), drafts = createDraftStore(), images = [imageRef('pending-photo')]
    drafts.set('a', 'original-parent', draftFromInput('new unsent text', [imageRef('new-photo')]))
    drafts.set('a', null, draftFromInput('other branch'))
    f.pending.set('a', { schemaVersion: 2, sessionId: 'a', parentNodeId: 'original-parent', input: 'original text', images,
      idempotencyKey: 'unaccepted', modelId: 'model', ...(protocolId ? { protocolId } : {}) })
    const a = f.make('a', { drafts, models: () => [{ id: 'model', parameters: { protocolId: modelProtocol }, effectiveCapabilities: { imageInput } }] }); await f.load(a)
    assert.equal(f.pending.get('a'), undefined)
    assert.equal(a.snapshot().draft, 'other branch')
    assert.deepEqual(drafts.get('a', 'original-parent').images.map(value => value.image.assetId), ['pending-photo', 'new-photo'])
    assert.equal(drafts.get('a', 'original-parent').text, 'original text\n\nnew unsent text')
    assert.equal(f.calls.some(call => call.body), false)
    assert.ok(f.calls.some(call => call.url.endsWith('/runs/by-key/unaccepted')))
    assert.match(a.snapshot().notice, /恢复到原对话位置/)
    assert.match(a.snapshot().notice, /新草稿也已同时保留/)
    await a.navigate('original-parent')
    a.removeImage('pending-photo')
    assert.deepEqual(a.snapshot().images.map(value => value.image.assetId), ['new-photo'])
    a.dispose()
  }
})

test('regeneration after a protocol switch retries the saved protocol and parent after reload', async () => {
  const f = fixture()
  const models = () => [
    { id: 'original', available: true, parameters: { protocolId: 'chat-completions' } },
    { id: 'switched', available: true, parameters: { protocolId: 'anthropic-messages' } },
  ]
  let modelId = 'switched', offline = true
  f.intercept((url, body) => {
    if (url === '/sessions/a') return { id: 'a', projectId: 'p-a', historyMode: 'native-local-v1', protocolId: 'chat-completions', modelId }
    if (url === '/sessions/a/runs' && body && offline) return Promise.reject(new Error('offline'))
  })
  const controller = f.make('a', { models }); await f.load(controller)
  await controller.regenerate({ id: 'existing', sessionId: 'a', parentId: 'ancestor', input: 'regenerate here' })
  const submitted = f.calls.find(call => call.url === '/sessions/a/runs' && call.body).body
  assert.deepEqual(submitted, { input: 'regenerate here', idempotencyKey: submitted.idempotencyKey, parentNodeId: 'ancestor', modelId: 'switched' })
  controller.dispose()

  const pending = createPendingStore(f.store)
  assert.equal(pending.get('a').protocolId, 'anthropic-messages')
  modelId = 'original'
  offline = false
  const restored = f.make('a', { pending, models }); await f.load(restored)
  assert.equal(restored.snapshot().session.modelId, 'original')
  assert.equal(pending.get('a'), undefined)
  assert.deepEqual(f.calls.filter(call => call.url === '/sessions/a/runs' && call.body).map(call => call.body), [submitted, submitted])
  restored.dispose()
})

test('merged pending drafts retain more than eight images across reload and block oversized sends', async () => {
  const f = fixture(), drafts = createDraftStore(f.store)
  const images = Array.from({ length: 8 }, (_, index) => imageRef(`pending-${index}`))
  drafts.set('a', null, draftFromInput('new text', [imageRef('new-photo')]))
  f.pending.set('a', { schemaVersion: 2, sessionId: 'a', parentNodeId: null, input: 'original text', images, idempotencyKey: 'unaccepted', modelId: 'model' })
  const a = f.make('a', { drafts, models: () => [{ id: 'model', parameters: { protocolId: 'chat-completions' }, effectiveCapabilities: { imageInput: false } }] })
  await f.load(a)
  assert.equal(a.snapshot().images.length, 9)
  assert.equal(f.pending.get('a'), undefined)
  a.dispose()
  const restored = f.make('a', { drafts: createDraftStore(f.store) }); await f.load(restored)
  assert.equal(restored.snapshot().images.length, 9)
  assert.equal(restored.snapshot().draft, 'original text\n\nnew text')
  await restored.submit()
  assert.equal(f.calls.some(call => call.body), false)
  assert.match(restored.snapshot().notice, /删减图片/)
  assert.equal(restored.snapshot().images.length, 9)
  // Total bytes are checked independently of the image count.
  await restored.navigate(null, 'large originals', [0, 1, 2].map(index => ({ ...imageRef(`large-${index}`), byteLength: 8 * 1024 * 1024 })))
  await restored.submit()
  assert.equal(f.calls.some(call => call.body), false)
  assert.match(restored.snapshot().notice, /删减图片/)
  restored.dispose()
})

const fileRef = { snapshotId: 'snapshot', projectId: 'p-a', path: 'src/example.ts', actualRange: { start: 1, end: 1 }, byteLength: 4,
  sha256: 'a'.repeat(64), createdAt: '2026-09-29T00:00:00.000Z', expiresAt: '2026-09-30T00:00:00.000Z' }

test('sidebar references commit text and files together and remove only the exact captured mention', async () => {
  const f = fixture(), controller = f.make('a'); await f.load(controller)
  controller.setDraft('read @src then explain')
  const seen = []; controller.attach(() => seen.push([controller.snapshot().draft, controller.snapshot().files.length]))
  await controller.refresh(); seen.length = 0
  assert.equal(controller.applyFileReference({ sessionId: 'a', parentNodeId: null,
    item: { id: 'one', selection: { kind: 'project-file', path: 'src/example.ts' } }, mention: { start: 5, end: 9, text: '@src' } }), true)
  assert.deepEqual(seen, [['read  then explain', 1]])
  controller.setDraft('a changed input')
  assert.equal(controller.applyFileReference({ sessionId: 'a', parentNodeId: null,
    item: { id: 'two', selection: { kind: 'project-file', path: 'other.ts' } }, mention: { start: 5, end: 9, text: '@src' } }), true)
  assert.equal(controller.snapshot().draft, 'a changed input')
  assert.match(controller.snapshot().notice, /原 @ 文本已保留/)
  controller.dispose()
})

test('sidebar draft edits reject changed parent, removed chips and changed selections without replacing snapshots', async () => {
  const f = fixture(), controller = f.make('a'); await f.load(controller)
  const original = { id: 'original', selection: { kind: 'snapshot', snapshotId: 'snapshot' }, file: fileRef }
  controller.setFiles([original])
  const update = { sessionId: 'a', parentNodeId: null, expectedItem: original, item: { id: 'original', selection: { kind: 'project-file', path: 'src/example.ts' } } }
  assert.equal(controller.applyFileReference({ ...update, sessionId: 'other' }), false)
  assert.equal(controller.applyFileReference({ ...update, parentNodeId: 'other-parent' }), false)
  assert.equal(controller.snapshot().files[0].selection.kind, 'snapshot')
  controller.setFiles([]); assert.equal(controller.applyFileReference(update), false)
  controller.setFiles([{ ...original, selection: { kind: 'project-file', path: 'changed.ts' }, file: undefined }])
  assert.equal(controller.applyFileReference(update), false)
  controller.setFiles([{ ...original, file: { ...fileRef, expiresAt: '2099-01-01T00:00:00.000Z' } }])
  assert.equal(controller.applyFileReference(update), true, 'lease renewal does not change the original reference identity')
  assert.deepEqual(controller.snapshot().files, [update.item])
  controller.dispose()
})

test('sidebar references refuse loading, pending, duplicates, the file limit and read-only sessions', async () => {
  const f = fixture(), controller = f.make('a'), input = { sessionId: 'a', parentNodeId: null, item: { id: 'new', selection: { kind: 'project-file', path: 'new.ts' } } }
  assert.equal(controller.applyFileReference(input), false)
  await f.load(controller)
  controller.setFiles([{ ...input.item, id: 'existing' }]); assert.equal(controller.applyFileReference(input), false)
  controller.setFiles(Array.from({ length: 8 }, (_, index) => ({ id: `file-${index}`, selection: { kind: 'project-file', path: `file-${index}.ts` } })))
  assert.equal(controller.applyFileReference(input), false)
  controller.setFiles([])
  f.pending.set('a', { schemaVersion: 3, sessionId: 'a', parentNodeId: null, input: 'waiting', idempotencyKey: 'held' })
  assert.equal(controller.applyFileReference(input), false); f.pending.set('a', undefined)
  f.intercept(url => url === '/sessions/a' ? { id: 'a', projectId: 'p-a', historyMode: 'dialogue-v1', agentId: 'assistant', modelId: null } : undefined)
  await controller.refresh(); assert.equal(controller.applyFileReference(input), false)
  assert.deepEqual(controller.snapshot().files, [])
  controller.dispose()
})

test('file-only input persists a preparation key before reading and retries a lost preparation response', async () => {
  const f = fixture(), controller = f.make('a'); await f.load(controller)
  let attempts = 0, key
  f.intercept((url, body) => {
    if (url.endsWith('/project-files/prepare')) {
      const saved = f.pending.get('a')
      assert.equal(saved.preparationKey, body.preparationKey)
      assert.deepEqual(saved.fileSelections, body.selections)
      if (!attempts++) { key = body.preparationKey; return Promise.reject(new Error('response lost')) }
      assert.equal(body.preparationKey, key); return [fileRef]
    }
    if (url.endsWith('/project-files/renew')) return { valid: [fileRef], invalid: [] }
    if (url.endsWith('/runs') && body) assert.equal(f.pending.get('a').files[0].snapshotId, 'snapshot')
  })
  controller.setFiles([{ id: 'draft', selection: { kind: 'project-file', path: 'src/example.ts' } }])
  await controller.submit()
  assert.equal(f.calls.filter(call => call.url.endsWith('/runs') && call.body).length, 0)
  assert.equal(f.pending.get('a').preparationKey, key)
  await controller.submit()
  const sent = f.calls.find(call => call.url.endsWith('/runs') && call.body)
  assert.equal(sent.body.input, ''); assert.deepEqual(sent.body.files, [{ snapshotId: 'snapshot' }]); assert.equal(attempts, 2)
  assert.equal(f.pending.get('a'), undefined); controller.dispose()
})

test('lost Run response reuses saved snapshots without preparing current files again', async () => {
  const f = fixture(), controller = f.make('a'); await f.load(controller)
  let failed = false
  f.intercept((url, body) => {
    if (url.endsWith('/project-files/prepare')) return [fileRef]
    if (url.endsWith('/project-files/renew')) return { valid: [fileRef], invalid: [] }
    if (url.endsWith('/runs') && body && !failed) { failed = true; return Promise.reject(new Error('network')) }
  })
  controller.setFiles([{ id: 'draft', selection: { kind: 'project-file', path: 'src/example.ts' } }])
  await controller.submit(); assert.equal(f.pending.get('a').files[0].snapshotId, 'snapshot')
  await controller.submit()
  assert.equal(f.calls.filter(call => call.url.endsWith('/project-files/prepare')).length, 1)
  assert.equal(f.calls.filter(call => call.url.endsWith('/runs') && call.body).length, 2)
  controller.dispose()
})

test('file preparation errors restore the original branch draft without dropping references', async () => {
  const f = fixture(), controller = f.make('a'); await f.load(controller)
  f.intercept(url => url.endsWith('/project-files/prepare') ? Promise.reject(Object.assign(new Error('file missing'), { status: 404, code: 'file-missing' })) : undefined)
  controller.setDraft('question'); controller.setFiles([{ id: 'draft', selection: { kind: 'project-file', path: 'gone.txt' } }])
  await controller.submit()
  assert.equal(controller.snapshot().draft, 'question'); assert.equal(controller.snapshot().files[0].selection.path, 'gone.txt')
  assert.equal(f.pending.get('a'), undefined); assert.equal(f.rows.size, 0); controller.dispose()
})

test('history editing and regeneration keep immutable snapshot IDs', async () => {
  const f = fixture(), controller = f.make('a'); await f.load(controller)
  const node = { id: 'node', sessionId: 'a', parentId: null, input: 'question', images: [], files: [fileRef], output: 'answer', sourceRunId: 'old' }
  f.intercept(url => url.endsWith('/project-files/renew') ? { valid: [fileRef], invalid: [] } : undefined)
  await controller.navigate(null, node.input, [], node.files)
  assert.deepEqual(controller.snapshot().files[0].selection, { kind: 'snapshot', snapshotId: 'snapshot' })
  await controller.regenerate(node)
  assert.equal(f.calls.filter(call => call.url.endsWith('/project-files/prepare')).length, 0)
  assert.deepEqual(f.calls.find(call => call.url.endsWith('/runs') && call.body).body.files, [{ snapshotId: 'snapshot' }])
  controller.dispose()
})

test('malformed persisted file references remain visible and cannot become text-only submissions', async () => {
  const f = fixture()
  f.store.setItem(pendingKey, JSON.stringify({ a: { schemaVersion: 3, sessionId: 'a', parentNodeId: null, input: 'question', idempotencyKey: 'bad', files: [{ snapshotId: 'missing-metadata' }] } }))
  const pending = createPendingStore(f.store), controller = f.make('a', { pending })
  await f.load(controller)
  assert.ok(controller.snapshot().files[0].error)
  await controller.submit(); assert.equal(f.calls.filter(call => call.url.endsWith('/runs') && call.body).length, 0)
  controller.dispose()
})

test('archived controllers preserve drafts, reject edits, and recover unaccepted pending without posting', async () => {
  const f = fixture(), drafts = createDraftStore(), seen = []
  const a = f.make('a', { drafts, archived: ref => seen.push(ref) })
  await f.load(a)
  a.setDraft('newer draft')
  f.pending.set('a', { schemaVersion: 3, sessionId: 'a', input: 'uncertain input', parentNodeId: null, idempotencyKey: 'unknown' })
  let archivedAt = '2026-09-29T00:00:00Z'
  f.intercept(url => url === '/sessions/a' ? { id: 'a', projectId: 'p-a', modelId: null, protocolId: 'chat-completions', historyMode: 'native-local-v1', archivedAt } : undefined)
  await a.refresh()
  assert.equal(seen.length, 1)
  assert.equal(f.pending.get('a'), undefined)
  assert.equal(a.snapshot().draft, 'uncertain input\n\nnewer draft')
  const before = a.snapshot().draft
  a.setDraft('overwrite'); a.setFiles([{ id: 'file', selection: { kind: 'project-file', path: 'secret' } }])
  await a.navigate(null, 'edit')
  await a.regenerate({ id: 'old', sessionId: 'a', parentId: null, input: 'regenerate' })
  await a.submit(); await a.setModel('default')
  assert.equal(a.snapshot().draft, before)
  assert.deepEqual(a.snapshot().files, [])
  assert.equal(f.calls.filter(call => call.body).length, 0)
  await a.refresh(); assert.equal(seen.length, 1)
  a.detach(); await f.load(a); assert.equal(seen.length, 1) // explicit opening of archive stays open
  archivedAt = null
  await a.refresh(); a.setDraft('after restore'); await a.submit()
  assert.equal(f.calls.filter(call => call.body).length, 1)
  a.dispose()
})

test('archived refresh reconciles an accepted unknown submission before closing its pane', async () => {
  const f = fixture(), a = f.make('a')
  await f.load(a); a.setDraft('accepted'); await a.submit()
  const run = a.snapshot().runs[0]; f.finish(run.id)
  f.pending.set('a', { schemaVersion: 3, sessionId: 'a', input: 'accepted', parentNodeId: null, idempotencyKey: f.rows.get(run.id).key })
  f.intercept(url => url === '/sessions/a' ? { id: 'a', projectId: 'p-a', protocolId: 'chat-completions', historyMode: 'native-local-v1', archivedAt: 'now' } : undefined)
  const posts = f.calls.filter(call => call.body).length
  await a.refresh()
  assert.equal(f.pending.get('a'), undefined)
  assert.equal(a.snapshot().draft, '')
  assert.equal(a.snapshot().runs[0].status, 'completed')
  assert.equal(f.calls.filter(call => call.body).length, posts)
  a.dispose()
})

test('archive pending recovery keeps invalid attachment markers and leaves uncertainty on lookup failure', async () => {
  const f = fixture(), a = f.make('a')
  const submission = { schemaVersion: 3, sessionId: 'a', input: 'uncertain', parentNodeId: null, idempotencyKey: 'k', invalidImages: true, invalidFiles: true }
  f.pending.set('a', submission)
  let offline = true
  f.intercept(url => {
    if (url === '/sessions/a') return { id: 'a', projectId: 'p-a', archivedAt: 'now', historyMode: 'native-local-v1' }
    if (offline && url.includes('/by-key/')) return Promise.reject(new Error('offline'))
  })
  await f.load(a)
  assert.equal(f.pending.get('a'), submission)
  assert.equal(f.calls.some(call => call.body), false)
  offline = false; await a.refresh()
  assert.equal(f.pending.get('a'), undefined)
  assert.equal(a.snapshot().draft, 'uncertain')
  assert.equal(a.snapshot().images[0].status, 'failed')
  assert.ok(a.snapshot().files[0].error)
  a.dispose()
})

test('a Run declares it can answer only when the device supports ask_user, and the dedicated answer leaves the ordinary draft untouched', async t => {
  const f = fixture()
  let supported = false
  const a = f.make('a', { questions: async () => supported })
  await f.load(a); t.after(() => a.dispose())
  a.setDraft('first'); await a.submit()
  assert.equal(f.calls.filter(call => call.url === '/sessions/a/runs' && call.body).at(-1).body.questions, undefined)
  f.finish([...f.rows.keys()].at(-1))
  // Support is read ahead; an upgraded device is noticed by a later check, never awaited by a submission.
  supported = true
  a.detach(); await f.load(a); await flushReads()
  a.setDraft('second'); await a.submit()
  const declared = f.calls.filter(call => call.url === '/sessions/a/runs' && call.body).at(-1)
  assert.equal(declared.body.questions, true)
  const runId = [...f.rows.keys()].at(-1)
  const answers = []
  f.intercept((url, body) => {
    if (url === `/runs/${runId}/events?afterSeq=0`) return [{ seq: 1, at: '2026-12-20T00:00:00.000Z', kind: 'tool-started', requestId: 'q',
      name: 'ask_user', arguments: { question: 'Which database?', options: ['SQLite', 'PostgreSQL'] } }]
    if (url === `/runs/${runId}/questions/q/answer`) { answers.push(body.answer); return { requestId: 'q', answer: body.answer } }
  })
  await a.refresh(); await flushReads()
  assert.deepEqual(a.snapshot().question, { runId, requestId: 'q', question: 'Which database?', options: ['SQLite', 'PostgreSQL'] })
  const runsBefore = f.calls.filter(call => call.url === '/sessions/a/runs' && call.body).length
  a.setDraft('later task'); await a.answerQuestion('  PostgreSQL please  ')
  assert.deepEqual(answers, ['PostgreSQL please'])
  assert.equal(f.calls.filter(call => call.url === '/sessions/a/runs' && call.body).length, runsBefore, 'answering never starts another Run')
  assert.equal(a.snapshot().draft, 'later task')
  await a.answerQuestion('SQLite')
  assert.deepEqual(answers, ['PostgreSQL please', 'SQLite'])
})

async function delayedAnswer(t, { requestId = 'q', operationId, reused = false } = {}) {
  const f = fixture(), drafts = createDraftStore(f.store), response = deferred(), a = f.make('a', { drafts })
  const started = { seq: 1, at: '2026-12-20T00:00:00.000Z', kind: 'tool-started', requestId,
    name: 'ask_user', arguments: { question: 'Which database?', options: ['SQLite', 'MySQL'] } }
  const prior = reused ? [started, { seq: 2, at: started.at, kind: 'tool-observed', requestId, name: started.name, result: { answer: 'MySQL' } }] : []
  t.after(() => { response.resolve(); a.dispose() })
  f.rows.set('waiting', { ...recordedTraceRun('waiting'), status: 'running' })
  f.intercept(url => {
    if (url === '/runs/waiting/events?afterSeq=0') return [...prior, { ...started, seq: prior.length + 1, ...(operationId ? { operationId } : {}) }]
    if (url === '/runs/waiting/view') return { ...recordedTraceView('waiting'), status: 'provisional' }
    if (url.endsWith('/answer')) return response.promise
  })
  await f.load(a)
  drafts.set('a', null, draftFromInput('SQLite', [imageRef('photo')], [fileRef]))
  return { f, drafts, a, response }
}

test('a delayed answer confirmation never erases later edits, even if the text was restored', async t => {
  for (const restored of [false, true]) await t.test(restored ? 'edited back' : 'new draft', async t => {
    const { f, a, response } = await delayedAnswer(t)
    const sending = a.answerQuestion('SQLite')
    assert.equal(a.snapshot().answering, true)
    assert.deepEqual(f.calls.at(-1).body, { answer: 'SQLite' })
    a.setDraft('Follow-up draft')
    if (restored) a.setDraft('SQLite')
    response.resolve({ requestId: 'q', answer: 'SQLite' }); await sending
    const expected = draftFromInput(restored ? 'SQLite' : 'Follow-up draft', [imageRef('photo')], [fileRef])
    assert.equal(a.snapshot().draft, expected.text)
    assert.deepEqual(createDraftStore(f.store).get('a', null), expected)
  })
})

test('a new server binds the answer by operation even when the model reuses a path-like ID', async t => {
  const requestId = '../地区/%2F', operationId = 'waiting:batch:2:0'
  const { f, a, response } = await delayedAnswer(t, { requestId, operationId, reused: true })
  const sending = a.answerQuestion('SQLite')
  assert.equal(f.calls.at(-1).url, '/runs/waiting/questions/answer')
  assert.deepEqual(f.calls.at(-1).body, { operationId, answer: 'SQLite' })
  a.setDraft('Follow-up draft')
  response.resolve({ operationId, requestId, answer: 'SQLite' }); await sending
  assert.equal(a.snapshot().draft, 'Follow-up draft')
  assert.equal(a.snapshot().notice, '')
})

test('the composer preserves text after a mismatched confirmation and never retries by model ID', async t => {
  for (const wrong of [{ operationId: 'old' }, { operationId: undefined }, { requestId: 'other' }, { answer: 'different' }]) {
    const { f, a, response } = await delayedAnswer(t, { operationId: 'current' })
    response.resolve({ requestId: 'q', operationId: 'current', answer: 'SQLite', ...wrong })
    await a.answerQuestion('SQLite')
    assert.equal(a.snapshot().draft, 'SQLite')
    assert.match(a.snapshot().notice, /确认/)
    assert.deepEqual(f.calls.filter(call => call.body).map(call => call.url), ['/runs/waiting/questions/answer'])
  }
  const { a, response } = await delayedAnswer(t)
  response.resolve({ requestId: 'other', answer: 'SQLite' }); await a.answerQuestion('SQLite')
  assert.equal(a.snapshot().draft, 'SQLite')
  assert.match(a.snapshot().notice, /确认/)
})

test('an unavailable operation endpoint never triggers a fallback request by model ID', async t => {
  const { f, a, response } = await delayedAnswer(t, { operationId: 'current' })
  response.reject(Object.assign(new Error('not found'), { status: 404, code: 'not-found' }))
  await a.answerQuestion('SQLite')
  assert.equal(a.snapshot().draft, 'SQLite')
  assert.deepEqual(f.calls.filter(call => call.body).map(call => call.url), ['/runs/waiting/questions/answer'])
})

test('legacy questions with reused or unsafe request IDs cannot send an answer', async t => {
  for (const requestId of ['q', '.', '..', 'a/b', 'a\\b', 'a\0b', 'h:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:q']) {
    const { f, a, response } = await delayedAnswer(t, { requestId, reused: requestId === 'q' })
    response.resolve({ requestId, answer: 'SQLite' })
    await a.answerQuestion('SQLite')
    assert.equal(f.calls.some(call => call.body), false, requestId)
    assert.equal(a.snapshot().draft, 'SQLite')
    assert.match(a.snapshot().notice, /升级/)
  }
})

test('an answer leaves both branch drafts and current attachments untouched', async t => {
  const { f, a, drafts, response } = await delayedAnswer(t, { operationId: 'current' })
  const sending = a.answerQuestion('SQLite')
  const files = [{ id: 'updated', selection: { kind: 'project-file', path: 'next.txt' } }]
  a.setFiles(files)
  f.nodes.set('next', { id: 'next', sessionId: 'a', parentId: null, input: 'previous', output: 'result' })
  await a.navigate('next')
  a.setDraft('SQLite')
  response.resolve({ operationId: 'current', requestId: 'q', answer: 'SQLite' }); await sending
  assert.equal(a.snapshot().draft, 'SQLite')
  assert.deepEqual(drafts.get('a', null), { ...draftFromInput('SQLite', [imageRef('photo')]), files })
})

test('suggestion buttons and failed answer requests leave the composer intact', async t => {
  const { a, drafts, response } = await delayedAnswer(t)
  const original = drafts.get('a', null)
  const click = a.answerQuestion('SQLite')
  assert.equal(a.snapshot().answering, true)
  response.resolve({ requestId: 'q', answer: 'SQLite' }); await click
  assert.deepEqual(drafts.get('a', null), original)
  const retry = await delayedAnswer(t)
  const sending = retry.a.answerQuestion('SQLite')
  retry.response.reject(new Error('offline')); await sending
  assert.equal(retry.a.snapshot().notice, 'offline')
  assert.deepEqual(retry.drafts.get('a', null), original)
})

test('a lost answer race keeps the draft and explains that the question is already settled', async t => {
  const f = fixture(), a = f.make('a')
  f.rows.set('waiting', { ...recordedTraceRun('waiting'), status: 'running' })
  f.intercept(url => {
    if (url === '/runs/waiting/events?afterSeq=0') return [{ seq: 1, at: '2026-12-20T00:00:00.000Z', kind: 'tool-started', requestId: 'q',
      name: 'ask_user', arguments: { question: 'Proceed?' } }]
    if (url === '/runs/waiting/view') return { ...recordedTraceView('waiting'), status: 'provisional' }
    if (url === '/runs/waiting/questions/q/answer') return Promise.reject(Object.assign(new Error('conflict'), { status: 409, code: 'question-answered' }))
  })
  await f.load(a); await flushReads(); t.after(() => a.dispose())
  assert.equal(a.snapshot().question?.question, 'Proceed?')
  a.setDraft('yes'); await a.answerQuestion('yes')
  assert.equal(a.snapshot().draft, 'yes')
  assert.equal(a.snapshot().notice, '这个提问已在其他地方回答。')
  assert.equal(a.snapshot().answering, false)
})

async function inboxFixture(t, { extra, legacy = false } = {}) {
  const f = fixture(), responses = new Map()
  const snapshot = { inboxes: [], messages: [] }
  const writes = () => f.calls.filter(call => call.body && call.url === '/sessions/a/inbox')
  const runs = () => f.calls.filter(call => call.body && call.url === '/sessions/a/runs')
  let override
  const active = (id, parentNodeId = null) => {
    const row = { id, sessionId: 'a', input: id, history: { kind: 'tree', parentNodeId }, status: 'running', revision: 1, createdAt: id }
    f.rows.set(id, row)
    return row
  }
  f.intercept((url, body) => {
    const custom = override?.(url, body)
    if (custom !== undefined) return custom
    if (url === '/sessions/a/inbox/actions') return structuredClone(snapshot)
    if (url.startsWith('/sessions/a/inbox/by-key/')) {
      const receipt = responses.get(url.split('/').at(-1))
      if (!receipt) throw Object.assign(new Error('missing'), { status: 404, code: 'inbox-not-found' })
      return receipt
    }
    if (url !== '/sessions/a/inbox') return
    if (!body) return structuredClone(snapshot)
    const inboxId = body.inboxId ?? body.runId
    const row = { id: 'message-' + responses.size, sequence: responses.size + 1, inboxId, revision: 1, delivery: body.delivery,
      status: 'pending', input: body.input, ...(body.delivery === 'steer' ? { runId: body.runId } : {}) }
    if (!snapshot.inboxes.some(item => item.id === inboxId)) snapshot.inboxes.push({ id: inboxId, currentNodeId: null, activeRunId: body.runId, revision: 1 })
    snapshot.messages.push(row)
    responses.set(body.idempotencyKey, row)
    return row
  })
  const a = f.make('a', { drafts: createDraftStore(f.store), questions: async () => true, inbox: async () => !legacy, ...extra })
  await f.load(a); t.after(() => a.dispose())
  return { ...f, a, snapshot, responses, active, writes, runs, override: fn => { override = fn } }
}

test('idle is guarded, active input queues, steering targets the exact Run and parallel branches stay explicit', async t => {
  const f = await inboxFixture(t), { a } = f
  a.setDraft('first'); await a.submit(); await a.refresh()
  assert.equal(f.runs()[0].body.onlyIfIdle, true)
  const [original] = f.rows.keys()
  a.setDraft('second'); await a.submit(); await a.refresh()
  assert.deepEqual(f.writes()[0].body, { delivery: 'queue', runId: original, input: 'second', questions: true, idempotencyKey: f.writes()[0].body.idempotencyKey })
  assert.equal(f.pending.get('a'), undefined)
  assert.equal(a.snapshot().inbox.messages.length, 1)
  a.setDraft('adjust'); await a.submit('steer'); await a.refresh()
  assert.deepEqual(f.writes()[1].body, { delivery: 'steer', runId: original, input: 'adjust', idempotencyKey: f.writes()[1].body.idempotencyKey })
  assert.equal(f.runs().length, 1)
  a.setDraft('another branch'); await a.submit('parallel'); await a.refresh()
  assert.equal(f.runs().length, 2)
  assert.equal(f.runs()[1].body.onlyIfIdle, undefined)
  assert.equal(f.runs()[1].body.parentNodeId, null)
})

test('a branch draft survives sibling churn, refresh and completion without being redirected', async t => {
  const f = await inboxFixture(t), { a } = f
  f.active('a1'); f.active('a2'); f.active('other', 'elsewhere'); await a.refresh()
  assert.equal(a.snapshot().destination.mode, 'choose')
  assert.equal(a.snapshot().destination.choices.length, 2)
  a.setDraft('specific'); await a.submit()
  assert.equal(f.runs().length + f.writes().length, 0)
  a.selectTarget({ kind: 'run', id: 'a1' })
  const restored = createDraftStore(f.store)
  assert.deepEqual(restored.get('a', null).target, { kind: 'run', id: 'a1' })
  a.focusRun('a2')
  f.finish('a1'); await a.refresh()
  assert.equal(a.snapshot().destination.mode, 'stale')
  await a.submit(); await a.submit('steer')
  assert.equal(f.runs().length + f.writes().length, 0)
  assert.equal(a.snapshot().draft, 'specific')
  await a.submit('continue')
  assert.equal(f.runs()[0].body.parentNodeId, 'node-a1')
  assert.equal(f.runs()[0].body.onlyIfIdle, true)
})

test('the original branch follows the actual queue cursor even when several completions happened between hints', async t => {
  const f = await inboxFixture(t), { a, snapshot } = f
  f.active('seed'); await a.refresh()
  a.setDraft('follow'); await a.submit(); await a.refresh()
  f.finish('seed')
  f.active('next', 'node-seed'); f.finish('next')
  f.active('last', 'node-next')
  snapshot.inboxes[0] = { id: 'seed', currentNodeId: 'node-next', activeRunId: 'last', revision: 3 }
  snapshot.messages = []
  await a.refresh()
  assert.equal(a.snapshot().position.viewNodeId, 'node-next')
  assert.equal(a.snapshot().position.follow.runId, 'last')
  assert.equal(a.snapshot().destination.selected.run.id, 'last')
  a.setDraft('stay here')
  f.finish('last'); snapshot.inboxes[0] = { id: 'seed', currentNodeId: 'node-last', revision: 4 }
  await a.refresh()
  assert.equal(a.snapshot().position.viewNodeId, 'node-next')
  assert.equal(a.snapshot().draft, 'stay here')
})

test('a missing inbox receipt is queried using only the original key and never submitted as a Run', async t => {
  const f = await inboxFixture(t), { a } = f
  f.active('one'); await a.refresh()
  f.override((url, body) => {
    if (url === '/sessions/a/inbox' && body) {
      assert.equal(f.pending.get('a').destination.delivery, 'steer')
      assert.equal(createPendingStore(f.store).get('a').destination.runId, 'one')
      throw new Error('reply lost')
    }
  })
  a.setDraft('guide'); await a.submit('steer'); await a.refresh()
  const value = f.pending.get('a')
  assert.ok(value)
  assert.equal(f.writes().length, 1); assert.equal(f.runs().length, 0)
  f.responses.set(value.idempotencyKey, { id: 'm', status: 'bound', runId: 'one', inboxId: 'one', delivery: 'steer', input: 'guide' })
  await a.refresh()
  assert.equal(f.pending.get('a'), undefined)
  assert.equal(f.writes().length, 1); assert.equal(f.runs().length, 0)
  assert.equal(f.calls.some(call => call.url.includes('/runs/by-key/')), false)
})

test('queued files are prepared once, images and files cannot accidentally become a text-only steering request', async t => {
  const f = await inboxFixture(t), { a } = f
  f.active('one'); await a.refresh()
  a.setDraft('with attachment')
  a.setFiles([{ id: 'f', selection: { kind: 'project-file', path: 'example.txt' } }])
  f.override((url, body) => {
    if (url.endsWith('/project-files/prepare')) return [fileRef]
    if (url.endsWith('/project-files/renew')) return { valid: [fileRef], invalid: [] }
  })
  await a.submit('steer')
  assert.equal(f.writes().length, 0)
  assert.equal(a.snapshot().files.length, 1)
  assert.equal(a.snapshot().draft, 'with attachment')
  await a.submit()
  assert.deepEqual(f.writes()[0].body.files, [{ snapshotId: fileRef.snapshotId }])
  assert.equal(f.calls.filter(call => call.url.endsWith('/project-files/prepare')).length, 1)
  assert.equal(f.runs().length, 0)
})

test('paused queues keep their identity, actions are revision-checked and invalid selection restores the draft', async t => {
  const f = await inboxFixture(t), { a, snapshot } = f
  snapshot.inboxes.push({ id: 'q', currentNodeId: null, paused: 'failed', revision: 8 })
  snapshot.messages.push({ id: 'queued', inboxId: 'q', sequence: 0, revision: 1, status: 'pending', delivery: 'queue', input: 'pending' })
  await a.refresh()
  a.setDraft('wait'); await a.submit(); await a.refresh()
  assert.equal(f.writes()[0].body.inboxId, 'q')
  assert.equal(f.writes()[0].body.runId, undefined)
  const action = { id: 'q', action: 'resume', revision: 8 }
  await a.inboxAction(action)
  assert.deepEqual(f.calls.find(call => call.url.endsWith('/inbox/actions')).body, action)
  f.override((url, body) => {
    if (body && url.endsWith('/inbox')) throw Object.assign(new Error('stale'), { code: 'inbox-stale', status: 409 })
  })
  a.setDraft('recover'); await a.submit()
  assert.equal(a.snapshot().draft, 'recover'); assert.equal(f.pending.get('a'), undefined)
  assert.equal(f.runs().length, 0)
})

test('legacy capability keeps direct sends while a failed lookup cannot silently open a sibling', async t => {
  const legacy = await inboxFixture(t, { legacy: true })
  legacy.active('one'); await legacy.a.refresh()
  assert.equal(legacy.a.snapshot().destination.mode, 'legacy')
  legacy.a.setDraft('parallel'); await legacy.a.submit()
  assert.equal(legacy.runs().length, 1)
  assert.equal(legacy.runs()[0].body.onlyIfIdle, undefined)
  assert.equal(legacy.calls.some(call => call.url.endsWith('/inbox')), false)
  const unavailable = await inboxFixture(t, { extra: { inbox: async () => undefined } })
  unavailable.a.setDraft('unsent'); await unavailable.a.submit()
  assert.equal(unavailable.runs().length, 0); assert.equal(unavailable.a.snapshot().draft, 'unsent')
})
