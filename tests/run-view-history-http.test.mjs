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

test('indexed overview crosses the eight-response cut and only materializes the visible result', async t => {
  const f = await fixture(t)
  const rows = [2,2,2,2,1,1,1,1,1].map((count, n) => {
    const row = completedOutcome(String(n), '').records[1]
    const choice = row.payload.choices[0]
    choice.finish_reason = 'tool_calls'
    choice.message.reasoning_content = 'unopened-thought'
    choice.message.tool_calls = Array.from({ length: count }, (_, at) => ({
      id: 'tc-' + n + '-' + at, type: 'function',
      function: { name: n === 8 ? 'apply_patch' : 'exec_command', arguments: JSON.stringify({ cmd: 'unopened-command' + 'x'.repeat(21000) }) },
    }))
    return row
  })
  const final = completedOutcome('task', 'final answer').records[1]
  await f.seed('task', [...rows, final])
  const view = await f.get('task')
  assert.equal(view.exchanges[0].id, 'display-limit')
  const reads = [], read = f.db.read
  f.db.read = (work, signal) => read(reader => work({ ...reader, all(sql, args) {
    if (sql.includes('SELECT seq, id, exchange_id, kind, payload_json')) reads.push(args)
    return reader.all(sql, args)
  } }), signal)
  const overview = await f.get('task', 'activity=1')
  f.db.read = read
  assert.equal(reads.length, 1)
  assert.equal(reads[0][1], reads[0][2])
  assert.equal(overview.revision, view.viewRevision)
  assert.deepEqual(overview.segments.map(item => item.kind), ['process', 'content'])
  const [process, answer] = overview.segments
  assert.equal(process.whole, true)
  assert.equal(process.reasoning, 9)
  assert.equal(process.calls.length, 13)
  assert.equal(process.calls.at(-1).name, 'apply_patch')
  assert.equal(answer.page.snapshot.exchanges[0].blocks[0].text, 'final answer')
  assert.doesNotMatch(JSON.stringify(overview), /unopened-|arguments|payload_json/)
  const { record, block, sub } = process.last
  const page = await f.get('task', new URLSearchParams({ history: '1', before: record, end: block, sub }))
  assert.equal(page.snapshot.exchanges.length, 8)
  assert.equal(page.snapshot.exchanges.at(-1).id, process.last.exchangeId)
  assert.equal(page.snapshot.exchanges.at(-1).blocks.at(-1).id, process.last.blockId)
  assert.ok(page.older)
  assert.equal(process.staged, undefined)
  await f.get('task', 'activity=1&before=8', 404)
  await f.get('task', 'activity=1&stages=1', 404)
  await f.get('task', 'activity=1&activity=1', 400)
  await f.get('task', 'activity=0', 400)
})

test('a thousand calls keep one light overview, with progress pages and direct jumps by call ordinal', async t => {
  const f = await fixture(t)
  const rows = Array.from({ length: 1000 }, (_, i) => {
    const row = completedOutcome(String(i), i && i % 5 === 0 ? 'progress-' + i : '').records[1]
    const choice = row.payload.choices[0]
    choice.finish_reason = 'tool_calls'
    choice.message.reasoning_content = 'unopened-thought'
    choice.message.tool_calls = [{ id: 'tc-' + i, type: 'function', function: { name: 'bash', arguments: '{"command":"secret-command"}' } }]
    return row
  })
  const final = completedOutcome('staged', 'final answer').records[1]
  final.payload.choices[0].message.reasoning_content = 'last-thought'
  await f.seed('staged', [...rows, final])
  const reads = [], read = f.db.read
  f.db.read = (work, signal) => read(reader => work({ ...reader, all(sql, args) {
    if (sql.includes('SELECT seq, id, exchange_id, kind, payload_json')) reads.push(args[1])
    return reader.all(sql, args)
  } }), signal)
  try {
    const overview = await f.get('staged', 'activity=1')
    assert.equal(reads.length, 1, 'only the final answer is materialized')
    assert.doesNotMatch(JSON.stringify(overview), /progress-|secret-command|thought/)
    const [whole, answer] = overview.segments
    assert.equal(answer.page.snapshot.exchanges[0].blocks[0].text, 'final answer')
    assert.equal(whole.staged, true)
    assert.equal(whole.calls.length, 1000)
    assert.equal(whole.reasoning, 1001)
    const query = 'activity=1&stages=1'
    const first = await f.get('staged', query)
    assert.equal(first.offset, 0)
    assert.equal(first.total, 399)
    assert.equal(first.segments.length, 24)
    assert.equal(reads.length, 13)
    assert.equal(first.segments[0].reasoning, 6)
    assert.equal(first.segments[0].callStart, 0)
    assert.equal(first.segments[0].callCount, 5)
    assert.equal(first.segments[1].page.snapshot.exchanges[0].blocks[0].text, 'progress-5')
    assert.doesNotMatch(JSON.stringify(first), /progress-65|secret-command|thought|tc-|final answer/)
    const next = await f.get('staged', query + '&offset=24')
    assert.equal(next.offset, 24)
    assert.equal(next.segments[0].callStart, 60)
    assert.deepEqual(await f.get('staged', query + '&before=24'), first)
    reads.length = 0
    const jump = await f.get('staged', query + '&call=998')
    assert.equal(jump.offset, 398)
    assert.equal(jump.segments.length, 1)
    assert.equal(jump.segments[0].callStart, 995)
    assert.equal(jump.segments[0].callCount, 5)
    assert.equal(jump.segments[0].reasoning, 5)
    assert.deepEqual(reads, [], 'a direct jump never has to scan earlier progress bodies')
    for (const suffix of ['&before=0', '&call=-1', '&offset=1.5', '&offset=1&before=2', '&call=1&call=2', '&record=1']) {
      await f.get('staged', query + suffix, 400)
    }
    for (const suffix of ['&offset=399', '&call=1000', '&before=400']) await f.get('staged', query + suffix, 404)
  } finally { f.db.read = read }
})

test('a missing activity entry leaves the full response available through history', async t => {
  const f = await fixture(t)
  const result = completedOutcome('gap', 'final answer').records[1]
  result.payload.choices[0].message.reasoning_content = 'model thought'
  await f.seed('gap', [result])
  const { segments } = await f.get('gap', 'activity=1')
  assert.equal(segments[0].reasoning, 1)
  await f.db.transaction(tx => tx.execute('DELETE FROM harness_run_content_index WHERE record_seq = ?', [segments[0].first.record]))
  await f.get('gap', 'activity=1', 404)
  const page = await f.get('gap', 'history=1')
  assert.deepEqual(page.snapshot.exchanges[0].blocks.map(block => block.text), ['model thought', 'final answer'])
  assert.deepEqual(await f.db.read(reader => reader.all('SELECT * FROM harness_run_content_index')), [])
})

test('the indexed final response keeps the answer and deferred text positions outside the activity', async t => {
  const f = await fixture(t)
  const result = completedOutcome('final', 'a'.repeat(70_000)).records[1]
  result.payload.choices[0].message.reasoning_content = 'hidden thought'
  await f.seed('final', [result])
  const { segments } = await f.get('final', 'activity=1')
  const [process, answer] = segments
  assert.equal(process.reasoning, 1)
  assert.equal(process.last.block, 0)
  assert.deepEqual(answer.page.snapshot.exchanges[0].blocks.map(item => item.type), ['chat.content'])
  assert.deepEqual(answer.page.fields.map(field => [field.block, field.at]), [[1, [0,0,0]]])
  const field = answer.page.fields[0]
  const more = await f.get('final', new URLSearchParams({ record: field.record, block: field.block, part: 0, offset: 65536 }))
  assert.equal(more.text.length, 70000 - 65536)
  assert.doesNotMatch(JSON.stringify(segments), /hidden thought/)
})
