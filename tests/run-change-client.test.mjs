import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'
import { createRunChangeClient } from '../packages/app-harness/dist/web/run-change-client.js'

test('the emitted SSE client neither loads the render registry nor imports itself transitively', async () => {
  const entry = new URL('../packages/app-harness/dist/web/run-change-client.js', import.meta.url).href
  const reachable = new Set([entry])
  for (const file of reachable) {
    const source = await readFile(new URL(file), 'utf8')
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
    for (const node of ast.statements) {
      if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue
      const specifier = node.moduleSpecifier?.text
      if (!specifier?.startsWith('.')) continue
      const target = new URL(specifier, file).href
      assert.notEqual(target, entry, `SSE import cycle via ${file}`)
      reachable.add(target)
    }
  }
  assert.ok(!reachable.has(new URL('./protocols/modules.js', entry).href))
})

test('one workspace connection serves four sessions and reconciles every reconnect', () => {
  const connections = [], refreshed = [], states = []
  const client = createRunChangeClient({
    open(url, handlers) { const entry = { url, handlers, closed: false, close() { this.closed = true } }; connections.push(entry); return entry },
    refresh: id => refreshed.push(id), connected: value => states.push(value),
  })
  client.update(['d', 'a', 'c', 'b'])
  client.update(['a', 'b', 'c', 'd'])
  assert.equal(connections.length, 1)
  assert.deepEqual(new URL(connections[0].url, 'http://local').searchParams.getAll('sessionId'), ['a', 'b', 'c', 'd'])
  const first = connections[0]
  first.handlers.ready()
  assert.deepEqual(refreshed, ['a', 'b', 'c', 'd'])
  first.handlers.change(JSON.stringify({ sessionId: 'b', runId: 'r', revision: 3 }))
  first.handlers.change(JSON.stringify({ sessionId: 'outside', runId: 'r', revision: 3 }))
  first.handlers.change('{broken')
  assert.deepEqual(refreshed, ['a', 'b', 'c', 'd', 'b'])
  first.handlers.inbox('{broken')
  first.handlers.inbox(JSON.stringify({ sessionId: 'other' }))
  first.handlers.inbox(JSON.stringify({ sessionId: 'c' }))
  assert.deepEqual(refreshed, ['a', 'b', 'c', 'd', 'b', 'c'])
  first.handlers.error(); first.handlers.ready()
  assert.deepEqual(states, [true, false, true])
  assert.deepEqual(refreshed.slice(-4), ['a', 'b', 'c', 'd'])
  client.update(['a', 'c'])
  assert.equal(first.closed, true)
  const count = refreshed.length
  first.handlers.inbox(JSON.stringify({ sessionId: 'a' }))
  first.handlers.ready(); first.handlers.change(JSON.stringify({ sessionId: 'a', runId: 'old', revision: 5 }))
  assert.equal(refreshed.length, count)
  connections[1].handlers.ready()
  assert.deepEqual(refreshed.slice(-2), ['a', 'c'])
  client.dispose()
  assert.equal(connections[1].closed, true)
  connections[1].handlers.ready(); client.update(['x'])
  assert.equal(connections.length, 2)
})

test('closing every pane closes the stream; opening a pane creates a fresh subscription', () => {
  let opened = 0, closed = 0
  const client = createRunChangeClient({ open() { opened++; return { close() { closed++ } } }, refresh() {}, connected() {} })
  client.update([]); assert.equal(opened, 0)
  client.update(['a']); client.update([])
  assert.equal(closed, 1)
  client.update(['a']); assert.equal(opened, 2)
  assert.throws(() => client.update(['a', 'b', 'c', 'd', 'e']), /four/)
  client.dispose(); assert.equal(closed, 2)
})

const snapshot = { envelopeVersion: 1, viewSchemaVersion: 2, protocolId: 'responses', sessionId: 'a', runId: 'run',
  viewRevision: 1, status: 'provisional', exchanges: [] }

test('SSE accepts only the four known protocols and their own well-formed public blocks', () => {
  let stream
  const views = [], incompatible = []
  const client = createRunChangeClient({
    open(_url, handlers) { stream = handlers; return { close() {} } }, refresh() {}, connected() {},
    view: value => views.push(value), incompatibleView: (...ids) => incompatible.push(ids),
  })
  client.update(['a'])
  const send = value => stream.view(JSON.stringify({ sessionId: 'a', runId: 'run', snapshot: value }))
  stream.view('{broken')
  send(null)
  for (const protocolId of ['unknown', '__proto__', 'constructor', '', null, undefined]) send({ ...snapshot, protocolId })
  const message = text => ({ id: 'item', type: 'responses.message', content: [{ id: 'part', type: 'output_text', text }] })
  for (const text of [null, 42, 'x'.repeat(70_000)]) send({ ...snapshot, exchanges: [{ id: 'e', blocks: [message(text)] }] })
  const blocks = {
    responses: message('hello'),
    'chat-completions': { id: 'item', type: 'chat.content', text: 'hello' },
    'anthropic-messages': { id: 'item', type: 'anthropic.text', text: 'hello' },
    'gemini-interactions': { id: 'item', type: 'gemini.model_output', content: [{ id: 'part', type: 'text', text: 'hello' }] },
  }
  const expected = []
  for (const [protocolId, block] of Object.entries(blocks)) {
    const frame = item => ({ ...snapshot, protocolId, exchanges: [{ id: 'e', blocks: [item] }] })
    send(frame(protocolId === 'responses' ? blocks['chat-completions'] : blocks.responses))
    send(frame({ ...block, signature: 'private' }))
    expected.push(frame(block))
  }
  assert.deepEqual(views, expected)
  assert.deepEqual(incompatible, [])
  client.dispose()
})

test('protocol snapshots require matching subscribed session and Run identities on the current stream', () => {
  const streams = [], events = []
  const client = createRunChangeClient({
    open(_url, handlers) { streams.push(handlers); return { close() {} } }, refresh() {}, connected() {},
    view: snapshot => events.push(snapshot),
  })
  client.update(['a', 'b'])
  const message = { sessionId: 'a', runId: 'run', snapshot }
  const send = value => streams[0].view(JSON.stringify(value))
  send(message)
  send({ ...message, sessionId: 'outside', snapshot: { ...snapshot, sessionId: 'outside' } })
  send({ ...message, sessionId: 'b' })
  send({ ...message, runId: 'other' })
  for (const viewSchemaVersion of [1, 3, 42]) send({ ...message, snapshot: { ...snapshot, viewSchemaVersion } })
  client.update(['a'])
  send(message)
  assert.deepEqual(events, [snapshot])
  streams[1].view(JSON.stringify(message))
  client.dispose()
  streams[1].view(JSON.stringify(message))
  assert.deepEqual(events, [snapshot, snapshot])
})

test('incompatible protocol views notify subscribed matching identities once without forwarding or refreshing', () => {
  const streams = [], incompatible = [], views = [], refreshed = []
  const client = createRunChangeClient({
    open(_url, handlers) { streams.push(handlers); return { close() {} } }, connected() {},
    refresh: id => refreshed.push(id), view: snapshot => views.push(snapshot),
    incompatibleView: (...ids) => incompatible.push(ids),
  })
  client.update(['a'])
  const message = (version, runId = 'run') => ({ sessionId: 'a', runId,
    snapshot: { envelopeVersion: 1, viewSchemaVersion: version, sessionId: 'a', runId, exchanges: [{ private: 'must never reach consumers' }] } })
  const send = value => streams[0].view(JSON.stringify(value))
  send({ ...message(1), sessionId: 'outside' })
  send({ ...message(1), runId: 'wrong-run' })
  send({ ...message(1), snapshot: { ...message(1).snapshot, sessionId: 'outside' } })
  send({ ...message(1), snapshot: { ...message(1).snapshot, runId: 'wrong-run' } })
  send({ ...message(1), snapshot: { ...message(1).snapshot, envelopeVersion: 42 } })
  send(message(-1)); send(message('1')); send(message(null))
  assert.deepEqual(incompatible, [])
  send(message(1)); send(message(42)); send(message(1)); send(message(0, 'old-zero'))
  assert.deepEqual(incompatible, [['a', 'run'], ['a', 'old-zero']])
  assert.deepEqual(views, []); assert.deepEqual(refreshed, [])
  client.update(['a', 'b']); send(message(9, 'stale'))
  assert.equal(incompatible.length, 2)
  client.update(['a']); streams[2].view(JSON.stringify(message(3)))
  assert.deepEqual(incompatible.at(-1), ['a', 'run'])
  client.dispose(); streams[2].view(JSON.stringify(message(4, 'disposed')))
  assert.equal(incompatible.length, 3)
})

test('incompatibility notifications do not require a snapshot consumer', () => {
  let stream; const incompatible = []
  const client = createRunChangeClient({ open(_url, handlers) { stream = handlers; return { close() {} } }, refresh() {}, connected() {},
    incompatibleView: (...ids) => incompatible.push(ids) })
  client.update(['a']); stream.view(JSON.stringify({ sessionId: 'a', runId: 'r', snapshot: { envelopeVersion: 1, viewSchemaVersion: 1, sessionId: 'a', runId: 'r' } }))
  assert.deepEqual(incompatible, [['a', 'r']]); client.dispose()
})
