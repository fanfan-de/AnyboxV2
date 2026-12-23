import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { nativeHarness } from './helpers/native-harness.mjs'
import { completedOutcome, registerNativeRun, sessionInitialization } from './helpers/native-records.mjs'
import { deferred } from './helpers/controlled-models.mjs'
import { startHarnessServerHttp } from './helpers/harness-server-http.mjs'
import { decodeProtocolView } from '../packages/app-harness/dist/core/view/decode.js'

async function fixture(t, state = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-run-view-'))
  const f = await nativeHarness(directory, state, { http: true })
  t.after(async () => { try { await f.close() } finally { rmSync(directory, { recursive: true, force: true }) } })
  const session = await f.createSession(), runs = f.root.get('harness.session-runs')
  const seed = async (id, records) => {
    await registerNativeRun(runs, id, { sessionId: session.id, input: id, parentNodeId: null, idempotencyKey: id },
      'now', [], undefined, sessionInitialization(session), {
        access: { agentId: session.agentId, functions: [] }, selectionVersion: session.environmentSelection.version,
      })
    await runs.settleRun(id, { ...completedOutcome(id, 'answer'), records }, 'now')
  }
  const get = async (id, query = '', status = 200) => {
    const result = await fetch(`${f.web.url}/api/v1/runs/${id}/view${query ? '?' + query : ''}`)
    const data = await result.json()
    assert.equal(result.status, status, `${query}: ${JSON.stringify(data).slice(0, 200)}`)
    assert.doesNotMatch(JSON.stringify(data), /private-marker|private-key|payload_json/)
    return data
  }
  return { seed, get, sessionId: session.id, harness: f.harness, db: f.root.get('local-storage') }
}

test('cancelling before the first response leaves a truncated request in the ordinary view and an empty history page', async t => {
  const entered = deferred(), release = deferred()
  const f = await fixture(t, { gate() { entered.resolve(); return release.promise } })
  try {
    const input = 'x'.repeat(17_500)
    const { id } = await f.harness.startRun({ sessionId: f.sessionId, parentNodeId: null, input, idempotencyKey: 'long-cancel' })
    await entered.promise
    await f.harness.cancelRun(id)
    assert.equal((await f.harness.waitRun(id)).status, 'cancelled')
    assert.deepEqual((await f.harness.getRunRecords(id)).map(record => record.kind), ['request'])

    const view = await f.get(id)
    assert.equal(view.runId, id)
    assert.equal(view.sessionId, f.sessionId)
    assert.equal(view.protocolId, 'chat-completions')
    assert.equal(view.status, 'committed')
    assert.deepEqual(view.exchanges.map(exchange => exchange.blocks.map(block => block.type)), [['harness.display_limit'], []])
    const preview = view.exchanges[1].inputs.find(item => item.role === 'user').text
    assert.ok(preview.length > 0 && preview.length < input.length)
    assert.deepEqual(await f.get(id, 'history=1'), { snapshot: { ...view, exchanges: [] }, fields: [] })
  } finally { release.resolve() }
})

test('history pages through 200 exchanges in order, leaving requests and checkpoints out of the public pages', async t => {
  const f = await fixture(t)
  const entries = Array.from({ length: 200 }, (_, n) => completedOutcome(n === 199 ? 'task' : String(n), 'answer-' + n).records)
  entries[0][1].kind = 'diagnostic'
  await f.seed('task', [...entries.flat(), { id: 'checkpoint', kind: 'checkpoint', formatVersion: 1, payload: 'private-marker' }])
  const original = await f.harness.getRunRecords('task')
  const latest = await f.harness.getRunDisplayRecords('task', { kind: 'latest' })
  assert.equal(latest.more, true)
  assert.equal(latest.records.length, 128)
  assert.equal(latest.records.at(-1).id, 'response:task')
  const view = await f.get('task')
  assert.equal(view.exchanges[0].blocks[0].type, 'harness.display_limit')
  assert.equal(view.exchanges.at(-1).blocks[0].text, 'answer-199')
  const exchanges = []
  let cursor, pages = 0
  do {
    const { snapshot, older } = await f.get('task', new URLSearchParams({ history: '1', ...cursor }))
    assert.deepEqual(decodeProtocolView(snapshot), snapshot)
    assert.equal(snapshot.runId, 'task')
    assert.equal(snapshot.status, 'committed')
    assert.equal(snapshot.exchanges.length, 8)
    assert.ok(snapshot.exchanges.every(exchange => !exchange.inputs))
    exchanges.unshift(...snapshot.exchanges)
    assert.ok(++pages <= 25)
    cursor = older
  } while (cursor)
  assert.equal(pages, 25)
  assert.equal(exchanges[0].nativeState.diagnostic, true)
  assert.deepEqual(exchanges.map(exchange => exchange.blocks[0].text), entries.map((_, n) => 'answer-' + n))
  assert.deepEqual(await f.harness.getRunRecords('task'), original)
})

test('a cursor inside one response resumes at the precise block before continuing to earlier exchanges', async t => {
  const f = await fixture(t)
  const entries = completedOutcome('many', 'answer').records
  const content = Array.from({ length: 300 }, (_, n) => ({ text: 'step-' + n }))
  entries[1].payload.choices[0].message.content = content
  await f.seed('many', [...completedOutcome('first', 'previous').records, ...entries])
  let cursor
  const texts = []
  do {
    const { snapshot, older } = await f.get('many', new URLSearchParams({ history: '1', ...cursor }))
    const blocks = snapshot.exchanges.flatMap(exchange => exchange.blocks)
    assert.ok(blocks.length > 0 && blocks.length <= 128)
    texts.unshift(...blocks.map(block => block.text))
    assert.ok(texts.length <= 301)
    if (!cursor) assert.equal(older.end, 171)
    cursor = older
  } while (cursor)
  assert.deepEqual(texts, ['previous', ...content.map(part => part.text)])
})

test('display reads limit bytes before decoding, preserve isolated large records and restrict field lookups to a single Run', async t => {
  const f = await fixture(t)
  const reasoning = '开'.repeat(65_535) + '🌐' + '终'.repeat(30_000)
  const large = completedOutcome('large', 'answer').records
  large[1].payload.choices[0].message.reasoning_content = reasoning
  large[1].payload.signature = 'private-key'
  await f.seed('large', [...completedOutcome('previous', 'old').records, ...large])
  await f.seed('other', completedOutcome('other', 'answer').records)
  const page = await f.harness.getRunDisplayRecords('large', { kind: 'history' })
  assert.equal(page.more, true)
  assert.deepEqual(page.records.map(record => record.id), ['response:large'])
  const { snapshot, fields, older } = await f.get('large', 'history=1')
  assert.equal(snapshot.exchanges[0].blocks[1].text, 'answer')
  assert.equal(snapshot.exchanges[0].blocks[0].text, reasoning.slice(0, 256))
  const seq = page.records[0].seq
  assert.equal(fields[0].record, seq)
  assert.equal(fields[0].total, reasoning.length)
  assert.deepEqual(older, { before: seq })
  const partial = await f.get('large', `history=1&before=${seq}&end=0&sub=0`)
  assert.equal(partial.snapshot.exchanges[0].blocks.length, 1)
  assert.equal(partial.snapshot.exchanges[0].blocks[0].type, 'chat.reasoning_content')
  const field = `record=${seq}&block=0&part=0&offset=`
  const first = await f.get('large', field + '0'), second = await f.get('large', field + first.text.length)
  assert.equal(first.text + second.text, reasoning)
  assert.ok(!first.text.endsWith('\uD83C'))
  await f.get('large', field + '65536', 404)
  await f.get('large', field + reasoning.length, 404)
  await f.get('large', `record=${seq}&block=400&part=0&offset=0`, 404)
  await f.get('large', `record=${seq}&block=0&part=3&offset=0`, 404)
  await f.get('other', field + '0', 404)
  await f.get('other', `history=1&before=${seq}&end=0&sub=0`, 404)
  await f.get('large', `history=1&before=${seq}&end=20&sub=0`, 404)
  const request = await f.db.read(reader => reader.get("SELECT seq FROM harness_native_records WHERE id = 'request:large'"))
  await f.get('large', `record=${request.seq}&block=0&part=0&offset=0`, 404)
  assert.equal((await f.get('large', `history=1&before=${seq}`)).snapshot.exchanges[0].blocks[0].text, 'old')
  await f.get('missing', 'history=1', 404)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(f.harness.getRunDisplayRecords('large', { kind: 'history' }, controller.signal), { name: 'AbortError' })
})

test('ordinary views mark an omitted large request and reject incomplete, duplicate or ambiguous history queries', async t => {
  const f = await fixture(t)
  const records = completedOutcome('task', 'answer').records
  records[0].payload.messages[0].content = '中'.repeat(90_000)
  await f.seed('task', records)
  const latest = await f.harness.getRunDisplayRecords('task', { kind: 'latest' })
  assert.equal(latest.more, true)
  assert.deepEqual(latest.records.map(record => record.kind), ['response'])
  const view = await f.get('task')
  assert.equal(view.exchanges[0].blocks[0].type, 'harness.display_limit')
  assert.equal(view.exchanges[1].blocks[0].text, 'answer')
  assert.equal(view.exchanges[1].inputs, undefined)
  for (const query of [
    'history=0', 'other=1', 'history=1&history=1', 'history=1&before=0', 'history=1&before=1.2',
    'history=1&before=9007199254740992', 'history=1&end=0&sub=0', 'history=1&before=1&end=0',
    'history=1&before=1&end=1&sub=-1', 'history=1&before=1&end=1&end=1',
    'record=1', 'record=1&block=1&part=0', 'record=1&block=0&offset=0&offset=0',
    'record=1&block=0&part=0&offset=-1', 'record=1&block=0&part=0&offset=0&history=1',
    'record=0&block=0&part=1&offset=1', 'record=1&block=NaN&part=0&offset=1',
  ]) await f.get('task', query, 400)
})

test('disconnect cancels the history read and HTTP shutdown joins its real exit', async () => {
  const started = deferred(), cancelled = deferred(), exit = deferred()
  const web = await startHarnessServerHttp({ async getRunHistory(id, query, signal) {
    signal.addEventListener('abort', () => cancelled.resolve(), { once: true })
    started.resolve()
    await exit.promise
  } })
  const client = new AbortController()
  const request = fetch(web.url + '/api/v1/runs/task/view?history=1', { signal: client.signal }).catch(error => error)
  try {
    await started.promise
    client.abort()
    await cancelled.promise
    let closed = false
    const closing = web.close().then(() => { closed = true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(closed, false)
    exit.resolve()
    await closing
    assert.equal(closed, true)
  } finally { exit.resolve(); await request; await web.close() }
})
