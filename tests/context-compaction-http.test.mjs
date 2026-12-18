import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '../packages/storage-sqlite/dist/sqlite.js'
import { createConnectionsComponent, connectionsServiceKey } from '../packages/app-harness/dist/client/connections.js'
import { allowedProxyPath } from '../packages/app-harness/dist/client/gateway.js'
import { startClientGateway } from './helpers/client-gateway.mjs'
import { jsonResponse, nativeAnswer, nativeHarness } from './helpers/native-harness.mjs'

const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes }); return { promise, resolve } }
const isSummary = body => JSON.stringify(body).includes('You are compacting a conversation')

async function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'anybox-compaction-http-'))
  const state = { requests: [], responses: [], summaries: [] }
  state.route = async body => {
    if (!isSummary(body)) return undefined
    state.summaries.push(body)
    return state.summary ? state.summary(body) : jsonResponse({ error: { message: 'no summary scripted' } }, 500)
  }
  const f = await nativeHarness(directory, state, { http: true, ...options })
  t.after(async () => { try { await f.close() } finally { rmSync(directory, { recursive: true, force: true }) } })
  const session = await f.createSession()
  state.responses.push(nativeAnswer('chat-completions', 'first answer'), nativeAnswer('chat-completions', 'second answer'))
  const first = await f.run(session.id, null, 'first question')
  const second = await f.run(session.id, first.resultNodeId, 'second question')
  f.session = session; f.first = first.resultNodeId; f.node = second.resultNodeId
  f.base = `${f.web.url}/api/v1`
  f.compactionPath = (node = f.node, sessionId = session.id) => `/sessions/${sessionId}/nodes/${node}/compaction`
  return f
}
async function call(url, body, headers = {}) {
  const response = await fetch(url, { method: body === undefined ? 'GET' : 'POST',
    headers: { ...(body === undefined ? {} : { Origin: new URL(url).origin, 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: response.status, data: await response.json() }
}
/** One SSE subscriber that collects named events until closed. */
async function subscribe(url) {
  const response = await fetch(url)
  assert.equal(response.status, 200)
  const reader = response.body.getReader(), decoder = new TextDecoder(), events = []
  let buffer = ''
  const pump = (async () => {
    for (;;) {
      const part = await reader.read().catch(() => ({ done: true }))
      if (part.done) return
      buffer += decoder.decode(part.value, { stream: true })
      for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
        const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2)
        const name = /^event: (.+)$/m.exec(frame)?.[1], data = /^data: (.+)$/m.exec(frame)?.[1]
        if (name) events.push({ name, data: data ? JSON.parse(data) : undefined })
      }
    }
  })()
  const until = async predicate => {
    for (let attempt = 0; attempt < 300; attempt++) { if (predicate(events)) return events; await new Promise(resolve => setTimeout(resolve, 10)) }
    assert.fail(`event did not arrive: ${JSON.stringify(events)}`)
  }
  await until(list => list.some(event => event.name === 'ready'))
  return { events, until, async close() { await reader.cancel().catch(() => {}); await pump } }
}

test('the client gateway forwards only the four compaction routes', () => {
  for (const [method, path, allowed] of [
    ['GET', '/sessions/s/nodes/n/compaction', true], ['POST', '/sessions/s/nodes/n/compaction', true],
    ['POST', '/sessions/s/nodes/n/compaction/cancel', true], ['GET', '/sessions/s/compactions/c', true],
    ['GET', '/sessions/s/nodes/n/compaction/cancel', false], ['POST', '/sessions/s/compactions/c', false],
    ['GET', '/sessions/s/compactions', false], ['POST', '/sessions/s/nodes/n/compaction/delete', false],
    ['DELETE', '/sessions/s/compactions/c', false], ['POST', '/sessions/s/nodes/../compaction', false],
    ['GET', '/sessions/s/nodes/n/path', true], ['GET', '/sessions/s/nodes/n', true],
  ]) assert.equal(allowedProxyPath(method, path), allowed, `${method} ${path}`)
})

test('start, status, cancel and read report one node, and every subscribed client sees each change', async t => {
  const f = await fixture(t)
  const path = f.base + f.compactionPath()
  assert.deepEqual(await call(path), { status: 200, data: { state: 'none' } })
  const changes = `${f.base}/changes?sessionId=${f.session.id}`
  const clients = [await subscribe(changes), await subscribe(changes)]
  t.after(() => Promise.all(clients.map(client => client.close())))

  // Cancel an in-flight generation: the response arrives after the model call has exited and nothing is stored.
  let cancelled = false
  f.state.summary = () => new Response(new ReadableStream({ cancel() { cancelled = true } }))
  const started = await call(path, {})
  assert.equal(started.status, 200)
  assert.equal(started.data.state, 'running')
  assert.equal(typeof started.data.startedAt, 'string')
  assert.deepEqual((await call(path)).data, started.data)
  assert.deepEqual((await call(path, {})).data, started.data, 'starting again joins the generation')
  assert.deepEqual(await call(path + '/cancel', {}), { status: 200, data: { state: 'none' } })
  assert.equal(cancelled, true)
  assert.equal(f.state.summaries.length, 1)

  // A failed generation is reported with the fixed code and the model-side category.
  f.state.summary = () => jsonResponse({ error: { code: 'context_length_exceeded', message: 'private provider detail' } }, 400)
  assert.equal((await call(path, {})).data.state, 'running')
  for (const client of clients) await client.until(events => events.filter(event => event.name === 'compaction-changed').at(-1)?.data.state === 'failed')
  const failed = (await call(path)).data
  assert.deepEqual({ ...failed, failedAt: 'at' }, { state: 'failed', code: 'context-compaction-failed', category: 'context-window-exceeded', failedAt: 'at' })
  assert.equal(JSON.stringify(failed).includes('private'), false)

  // A successful generation: status carries metadata only, the summary is read through its own route.
  f.state.summary = () => nativeAnswer('chat-completions', 'The stored summary.')
  assert.equal((await call(path, {})).data.state, 'running')
  for (const client of clients) await client.until(events => events.filter(event => event.name === 'compaction-changed').at(-1)?.data.state === 'completed')
  const completed = (await call(path)).data
  assert.equal(completed.state, 'completed')
  assert.deepEqual(Object.keys(completed.compaction).sort(),
    ['coveredNodeId', 'createdAt', 'id', 'instructionVersion', 'modelId', 'modelRevision', 'protocolId', 'sessionId', 'tokensAfter', 'tokensBefore'])
  assert.equal(completed.compaction.coveredNodeId, f.node)
  const read = await call(`${f.base}/sessions/${f.session.id}/compactions/${completed.compaction.id}`)
  assert.deepEqual(read, { status: 200, data: { ...completed.compaction, summary: 'The stored summary.' } })
  // A completed summary is neither regenerated nor removed.
  assert.deepEqual((await call(path, {})).data, completed)
  assert.deepEqual((await call(path + '/cancel', {})).data, completed)
  assert.equal(f.state.summaries.length, 3)

  // Hints are coalesced per node: a client may miss an intermediate state, never the order or the last one.
  const transitions = ['running', 'none', 'running', 'failed', 'running', 'completed']
  for (const client of clients) {
    const hints = client.events.filter(event => event.name === 'compaction-changed').map(event => event.data)
    assert.ok(hints.every(hint => hint.sessionId === f.session.id && hint.nodeId === f.node && Object.keys(hint).length === 3))
    let at = 0
    for (const hint of hints) { at = transitions.indexOf(hint.state, at) + 1; assert.ok(at > 0, `unexpected order: ${JSON.stringify(hints)}`) }
    assert.equal(hints.at(-1).state, 'completed')
    for (const state of ['none', 'failed', 'completed']) assert.ok(hints.some(hint => hint.state === state), state)
  }
  // The next Run on the node reports which summary it started from.
  f.state.responses.push(nativeAnswer('chat-completions', 'third answer'))
  const run = await f.run(f.session.id, f.node, 'third question')
  assert.equal((await call(`${f.base}/runs/${run.id}`)).data.compactionId, completed.compaction.id)
  assert.equal(Object.hasOwn((await call(`${f.base}/runs/${run.id}`)).data, 'summary'), false)
})

test('compaction routes validate the session, node, method and body', async t => {
  const f = await fixture(t)
  const other = await f.createSession()
  const error = async (url, body) => { const result = await call(url, body); return [result.status, result.data.error.code] }
  assert.deepEqual(await error(f.base + f.compactionPath('missing-node'), {}), [404, 'node-not-found'])
  assert.deepEqual(await error(f.base + f.compactionPath(f.node, 'missing-session'), {}), [404, 'not-found'])
  assert.deepEqual(await error(f.base + f.compactionPath(f.node, 'missing-session')), [404, 'not-found'])
  assert.deepEqual(await error(f.base + f.compactionPath(f.node, other.id), {}), [404, 'node-not-found'], 'a node of another session')
  assert.deepEqual(await error(f.base + f.compactionPath(), { modelId: 'default' }), [400, 'invalid-input'])
  assert.deepEqual(await error(`${f.base}/sessions/${f.session.id}/compactions/missing`), [404, 'not-found'])
  assert.deepEqual(await error(f.base + f.compactionPath() + '/cancel'), [404, 'not-found'], 'cancel is a write')
  assert.deepEqual((await call(f.base + f.compactionPath('missing-node'))).data, { state: 'none' })

  f.state.summary = () => nativeAnswer('chat-completions', 'Summary.')
  await f.compaction.compact(f.session.id, f.node)
  const { id } = (await call(f.base + f.compactionPath())).data.compaction
  assert.deepEqual(await error(`${f.base}/sessions/${other.id}/compactions/${id}`), [404, 'not-found'], 'a summary of another session')

  await f.harness.archiveSession(f.session.id)
  assert.deepEqual(await error(f.base + f.compactionPath(f.first), {}), [409, 'session-archived'])
  // Archived history stays readable, including its summaries.
  assert.equal((await call(f.base + f.compactionPath())).data.state, 'completed')
  assert.equal((await call(`${f.base}/sessions/${f.session.id}/compactions/${id}`)).data.summary, 'Summary.')
  assert.equal(f.state.summaries.length, 1)
})

test('unauthenticated requests are refused and the gateway pins each call to its connection revision and instance', async t => {
  const f = await fixture(t, { authenticated: true })
  const clientDirectory = mkdtempSync(join(tmpdir(), 'anybox-compaction-client-'))
  const client = new Context(), keys = new Map()
  await client.installComponent(createLocalSqliteComponent(join(clientDirectory, 'client.sqlite')))
  await client.installComponent(createConnectionsComponent({ openEntry: (_namespace, id) => ({
    async getPassword() { return keys.get(id) }, async setPassword(value) { keys.set(id, value) }, async deleteCredential() { return keys.delete(id) } }) }))
  const connections = client.get(connectionsServiceKey)
  const connection = await connections.save({ name: 'host', endpoint: f.web.url, token: f.token.token })
  const gateway = await startClientGateway(connections)
  t.after(async () => { await gateway.close(); await client.fiber.dispose(); rmSync(clientDirectory, { recursive: true, force: true }) })

  const direct = f.base + f.compactionPath()
  for (const [url, body] of [[direct], [direct, {}], [direct + '/cancel', {}], [`${f.base}/sessions/${f.session.id}/compactions/any`]]) {
    assert.equal((await call(url, body)).status, 401)
    assert.equal((await call(url, body, { Authorization: 'Bearer invalid' })).status, 401)
  }
  assert.equal(f.state.summaries.length, 0)

  const proxied = `${gateway.url}/api/connections/${connection.id}/v1${f.compactionPath()}`
  const binding = { 'X-Anybox-Expected-Instance-Id': connection.instanceId, 'X-Anybox-Connection-Revision': String(connection.revision) }
  f.state.summary = () => nativeAnswer('chat-completions', 'Summary through the gateway.')
  assert.deepEqual((await call(proxied, undefined, binding)).data, { state: 'none' })
  assert.equal((await call(proxied, {}, binding)).data.state, 'running')
  const { compaction } = await f.compaction.compact(f.session.id, f.node).then(value => ({ compaction: value }))
  assert.equal((await call(proxied, undefined, binding)).data.compaction.id, compaction.id)
  const read = await call(`${gateway.url}/api/connections/${connection.id}/v1/sessions/${f.session.id}/compactions/${compaction.id}`, undefined, binding)
  assert.equal(read.data.summary, 'Summary through the gateway.')
  assert.equal((await call(proxied + '/cancel', {}, binding)).data.state, 'completed')

  // A stale revision or another instance never reaches the execution host.
  const stale = await call(proxied, {}, { ...binding, 'X-Anybox-Connection-Revision': String(connection.revision + 1) })
  assert.deepEqual([stale.status, stale.data.error.code], [409, 'connection-changed'])
  const foreign = await call(proxied, {}, { ...binding, 'X-Anybox-Expected-Instance-Id': '00000000-0000-4000-8000-000000000000' })
  assert.deepEqual([foreign.status, foreign.data.error.code], [409, 'instance-mismatch'])
  assert.equal((await call(`${gateway.url}/api/connections/${connection.id}/v1/sessions/${f.session.id}/compactions`, undefined, binding)).status, 404)
  assert.equal(f.state.summaries.length, 1)
})
