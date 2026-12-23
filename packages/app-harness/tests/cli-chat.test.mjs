import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { readFile, readdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { runApplicationCli } from '@anybox/application-api/cli'
import { harnessCliRegistration } from '../dist/cli/registration.js'
import { conversationClient, positions } from '../dist/cli/conversations.js'
import { responseText, toolSummary } from '../dist/tui/run.js'
import { fixture, successfulModel } from './cli-fixture.mjs'
import { manageLocalServer } from '../dist/cli/managed.js'

const posix = { skip: process.platform === 'win32' }
async function standalone(directory, args, input = '') {
  let stdout = '', stderr = ''
  const code = await runApplicationCli(args, [harnessCliRegistration], {
    interactive: false, env: { ANYBOX_HARNESS_CLI_CONFIG: join(directory, 'cli', 'targets.json') }, cwd: directory,
    signal: new AbortController().signal, stdin: (async function* () { yield input })(),
    stdout: async line => { stdout += line }, stderr: async line => { stderr += line },
  }, { version: 'test', application: 'harness' })
  return { stdout, stderr, code }
}

test('both entry points support print, piped input, project-scoped continuation and explicit branches', posix, async t => {
  let calls = 0
  const f = await fixture(t, () => { calls++; return successfulModel() })
  const args = ['--target', 'test', '--project', f.project.id]
  const first = await f.call([...args, '-p', 'Summarize', '--stdin', '--request-id', 'stable-id'], '你好\n')
  assert.equal(first.code, 0, first.stderr)
  const run = first.rows.at(-1).data
  assert.equal(run.input, 'Summarize\n你好')
  assert.equal(run.output, 'CLI answer')
  assert.deepEqual(first.rows[0].data, { sessionId: run.sessionId, requestId: 'stable-id' })
  assert.equal(first.rows[0].type, 'request')
  assert.equal(first.rows.at(-1).type, 'snapshot')
  const second = await standalone(f.directory, [...args, '--continue', '--print', 'Next'])
  assert.equal(second.code, 0, second.stderr)
  assert.equal(second.stdout, 'CLI answer\n')
  assert.ok(!second.stderr.includes(f.issued.token))
  const turns = await f.request('/sessions/' + run.sessionId + '/runs')
  assert.equal(turns.length, 2)
  assert.equal(turns[1].history.parentNodeId, run.resultNodeId)
  const branch = await f.call(['chat', '--resume', run.sessionId, '--parent', 'root', '-p', 'Sibling'])
  assert.equal(branch.code, 0, branch.stderr)
  const ambiguous = await f.call(['--resume', run.sessionId, '-p', 'Ambiguous'])
  assert.equal(ambiguous.code, 2)
  assert.match(ambiguous.stderr, /--parent/)
  assert.equal(calls, 3)
  const detached = await f.call([...args, '--continue', '--stdin', '--detach'], '继续')
  assert.equal(detached.code, 0, detached.stderr)
  assert.equal(detached.rows.at(-1).type, 'accepted')
  assert.equal(detached.rows.at(-1).data.history.parentNodeId, branch.rows.at(-1).data.resultNodeId)
  assert.equal((await f.call(['run', 'watch', detached.rows.at(-1).data.id])).code, 0)
  const dir = join(f.directory, 'cli')
  const bookmark = (await readdir(dir)).find(name => name.startsWith('recent-'))
  assert.match(await readFile(join(dir, bookmark), 'utf8'), /^[a-f0-9]{64} [a-f0-9]{64}$/)
})

test('continue finds a bookmarked branch beyond the first summary page when full Runs exceed the CLI limit', posix, async t => {
  let wide = true, calls = 0
  const output = 'x'.repeat(60_000), input = 'y'.repeat(25_000)
  const f = await fixture(t, async () => {
    calls++
    const response = await successfulModel()
    return wide ? new Response((await response.text()).replace('CLI answer', output), { headers: response.headers }) : response
  })
  const session = await f.server.api.createSession(f.project.id, 'assistant')
  for (let i = 0; i < 101; i++) {
    const run = await f.server.api.startRun({ sessionId: session.id, parentNodeId: null, input: input + i, idempotencyKey: 'sibling-' + i })
    const saved = await f.server.api.waitRun(run.id)
    assert.equal(saved.output?.length, output.length, saved.error)
  }
  assert.ok((output.length + input.length) * 101 > 8 * 1024 * 1024)
  const base = '/sessions/' + session.id + '/runs?summary=1'
  const first = await f.request(base), last = await f.request(base + '&cursor=' + encodeURIComponent(first.nextCursor))
  const size = Buffer.byteLength(JSON.stringify(first)) + Buffer.byteLength(JSON.stringify(last))
  assert.equal(first.runs.length, 100)
  assert.equal(last.runs.length, 1)
  assert.ok(size < 128 * 1024)
  t.diagnostic(`101 sibling inputs and outputs occupy at least ${101 * (output.length + input.length)} bytes, two JSON summary pages occupy ${size} bytes`)
  wide = false
  const bookmark = await f.call(['--resume', session.id, '--parent', 'root', '-p', 'selected'])
  assert.equal(bookmark.code, 0, bookmark.stderr)
  const next = await f.call(['--project', f.project.id, '--continue', '-p', 'continue here'])
  assert.equal(next.code, 0, next.stderr)
  assert.equal(next.rows.at(-1).data.history.parentNodeId, bookmark.rows.at(-1).data.resultNodeId)
  const ambiguous = await f.call(['--resume', session.id, '-p', 'do not guess'])
  assert.equal(ambiguous.code, 2)
  assert.match(ambiguous.stderr, /--parent/)
  assert.equal(calls, 103)
})

test('conversation reads page backwards, validate identities and accept the former full responses', async () => {
  const run = { id: 'r', sessionId: 's', revision: 1, status: 'completed', resultNodeId: 'child', history: { kind: 'tree', parentNodeId: null } }
  const root = { id: 'first', input: '1', output: 'a', parentId: null, sessionId: 's' }
  const child = { id: 'child', input: '2', output: 'b', parentId: 'first', sessionId: 's' }
  const client = request => conversationClient({ request })
  for (const legacy of [false, true]) {
    const api = client(async path => path.includes('/runs') ? legacy ? [{ ...run, input: 'original' }] : { runs: [{ ...run, inputPreview: 'original' }] }
      : legacy ? [root, child] : path.includes('/first/') ? [root] : [child])
    assert.deepEqual(await api.positions('s'), [{ parent: 'child', label: 'original', source: 'r' }])
    assert.deepEqual(await api.history('s', 'child'), [{ input: '1', output: 'a' }, { input: '2', output: 'b' }])
  }
  for (const wrong of [[], [root], [{ ...child, sessionId: 'other' }], [{ ...child, parentId: 'child' }]]) {
    await assert.rejects(client(async () => wrong).history('s', 'child'), { code: 'invalid-response' })
  }
  await assert.rejects(client(async () => ({ runs: [run], nextCursor: 'r' })).positions('s'), { code: 'invalid-response' })
})

test('saved targets never use cwd, and bad combinations cannot create sessions', posix, async t => {
  const f = await fixture(t, successfulModel)
  for (const args of [['-p', 'hi'], ['--cwd', '.', '-p', 'hi'], ['--target', 'test', '--local', '-p', 'hi'],
    ['--target', 'test', 'server', 'start'], ['--stdin'], ['--resume', '--continue'], ['--detach'], ['--parent', 'root', '-p', 'hi'],
    ['--project', f.project.id, '-p', 'hi', '--print', 'second'], ['--resume', '-p', 'hi'], ['--project', f.project.id, '--stdin', '-p', 'x'.repeat(65536)]]) {
    assert.equal((await f.call(args)).code, 2)
  }
  assert.equal((await standalone(f.directory, [])).code, 2)
  assert.equal((await f.call(['--project', f.project.id, '-p', 'hi', '--continue'])).code, 4)
  assert.deepEqual(await f.request('/projects/' + f.project.id + '/sessions'), [])
})

test('lost POST response leaves the original request ID available without replay', posix, async t => {
  let calls = 0
  const f = await fixture(t, () => { calls++; return successfulModel() })
  const original = globalThis.fetch
  let posts = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const response = await original(url, init)
    if (init.method === 'POST' && url.endsWith('/runs')) {
      posts++
      await response.body.cancel()
      throw new Error('lost')
    }
    return response
  })
  const submitted = await f.call(['-p', 'only once', '--project', f.project.id])
  assert.equal(submitted.code, 7)
  const { sessionId, requestId } = submitted.rows[0].data
  const found = await f.call(['run', 'find', sessionId, '--request-id', requestId])
  assert.equal(found.code, 0)
  assert.equal((await f.call(['run', 'watch', found.rows[0].data.id])).code, 0)
  assert.equal(posts, 1)
  assert.equal(calls, 1)
})

test('unconfigured local chat boots once, registers real cwd and reports missing model without sending an input', posix, async t => {
  const directory = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'cli-chat-'))
  const context = { env: { ANYBOX_HARNESS_CLI_HOME: directory, ANYBOX_HARNESS_CLI_CONFIG: join(directory, 'targets.json') },
    cwd: directory, signal: AbortSignal.timeout(30000), emit: async () => {} }
  t.after(async () => { await manageLocalServer('stop', context); await rm(directory, { recursive: true, force: true }) })
  const call = async args => {
    let stdout = '', stderr = ''
    const code = await runApplicationCli(['harness', ...args, '--json'], [harnessCliRegistration], { ...context,
      stdin: (async function* () {})(), stdout: async s => { stdout += s }, stderr: async s => { stderr += s },
    }, { version: 'test' })
    return { stdout, stderr, code }
  }
  const help = await call(['chat', '--help'])
  assert.equal(help.code, 0)
  assert.deepEqual(await readdir(directory), [])
  const result = await call(['-p', 'test'])
  assert.equal(result.code, 4, result.stderr)
  assert.match(result.stderr, /model/i)
  const projects = await call(['--local', 'projects', 'list'])
  assert.equal(JSON.parse(projects.stdout).data.length, 1)
  assert.equal((await call(['--local', '-p', 'test'])).code, 4)
  assert.equal(JSON.parse((await call(['--local', 'projects', 'list'])).stdout).data.length, 1)
})

test('projection uses only visible current response blocks and bounded tool summaries', () => {
  const run = { sessionId: 's', id: 'r' }
  const view = { envelopeVersion: 1, viewSchemaVersion: 2, protocolId: 'chat-completions', sessionId: 's', runId: 'r',
    viewRevision: 1, status: 'provisional', exchanges: [{ id: 'e', blocks: [
      { id: 'b', type: 'chat.content', text: 'visible' }, { id: 'c', type: 'chat.reasoning_content', text: 'private' },
    ] }] }
  assert.equal(responseText(view, run), 'visible')
  assert.equal(responseText({ ...view, runId: 'other' }, run), '')
  assert.equal(toolSummary({ kind: 'tool-started', name: 'read', arguments: { path: 'a.ts', secret: 'DONT_PRINT' } }), '◐ read  a.ts')
  assert.match(toolSummary({ kind: 'tool-observed', name: 'apply_patch', result: { changes: [{ kind: 'updated', path: 'test.js' }] } }), /updated test.js/)
  assert.match(toolSummary({ kind: 'tool-observed', name: 'bash', exitCode: 1, stdout: 'x'.repeat(900) }), /^✗ bash · exit 1\n  x{300} …$/)
  assert.throws(() => positions('other', [{ sessionId: 's', history: { kind: 'tree', parentNodeId: null }, id: 'r', revision: 1, status: 'running' }]), { code: 'invalid-response' })
  const [choice] = positions('s', [{ sessionId: 's', history: { kind: 'tree', parentNodeId: null }, id: 'r',
    revision: 1, status: 'running', input: 'a'.repeat(68) + 'secret-crosses-label-boundary' }],
    text => text.replaceAll('secret-crosses-label-boundary', '[REDACTED]'))
  assert.equal(choice.label, '◐ ' + 'a'.repeat(68) + '[REDACTED]')
})
