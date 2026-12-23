import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeAnswer, nativeHarness } from './helpers/native-harness.mjs'
import { runFailureNotice } from '../packages/app-harness/dist/web/client-errors.js'

const rejected = (status, headers) => new Response(JSON.stringify({ error: { message: 'private provider detail' } }), { status, headers })
async function fixture(t, retryDelaysMs) {
  const directory = mkdtempSync(join(tmpdir(), 'model-request-failures-')), state = {}
  const f = await nativeHarness(directory, state, { retryDelaysMs })
  t.after(async () => { await f.close(); await f.root.fiber.dispose(); rmSync(directory, { recursive: true, force: true }) })
  const session = await f.createSession()
  return { ...f, state, async settle(key, ...responses) {
    state.responses.push(...responses)
    const { id } = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'question', idempotencyKey: key })
    await f.harness.waitRun(id)
    return { run: await f.harness.getRun(id), events: await f.harness.getRunEvents(id) }
  } }
}

test('a Run continues when a repeated request is answered', async t => {
  const f = await fixture(t, [1, 1])
  const { run, events } = await f.settle('recovered', rejected(503), rejected(429), nativeAnswer('chat-completions', 'answer'))
  assert.equal(run.status, 'completed'); assert.equal(run.output, 'answer'); assert.ok(run.resultNodeId)
  assert.equal(f.state.requests.length, 3)
  const models = events.filter(event => event.operationKind === 'model' || event.kind === 'operation-failed')
  assert.equal(models.length, 1, 'all attempts belong to one saved operation')
})

test('a failed Run saves the reason, status and attempts, and the notice shows them', async t => {
  const f = await fixture(t, [1])
  const cases = [
    [[rejected(429), rejected(429)], 'rate-limited', 'model provider rate limit reached (HTTP 429, 2 attempts)', /请求频率.*\(HTTP 429, 2 attempts\)$/],
    [[rejected(500), rejected(503)], 'provider-unavailable', 'model provider reported a server error (HTTP 503, 2 attempts)', /服务暂时出错.*\(HTTP 503, 2 attempts\)$/],
    [[rejected(402)], 'insufficient-balance', 'model provider account has no remaining balance or quota (HTTP 402)', /余额或额度不足.*\(HTTP 402\)$/],
    [[rejected(401)], 'authentication', 'model provider denied access (HTTP 401)', /API Key 及其权限.*\(HTTP 401\)$/],
    [[rejected(400)], 'provider-failure', 'model provider failed (HTTP 400)', /提供方请求失败.*\(HTTP 400\)$/],
  ]
  for (const [responses, category, error, notice] of cases) {
    const { run, events } = await f.settle(category, ...responses)
    assert.deepEqual([run.status, run.errorCategory, run.error, run.resultNodeId], ['failed', category, error, undefined])
    assert.equal(events.find(event => event.kind === 'operation-failed').category, category)
    assert.match(runFailureNotice(run.errorCategory, run.error), notice)
    assert.equal(JSON.stringify([run, events]).includes('private provider detail'), false)
  }
  assert.equal(f.state.responses.length, 0)
})

test('the notice keeps an unknown failure readable', () => {
  assert.equal(runFailureNotice('invalid-response', 'model response is invalid'), 'model response is invalid')
  assert.equal(runFailureNotice(undefined, undefined), undefined)
  assert.equal(runFailureNotice('provider-failure', 'model provider failed'), '提供方请求失败，请检查地址、Key 和提供方状态。')
})
