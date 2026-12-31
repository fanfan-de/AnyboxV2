import assert from 'node:assert/strict'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { runApplicationCli } from '@anybox/application-api/cli'
import { seedHarnessModel } from '../../../tests/helpers/configured-models.mjs'
import { harnessCliRegistration } from '../dist/cli/registration.js'
import { responseText } from '../dist/tui/run.js'
import { fixture, successfulModel } from './cli-fixture.mjs'

const interactive = (name, run) => test(name, { skip: process.platform === 'win32' }, run)
const idle = '❯ ', active = '› '

// Drive real command prompts instead of sleeping or pre-filling input while a Run is still active.
async function dialog(f, args, exercise) {
  const stdin = new PassThrough(), stop = new AbortController()
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(15000)])
  const output = []
  let error = '', changed = Promise.withResolvers(), finished = false
  const done = runApplicationCli(['harness', '--target', 'test', '--project', f.project.id, ...args], [harnessCliRegistration], {
    interactive: true, stdin, signal, cwd: f.directory, env: { ANYBOX_HARNESS_CLI_CONFIG: join(f.directory, 'cli', 'targets.json') },
    stdout: async text => {
      assert.ok(!text.includes(f.issued.token))
      output.push(text); changed.resolve(); changed = Promise.withResolvers()
    },
    stderr: async text => { assert.ok(!text.includes(f.issued.token)); error += text },
  }, { version: 'test' }).finally(() => { finished = true; changed.resolve() })
  async function prompt(line, expected = idle) {
    if (line !== undefined) stdin.write(line + '\r')
    while (!output.includes(expected)) {
      if (finished) assert.fail('CLI exited before prompt ' + expected + ': ' + error + output.join(''))
      await changed.promise
    }
    return output.splice(0, output.indexOf(expected) + 1).join('')
  }
  // Wait for asynchronously rendered output without consuming it.
  async function shown(text) {
    while (!output.join('').includes(text)) {
      if (finished) assert.fail('CLI exited before showing ' + text + ': ' + error + output.join(''))
      await changed.promise
    }
  }
  try {
    const reachedExit = await Promise.race([exercise(prompt, shown, stdin).then(() => true), done.then(() => false)])
    assert.ok(reachedExit, 'CLI exited early. ' + error)
    stdin.write('/exit\r')
    assert.equal(await done, 0, error)
    assert.equal(error, '')
    assert.equal(stdin.listenerCount('data'), 0)
  } finally {
    stop.abort()
    await done
    stdin.destroy()
  }
}

const sessions = f => f.request('/projects/' + f.project.id + '/sessions')
const runs = (f, sessionId) => f.request('/sessions/' + sessionId + '/runs')

interactive('terminal chat advances explicit parents, switches model, restores history and starts a fresh session', async t => {
  let calls = 0
  const f = await fixture(t, async () => { calls++; return successfulModel() })
  const alternative = await seedHarnessModel(f.server.root.get('models.settings'), {
    id: 'alternative', name: 'Second model', baseUrl: 'http://127.0.0.1:9', remoteModelId: 'other-model',
  })
  const models = await f.request('/models')
  const choice = models.findIndex(item => item.id === alternative.id) + 1
  assert.ok(choice > 0)
  await dialog(f, [], async prompt => {
    const status = await prompt()
    assert.match(status, /Anybox Harness/)
    assert.ok(status.includes(f.server.url) && status.includes(f.project.path))
    const [session] = await sessions(f)
    assert.ok(status.includes(session.id))
    assert.match(await prompt('/status'), /Parent root/)
    assert.ok((await prompt('/model', '1–2 › ')).includes(alternative.id))
    assert.ok((await prompt(String(choice))).includes(alternative.id))
    assert.equal((await f.request('/sessions/' + session.id)).modelId, alternative.id)
    assert.match(await prompt('第一轮'), /CLI answer/)
    assert.match(await prompt('//literal'), /CLI answer/)
    const turns = await runs(f, session.id)
    assert.equal(turns.length, 2)
    const first = turns.find(run => run.input === '第一轮')
    const second = turns.find(run => run.input === '/literal')
    assert.equal(first.history.parentNodeId, null)
    assert.ok(first.resultNodeId)
    assert.equal(second.history.parentNodeId, first.resultNodeId)
    assert.ok((await prompt('/status')).includes('Parent ' + second.resultNodeId))
    const fresh = await prompt('/new')
    const created = (await sessions(f)).find(item => item.id !== session.id)
    assert.ok(fresh.includes(created.id) && fresh.includes('Parent root'))
    assert.deepEqual(await runs(f, created.id), [])
    const picker = await prompt('/resume', '1–2 › ')
    const row = picker.split('\n').find(line => line.includes(session.id))
    const restored = await prompt(row.trim().split(/\s+/)[0])
    assert.match(restored, /第一轮\nCLI answer[\s\S]*\/literal\nCLI answer/)
    assert.ok(restored.includes('Parent ' + second.resultNodeId))
  })
  assert.equal(calls, 2, 'restoring conversation history must not reissue the prompt')
})

interactive('terminal /cancel waits for actual model exit and does not advance the branch', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const f = await fixture(t, async (_, { signal }) => {
    started.resolve()
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    await release.promise
    throw new DOMException('Cancelled', 'AbortError')
  }, release.resolve)
  await dialog(f, [], async prompt => {
    await prompt()
    const [session] = await sessions(f)
    await prompt('wait for me', active)
    await started.promise
    assert.match(await prompt('/cancel', active), /Cancellation requested/)
    const [pending] = await runs(f, session.id)
    assert.equal(pending.status, 'cancelling')
    release.resolve()
    assert.match(await prompt(), /✗ cancelled/)
    assert.equal((await f.request('/runs/' + pending.id)).status, 'cancelled')
    assert.match(await prompt('/status'), /Parent root/)
  })
})

interactive('terminal /exit leaves the original run live and --resume observes it through its committed result', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let calls = 0
  const f = await fixture(t, async () => {
    calls++
    const model = await successfulModel(), data = await model.text(), split = data.indexOf('\n\n') + 2
    return new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(Buffer.from(data.slice(0, split)))
        entered.resolve()
        await release.promise
        controller.enqueue(Buffer.from(data.slice(split)))
        controller.close()
      },
    }), { headers: model.headers })
  }, release.resolve)
  await dialog(f, [], async prompt => {
    await prompt()
    await prompt('keep running', active)
    await entered.promise
  })
  const [session] = await sessions(f)
  const [initial] = await runs(f, session.id)
  assert.equal(initial.status, 'running')
  const url = f.server.url + '/api/v1/apps/agent/runs/' + initial.id + '/view'
  const fetchHttp = globalThis.fetch
  // Hold back the final model frame until the resumed terminal has read the live view.
  t.mock.method(globalThis, 'fetch', async (...args) => {
    const response = await fetchHttp(...args)
    if (String(args[0]) === url && response.ok) {
      const view = await response.clone().json()
      if (view?.status === 'provisional' && responseText(view, initial) === 'CLI answer') release.resolve()
    }
    return response
  })
  await dialog(f, ['--resume', session.id], async prompt => {
    assert.ok((await prompt(undefined, active)).includes(session.id))
    assert.match(await prompt(), /CLI answer/)
    const final = await f.request('/runs/' + initial.id)
    assert.equal(final.status, 'completed')
    assert.equal((await f.request('/runs/' + initial.id + '/view')).status, 'committed')
    assert.ok((await prompt('/status')).includes('Parent ' + final.resultNodeId))
  })
  assert.equal(calls, 1)
  assert.equal((await runs(f, session.id)).length, 1)
})

const stream = events => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n',
  { headers: { 'Content-Type': 'text/event-stream' } })

interactive('terminal chat answers two ask_user calls with the same model ID by option and by text', async t => {
  const requests = []
  const f = await fixture(t, async (_, init) => {
    const body = JSON.parse(init.body); requests.push(body)
    const answers = body.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content).answer)
    if (answers.length === 2) return stream([{ choices: [{ index: 0, delta: { role: 'assistant', content: 'Using ' + answers.join(' in ') }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }])
    if (!(body.tools ?? []).some(tool => tool.function.name === 'ask_user')) return successfulModel()
    const question = answers.length ? { question: 'Which region?' } : { question: 'Which database?', options: ['SQLite', 'PostgreSQL'] }
    return stream([{ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'ask-1', type: 'function',
      function: { name: 'ask_user', arguments: JSON.stringify(question) } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }])
  })
  // Hold the first receipt until the next question is visible. Both lines were typed at the first prompt.
  const release = Promise.withResolvers(), fetchHttp = globalThis.fetch, posts = []
  t.mock.method(globalThis, 'fetch', async (...args) => {
    const response = await fetchHttp(...args)
    if (String(args[0]).endsWith('/questions/answer')) {
      posts.push(JSON.parse(args[1].body))
      if (posts.length === 1) await release.promise
    }
    return response
  })
  await dialog(f, [], async (prompt, shown) => {
    await prompt()
    await prompt('pick a database with me', active)
    await shown('? Which database?')
    const next = prompt('2\rPostgreSQL', active)
    try { await shown('? Which region?') } finally { release.resolve() }
    const transcript = await next
    assert.match(transcript, /\? Which database\?\n {2}1\. SQLite\n {2}2\. PostgreSQL/)
    assert.equal(posts.length, 1)
    assert.match(await prompt('东京'), /Using PostgreSQL in 东京/)
  })
  assert.deepEqual(posts.map(post => post.answer), ['PostgreSQL', '东京'])
  assert.notEqual(posts[0].operationId, posts[1].operationId)
  assert.ok(requests[0].tools.some(tool => tool.function.name === 'ask_user'))
  assert.deepEqual(JSON.parse(requests[1].messages.find(message => message.role === 'tool').content), { answer: 'PostgreSQL' })
  // A scripted one-shot response cannot answer, so it never offers the tool.
  const scripted = await f.call(['chat', '--target', 'test', '--project', f.project.id, '-p', 'no questions please'])
  assert.equal(scripted.code, 0, scripted.stderr)
  assert.ok(!(requests.at(-1).tools ?? []).some(tool => tool.function.name === 'ask_user'))
})

for (const afterCompletion of [false, true]) {
  interactive('an answer drafted before another client responds cannot ' + (afterCompletion ? 'start a new Run' : 'queue a child'), async t => {
    const release = Promise.withResolvers()
    let calls = 0
    const f = await fixture(t, async () => {
      if (++calls === 1) return stream([
        { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'ask-1', type: 'function',
          function: { name: 'ask_user', arguments: JSON.stringify({ question: 'Which database?' }) } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ])
      await release.promise
      return successfulModel()
    }, release.resolve)
    await dialog(f, [], async (prompt, shown, stdin) => {
      await prompt()
      const [session] = await sessions(f)
      await prompt('pick a database', active)
      await shown('? Which database?')
      stdin.write('unfinished answer')
      const [run] = await runs(f, session.id)
      const base = '/runs/' + run.id
      const events = await f.request(base + '/events?afterSeq=0')
      const { operationId } = events.find(event => event.kind === 'tool-started' && event.name === 'ask_user')
      await f.request(base + '/questions/answer', { operationId, answer: 'SQLite' })
      await shown('✓ ask_user')
      if (afterCompletion) {
        release.resolve()
        await prompt()
      }
      assert.match(await prompt('', afterCompletion ? idle : active), /previous question ended/)
      if (!afterCompletion) {
        release.resolve()
        await prompt()
      }
      assert.match(await prompt('/status'), /Parent /)
      assert.equal((await runs(f, session.id)).length, 1)
    })
    assert.equal(calls, 2)
  })
}

interactive('terminal Enter queues a child and /steer changes the active Run before following the queued receipt', async t => {
  const release = Promise.withResolvers(), requests = []
  const f = await fixture(t, async (_, init) => {
    requests.push(JSON.parse(init.body))
    if (requests.length === 1) await release.promise
    return successfulModel()
  }, release.resolve)
  await dialog(f, [], async prompt => {
    await prompt()
    const [session] = await sessions(f)
    await prompt('start', active)
    assert.match(await prompt('next task', active), /Queued/)
    assert.match(await prompt('/steer preserve compatibility', active), /Guidance accepted/)
    assert.equal((await runs(f, session.id)).length, 1)
    release.resolve()
    assert.match(await prompt(), /CLI answer/)
    const turns = await runs(f, session.id)
    assert.equal(turns.length, 2)
    const first = turns.find(run => run.input === 'start'), child = turns.find(run => run.input === 'next task')
    assert.equal(child.history.parentNodeId, first.resultNodeId)
    assert.equal(child.status, 'completed')
    assert.ok((await prompt('/status')).includes('Parent ' + child.resultNodeId))
  })
  assert.equal(requests.length, 3)
  assert.equal(requests[1].messages.at(-1).content, 'preserve compatibility')
  assert.equal(requests[2].messages.at(-1).content, 'next task')
})
