import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture, successfulModel } from './cli-fixture.mjs'

test('Harness CLI integrates target, read commands, sessions, idempotent runs and observation over temporary HTTP/SSE', { skip: process.platform === 'win32' }, async t => {
  let modelCalls = 0
  const f = await fixture(t, async (...args) => { modelCalls++; return successfulModel(...args) })
  for (const args of [['target', 'check'], ['agents', 'list'], ['models', 'list'], ['projects', 'list']]) assert.equal((await f.call(args)).code, 0)
  const created = await f.call(['session', 'create', '--project', f.project.id, '--agent', 'assistant'])
  assert.equal(created.code, 0); const sessionId = created.rows[0].data.id
  assert.equal((await f.call(['session', 'list', '--project', f.project.id])).rows[0].data[0].id, sessionId)
  assert.equal((await f.call(['session', 'show', sessionId])).code, 0)
  const args = ['run', 'start', sessionId, '--parent', 'root', '--request-id', 'cli-first', '--stdin']
  const first = await f.call(args, 'Hello'), repeated = await f.call(args, 'Hello')
  assert.equal(first.code, 0); assert.equal(repeated.code, 0); assert.equal(modelCalls, 1)
  const run = first.rows.at(-1).data
  assert.equal(run.status, 'completed'); assert.equal(run.output, 'CLI answer'); assert.ok(run.resultNodeId)
  assert.equal((await f.call(['run', 'find', sessionId, '--request-id', 'cli-first'])).rows[0].data.id, run.id)
  assert.equal((await f.call(['run', 'show', run.id])).code, 0)
  assert.equal((await f.call(['run', 'watch', run.id])).code, 0)
  const branch = await f.call(['run', 'start', sessionId, '--parent', run.resultNodeId, '--request-id', 'cli-child', '--input', 'Again', '--detach'])
  assert.equal(branch.code, 0); const child = branch.rows.at(-1).data
  assert.equal(child.history.parentNodeId, run.resultNodeId)
  assert.equal((await f.call(['run', 'watch', child.id])).code, 0)
  await f.server.access.revoke(f.issued.record.id)
  assert.equal((await f.call(['agents', 'list'])).code, 3)
})

test('Harness CLI explicit cancellation observes actual model exit without cancel-on-disconnect', { skip: process.platform === 'win32' }, async t => {
  let entered, release
  const modelEntered = new Promise(resolve => { entered = resolve })
  const modelRelease = new Promise(resolve => { release = resolve })
  const f = await fixture(t, async (_url, init) => {
    entered()
    if (!init.signal.aborted) await new Promise(resolve => init.signal.addEventListener('abort', resolve, { once: true }))
    await modelRelease; throw new DOMException('Cancelled', 'AbortError')
  }, () => release())
  const session = (await f.call(['session', 'create', '--project', f.project.id, '--agent', 'assistant'])).rows[0].data
  const started = await f.call(['run', 'start', session.id, '--parent', 'root', '--request-id', 'cli-cancel', '--input', 'Wait', '--detach'])
  assert.equal(started.code, 0); const runId = started.rows.at(-1).data.id
  await modelEntered
  assert.equal((await f.call(['run', 'show', runId])).rows[0].data.status, 'running')
  assert.equal((await f.call(['run', 'cancel', runId])).code, 0)
  release()
  const ended = await f.call(['run', 'watch', runId])
  assert.equal(ended.code, 8); assert.equal(ended.rows.at(-1).data.status, 'cancelled')
})

test('Harness CLI consumes live SSE and disconnects observation without cancelling the accepted run', { skip: process.platform === 'win32' }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const f = await fixture(t, async () => { entered.resolve(); await release.promise; return successfulModel() }, () => release.resolve())
  const session = (await f.call(['session', 'create', '--project', f.project.id, '--agent', 'assistant'])).rows[0].data
  const started = await f.call(['run', 'start', session.id, '--parent', 'root', '--request-id', 'cli-live-sse', '--input', 'Wait for observation', '--detach'])
  assert.equal(started.code, 0)
  const runId = started.rows.at(-1).data.id
  await entered.promise

  const received = Promise.withResolvers(), closed = Promise.withResolvers()
  const fetchHttp = globalThis.fetch
  let subscriptions = 0
  t.mock.method(globalThis, 'fetch', async (...args) => {
    const response = await fetchHttp(...args)
    if (!String(args[0]).startsWith(f.server.url + '/api/v1/apps/agent/changes?')) return response
    assert.match(response.headers.get('content-type'), /^text\/event-stream/)
    subscriptions++
    const reader = response.body.getReader()
    // Forward bytes from the real socket; reaching this gate proves a live SSE stream was read.
    return new Response(new ReadableStream({
      async pull(controller) {
        try {
          const next = await reader.read()
          if (next.done) { closed.resolve(); controller.close(); return }
          controller.enqueue(next.value)
          received.resolve()
        } catch (error) { closed.resolve(); controller.error(error) }
      },
      async cancel(reason) { try { await reader.cancel(reason) } finally { closed.resolve() } },
    }), { status: response.status, headers: response.headers })
  })
  const observing = new AbortController()
  const watched = f.call(['run', 'watch', runId], '', observing.signal)
  await Promise.race([received.promise, watched.then(() => { throw new Error('Observation ended before receiving live SSE') })])
  observing.abort()
  assert.equal((await watched).code, 130)
  await closed.promise
  assert.equal(subscriptions, 1)
  assert.equal((await f.call(['run', 'show', runId])).rows[0].data.status, 'running')

  release.resolve()
  const completed = await f.call(['run', 'watch', runId])
  assert.equal(completed.code, 0)
  assert.equal(completed.rows.at(-1).data.status, 'completed')
  assert.equal(completed.rows.at(-1).data.output, 'CLI answer')
})
