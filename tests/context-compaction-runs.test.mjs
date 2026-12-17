import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { summaryEvent } from '../packages/app-harness/dist/core/session/history-boundary.js'
import { jsonResponse, nativeAnswer, nativeHarness, nativeProtocolIds, requestTexts } from './helpers/native-harness.mjs'

const limit = 10_000 // soft 7,500 · hard 9,000
const framed = text => summaryEvent(text, 1).parts[0].text
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes }); return { promise, resolve } }
const isSummary = body => JSON.stringify(body).includes('You are compacting a conversation')

/**
 * Summary requests are answered by `state.summary` and counted apart from Run requests,
 * because background generations interleave with Runs.
 */
async function fixture(t, options = {}) {
  const directory = options.directory ?? mkdtempSync(join(tmpdir(), 'anybox-compaction-runs-'))
  const state = options.state ?? { requests: [], responses: [], summaries: [], runs: [] }
  state.route = async body => {
    if (!isSummary(body)) { state.runs.push(body); return undefined }
    state.summaries.push(body)
    return state.summary ? state.summary(body) : jsonResponse({ error: { message: 'no summary scripted' } }, 500)
  }
  const { directory: _directory, state: _state, ...harnessOptions } = options
  const f = await nativeHarness(directory, state, { models: [{ id: 'default', context: limit }], ...harnessOptions })
  let closed = false
  f.closeOnce = () => { closed = true; return f.close() }
  f.directory = directory
  f.protocolId = harnessOptions.protocolId ?? 'chat-completions'
  f.reply = (text, inputTokens) => state.responses.push(nativeAnswer(f.protocolId, text, inputTokens))
  f.summarize = text => { state.summary = () => nativeAnswer(f.protocolId, text) }
  f.settled = async (sessionId, nodeId, expected = 'completed') => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const status = await f.compaction.status(sessionId, nodeId)
      if (status.state === expected) return status
      await delay(10)
    }
    assert.fail(`compaction did not reach ${expected}`)
  }
  f.prepares = []
  const registry = f.root.get('harness.protocol-agents'), prepare = registry.prepare.bind(registry)
  registry.prepare = input => { f.prepares.push(input); return prepare(input) }
  t.after(async () => { if (!closed) await f.close().catch(() => {}); if (!options.directory) rmSync(directory, { recursive: true, force: true }) })
  return f
}
const texts = (f, body) => requestTexts(f.protocolId, body)

for (const protocolId of nativeProtocolIds) test(`${protocolId}: a settled Run past the soft threshold is summarized in the background and the next Run starts from the summary`, async t => {
  const f = await fixture(t, { protocolId })
  const session = await f.createSession()
  f.summarize('The opening exchange is summarized here.')
  f.reply('first answer', 8_000)
  const first = await f.run(session.id, null, 'first question')
  const { compaction } = await f.settled(session.id, first.resultNodeId)
  assert.equal(f.state.summaries.length, 1)
  assert.equal(compaction.tokensBefore >= 8_000, true, 'the settlement estimate is recorded')
  assert.equal(compaction.modelId, 'default')
  assert.equal(first.compactionId, undefined, 'compaction never changes the covered Run')

  f.prepares.length = 0
  f.reply('second answer', 300)
  const second = await f.run(session.id, first.resultNodeId, 'second question')
  assert.equal(second.compactionId, compaction.id)
  assert.equal(f.prepares.length, 1, 'an existing summary is used directly')
  assert.deepEqual(f.prepares[0].applicationHistory.events, [summaryEvent(compaction.summary, 1)])
  const request = f.state.runs.at(-1)
  assert.deepEqual(texts(f, request).slice(-2), [framed(compaction.summary), 'second question'])
  const sent = JSON.stringify(request)
  assert.equal(sent.includes('first question'), false)
  assert.equal(sent.includes('first answer'), false)
  assert.ok(sent.includes('Root instructions'), 'the initial instructions are still sent')
  assert.ok(second.estimatedInputTokens < 1_000, 'the boundary Run is estimated on the summary')
  assert.equal(f.state.summaries.length, 1, 'a small context is not summarized again')

  // The following Run continues natively from the boundary and never reloads what the summary replaced.
  f.reply('third answer', 400)
  const third = await f.run(session.id, second.resultNodeId, 'third question')
  assert.equal(third.compactionId, undefined)
  const continued = JSON.stringify(f.state.runs.at(-1))
  assert.equal(continued.includes('first question'), false)
  for (const text of [compaction.summary, 'second question', 'second answer', 'third question']) assert.ok(continued.includes(text), text)
  assert.deepEqual((await f.harness.getNodePath(session.id, third.resultNodeId)).map(node => node.input), ['first question', 'second question', 'third question'])
  assert.deepEqual(await f.harness.getContextCompaction(session.id, compaction.id), compaction)
})

test('restart, an earlier branch and a protocol switch each load the history their path defines', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-compaction-restart-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const options = { directory, models: [{ id: 'default', context: limit }, { id: 'responses-model', protocolId: 'responses' }] }
  let f = await fixture(t, options)
  const session = await f.createSession()
  f.summarize('Summary of the first turn.')
  f.reply('first answer', 8_000)
  const first = await f.run(session.id, null, 'first question')
  const { compaction } = await f.settled(session.id, first.resultNodeId)
  f.reply('second answer', 300)
  const second = await f.run(session.id, first.resultNodeId, 'second question')
  f.reply('third answer', 400)
  const third = await f.run(session.id, second.resultNodeId, 'third question')
  const warm = f.state.runs.at(-1).messages
  await f.closeOnce()

  // A cold process rebuilds the same request from the ledger: summary prefix, then the native suffix.
  f = await fixture(t, { ...options, state: f.state })
  f.reply('third answer again', 400)
  const cold = await f.run(session.id, second.resultNodeId, 'third question', { key: 'third after restart' })
  assert.deepEqual(f.state.runs.at(-1).messages, warm)
  assert.equal(cold.compactionId, undefined)
  assert.equal(f.prepares.at(-1).history.applicationPrefix.length, 1)
  assert.deepEqual(f.prepares.at(-1).history.applicationPrefix, [summaryEvent(compaction.summary, 1)])

  // Switching protocol after the boundary translates the summary and what followed it.
  f.state.responses.push(nativeAnswer('responses', 'fourth answer'))
  const switched = await f.run(session.id, third.resultNodeId, 'fourth question', { modelId: 'responses-model' })
  assert.equal(switched.modelSnapshot.protocolId, 'responses')
  assert.equal(switched.compactionId, undefined)
  assert.deepEqual(requestTexts('responses', f.state.runs.at(-1)).slice(-6),
    [framed(compaction.summary), 'second question', 'second answer', 'third question', 'third answer', 'fourth question'])
  assert.equal(JSON.stringify(f.state.runs.at(-1)).includes('first question'), false)

  // A sibling of the covered node was never compacted and sends its complete history.
  f.reply('sibling answer', 300)
  await f.run(session.id, null, 'sibling root')
  f.reply('branch answer', 300)
  const root = (await f.harness.listNodes(session.id, null)).nodes.find(node => node.input === 'sibling root')
  await f.run(session.id, root.id, 'branch question')
  assert.deepEqual(texts(f, f.state.runs.at(-1)).slice(-3), ['sibling root', 'sibling answer', 'branch question'])
  assert.equal(JSON.stringify(f.state.runs.at(-1)).includes('Summary of the first turn'), false)
})

test('a compacted path that grows again is summarized from the earlier summary and what followed it', async t => {
  const f = await fixture(t)
  const session = await f.createSession()
  f.summarize('First summary.')
  f.reply('first answer', 8_000)
  const first = await f.run(session.id, null, 'first question')
  const earlier = (await f.settled(session.id, first.resultNodeId)).compaction
  f.summarize('Second summary.')
  f.reply('second answer', 8_200)
  const second = await f.run(session.id, first.resultNodeId, 'second question')
  const later = (await f.settled(session.id, second.resultNodeId)).compaction
  assert.equal(f.state.summaries.at(-1).messages.at(-1).content,
    '<earlier-summary>\nFirst summary.\n</earlier-summary>\n\n<transcript>\n[User]\nsecond question\n\n[Assistant]\nsecond answer\n</transcript>\n\nWrite the summary now.')
  assert.notEqual(later.id, earlier.id)
  f.reply('third answer', 200)
  const third = await f.run(session.id, second.resultNodeId, 'third question')
  assert.equal(third.compactionId, later.id)
  assert.deepEqual(texts(f, f.state.runs.at(-1)).slice(-2), [framed('Second summary.'), 'third question'])
  assert.equal(JSON.stringify(f.state.runs.at(-1)).includes('First summary.'), false, 'the latest summary stands alone')
})

test('no summary is generated below the soft threshold or when the model limit is unknown', async t => {
  const f = await fixture(t, { models: [{ id: 'default', context: limit }, { id: 'unbounded' }] })
  const bounded = await f.createSession()
  f.reply('first answer', 7_000)
  const first = await f.run(bounded.id, null, 'first question')
  const unbounded = await f.createSession('unbounded')
  f.reply('huge answer', 5_000_000)
  const huge = await f.run(unbounded.id, null, 'huge question')
  f.reply('next answer', 5_000_100)
  await f.run(unbounded.id, huge.resultNodeId, 'next question')
  await delay(50)
  assert.equal(f.state.summaries.length, 0)
  assert.deepEqual(await f.compaction.status(bounded.id, first.resultNodeId), { state: 'none' })
  // Manual compaction stays available without a limit.
  f.summarize('Manual summary.')
  assert.equal((await f.compaction.compact(unbounded.id, huge.resultNodeId)).summary, 'Manual summary.')
})

test('between the thresholds a Run does not wait for an unfinished summary', async t => {
  const f = await fixture(t)
  const session = await f.createSession()
  const held = deferred()
  f.state.summary = async () => { await held.promise; return nativeAnswer('chat-completions', 'Late summary.') }
  f.reply('first answer', 8_000)
  const first = await f.run(session.id, null, 'first question')
  await f.settled(session.id, first.resultNodeId, 'running')
  f.reply('second answer')
  const second = await f.run(session.id, first.resultNodeId, 'second question')
  assert.equal(second.compactionId, undefined)
  assert.deepEqual(texts(f, f.state.runs.at(-1)).slice(-3), ['first question', 'first answer', 'second question'])
  assert.equal((await f.compaction.status(session.id, first.resultNodeId)).state, 'running')
  held.resolve()
  await f.settled(session.id, first.resultNodeId)
  await f.settled(session.id, second.resultNodeId)
})

test('at the hard threshold admission waits for the summary, and concurrent Runs on the parent share it', async t => {
  const f = await fixture(t)
  const session = await f.createSession()
  const held = deferred()
  f.state.summary = async () => { await held.promise; return nativeAnswer('chat-completions', 'Shared summary.') }
  f.reply('first answer', 9_500)
  const first = await f.run(session.id, null, 'first question')
  await f.settled(session.id, first.resultNodeId, 'running')

  f.prepares.length = 0
  const input = { sessionId: session.id, parentNodeId: first.resultNodeId }
  let accepted = 0
  const starts = ['a', 'b'].map(key => f.harness.startRun({ ...input, input: `question ${key}`, idempotencyKey: key }).then(run => { accepted++; return run }))
  await delay(80)
  assert.equal(accepted, 0, 'both admissions wait for the summary')
  assert.equal(f.root.get('harness.run-admission').busy(), true)
  assert.equal(f.state.summaries.length, 1, 'the background generation is joined, not repeated')
  assert.equal((await f.harness.listRuns(session.id)).length, 1)
  assert.equal(f.state.runs.length, 1, 'nothing was sent for the waiting Runs')

  f.reply('answer one'); f.reply('answer two')
  held.resolve()
  const runs = await Promise.all(starts)
  const settled = await Promise.all(runs.map(run => f.harness.waitRun(run.id)))
  const { compaction } = await f.compaction.status(session.id, first.resultNodeId)
  assert.deepEqual(settled.map(run => [run.status, run.compactionId]), [['completed', compaction.id], ['completed', compaction.id]])
  assert.equal(f.state.summaries.length, 1)
  for (const body of f.state.runs.slice(-2)) {
    assert.equal(JSON.stringify(body).includes('first question'), false)
    assert.equal(texts(f, body).at(-2), framed('Shared summary.'))
  }
  // Each waiting Run prepared the full history once, closed it, then prepared once from the summary.
  assert.equal(f.prepares.length, 4)
  assert.equal(f.prepares.filter(prepared => prepared.applicationHistory).length, 2)

  // A repeated submission returns the accepted Run and neither prepares nor summarizes.
  f.prepares.length = 0
  const repeated = await f.harness.startRun({ ...input, input: 'question a', idempotencyKey: 'a' })
  assert.equal(repeated.id, runs[0].id)
  assert.equal(f.prepares.length, 0)
  assert.equal(f.state.summaries.length, 1)
  assert.equal(f.state.runs.length, 3)
})

test('closing while admission waits for a summary cancels the wait and accepts nothing', async t => {
  const f = await fixture(t)
  const session = await f.createSession()
  let cancelled = false
  f.state.summary = () => new Response(new ReadableStream({ cancel() { cancelled = true } }))
  f.reply('first answer', 9_500)
  const first = await f.run(session.id, null, 'first question')
  await f.settled(session.id, first.resultNodeId, 'running')
  const start = f.harness.startRun({ sessionId: session.id, parentNodeId: first.resultNodeId, input: 'second question', idempotencyKey: 'waiting' })
  void start.catch(() => {})
  await delay(80)
  assert.equal(f.root.get('harness.run-admission').busy(), true)
  await f.closeOnce()
  await assert.rejects(start)
  assert.equal(cancelled, true, 'the summary transport was cancelled')
  assert.equal(f.state.runs.length, 1)
})

test('a failed summary below the limit sends the complete history, and at the limit refuses the Run', async t => {
  const f = await fixture(t)
  const session = await f.createSession()
  f.reply('first answer', 9_500)
  const first = await f.run(session.id, null, 'first question')
  await f.settled(session.id, first.resultNodeId, 'failed')
  assert.equal(f.state.summaries.length, 1, 'the background attempt failed')

  f.prepares.length = 0
  f.reply('second answer', 9_600)
  const second = await f.run(session.id, first.resultNodeId, 'second question')
  assert.equal(second.compactionId, undefined)
  assert.deepEqual(texts(f, f.state.runs.at(-1)).slice(-3), ['first question', 'first answer', 'second question'])
  assert.equal(f.state.summaries.length >= 2, true, 'admission tried once more before falling back')
  assert.equal(await f.harness.findContextCompaction(session.id, first.resultNodeId), undefined)
  await f.settled(session.id, second.resultNodeId, 'failed')

  // At the limit there is no fallback: the input is refused before the provider sees it.
  const sent = f.state.runs.length, attempts = f.state.summaries.length
  const large = { sessionId: session.id, parentNodeId: second.resultNodeId, input: 'y'.repeat(1_800), idempotencyKey: 'too-large' }
  await assert.rejects(f.harness.startRun(large), { category: 'context-window-exceeded' })
  assert.equal(f.state.runs.length, sent)
  assert.equal(f.state.summaries.length, attempts + 1)
  assert.equal(await f.harness.getRunByKey(session.id, 'too-large'), undefined)
  assert.equal(f.root.get('harness.run-admission').busy(), false)

  // Once a summary succeeds the same input is accepted on the compacted context.
  f.summarize('Recovered summary.')
  f.reply('third answer', 900)
  const third = await f.harness.waitRun((await f.harness.startRun(large)).id)
  assert.equal(third.status, 'completed')
  assert.equal(third.compactionId, (await f.harness.findContextCompaction(session.id, second.resultNodeId)).id)
  assert.equal(JSON.stringify(f.state.runs.at(-1)).includes('first question'), false)
})

test('an input that exceeds the limit even on a summary is refused', async t => {
  const f = await fixture(t)
  const session = await f.createSession()
  f.summarize('Summary.')
  f.reply('first answer', 8_000)
  const first = await f.run(session.id, null, 'first question')
  await f.settled(session.id, first.resultNodeId)
  const sent = f.state.runs.length
  await assert.rejects(f.harness.startRun({ sessionId: session.id, parentNodeId: first.resultNodeId, input: 'z'.repeat(31_000), idempotencyKey: 'huge' }),
    { category: 'context-window-exceeded' })
  assert.equal(f.state.runs.length, sent)
  assert.equal((await f.harness.listRuns(session.id)).length, 1)
  // A root-level input has nothing to compact either.
  await assert.rejects(f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'z'.repeat(31_000), idempotencyKey: 'huge-root' }),
    { category: 'context-window-exceeded' })
  assert.equal(f.state.summaries.length, 1)
})
