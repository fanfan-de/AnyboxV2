import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { createAnthropicMessagesProtocol, createChatCompletionsProtocol, createGeminiInteractionsProtocol, createResponsesProtocol, providerFailure } from '../dist/index.js'
import { capabilities, deferred, fixture, params } from './helpers.mjs'

const key = 'private-redirect-test-key'
const input = 'private-redirect-test-input'
const anthropic = { create: createAnthropicMessagesProtocol, header: 'x-api-key', first: { data: [{ id: 'first' }], has_more: true, last_id: 'first' } }
const protocols = [
  { create: createResponsesProtocol, header: 'authorization' },
  { create: createChatCompletionsProtocol, header: 'authorization' },
  anthropic,
  { create: createGeminiInteractionsProtocol, header: 'x-goog-api-key', first: { models: [{ name: 'models/first' }], nextPageToken: 'next' } },
]

async function listen(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  return 'http://127.0.0.1:' + server.address().port
}

// A redirect followed by a failing response can look just like a blocked redirect.
// Count arrivals at the destination, including requests with no credentials.
async function setup(t, { create, header }, replies, { managed = true, sameOrigin = false, auth = 'api-key' } = {}) {
  const requests = []
  let arrivals = 0
  const destination = (request, response) => {
    arrivals++
    request.resume()
    response.writeHead(400).end()
  }
  const location = sameOrigin ? '/other' : (await listen(t, destination)) + '/other'
  const expected = auth === 'none' ? undefined : header === 'authorization' ? 'Bearer ' + key : key
  const baseUrl = await listen(t, async (request, response) => {
    if (request.url === '/other') return destination(request, response)
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push({ method: request.method, authMatches: request.headers[header] === expected, hasInput: Buffer.concat(chunks).includes(input) })
    const reply = replies.shift()
    if (reply === undefined) return response.writeHead(400).end()
    if (typeof reply === 'function') return reply(response)
    if (typeof reply === 'number') return response.writeHead(reply, { location }).end()
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply))
  })
  const protocol = create(), protocolId = protocol.descriptor.id
  const f = await fixture({ protocols: [{ ...protocol, release() {} }], requireManagedTools: managed, retryDelaysMs: [1] })
  t.after(() => f.close())
  await f.addProviderSettings({ id: 'p', name: 'p', enabled: true, protocolId, baseUrl, auth, timeoutMs: 5000, ...(auth === 'api-key' ? { apiKey: key } : {}) })
  await f.addModelSettings({ id: 'm', providerId: 'p', remoteModelId: 'remote', name: 'm', enabled: true,
    capabilities: capabilities(), parameters: params(protocolId, protocol.initialParameters?.() ?? {}) })
  function verify(...methods) {
    assert.equal(arrivals, 0, 'the redirect destination must receive no requests')
    assert.deepEqual(requests, methods.map(method => ({ method, authMatches: true, hasInput: method === 'POST' })))
  }
  return { f, protocol, verify }
}

async function blocked(result) {
  await assert.rejects(result, error => {
    assert.equal(error.code, 'provider-failure')
    assert.equal(JSON.stringify([String(error), error, providerFailure(error)]).includes(key), false)
    return true
  })
}

for (const entry of protocols) {
  const id = entry.create().descriptor.id
  for (const status of [301, 302, 303, 307, 308]) test(`${id} rejects ${status} during discovery and connection checks`, async t => {
    const { f, verify } = await setup(t, entry, [status, status])
    await blocked(f.settings.discoverModels('p'))
    await blocked(f.settings.checkProvider('p'))
    verify('GET', 'GET')
  })

  test(`${id} rejects same-origin redirects and still accepts direct responses`, async t => {
    const page = { data: [], has_more: false, models: [] }
    const { f, verify } = await setup(t, entry, [302, page, page], { sameOrigin: true })
    await blocked(f.settings.checkProvider('p'))
    await f.settings.checkProvider('p')
    assert.deepEqual(await f.settings.discoverModels('p'), [])
    verify('GET', 'GET', 'GET')
  })

  if (entry.first) test(`${id} fails the entire discovery when the second page redirects`, async t => {
    const { f, verify } = await setup(t, entry, [entry.first, 302])
    await blocked(f.settings.discoverModels('p'))
    verify('GET', 'GET')
  })

  for (const managed of [true, false]) test(`${id} blocks redirects without retrying ${managed ? 'managed' : 'standalone'} generation`, async t => {
    const { f, verify } = await setup(t, entry, [307, 308], { managed })
    for (let i = 0; i < 2; i++) {
      const operation = f.models.generateText({ modelId: 'm', input })
      await blocked(operation.result)
      await operation.done
    }
    verify('POST', 'POST')
  })
}

test('a check after a blocked redirect can still be cancelled while awaiting headers', async t => {
  const pending = deferred()
  const { f, verify } = await setup(t, anthropic, [302, response => pending.resolve(response)])
  await blocked(f.settings.checkProvider('p'))
  const controller = new AbortController()
  const check = f.settings.checkProvider('p', controller.signal)
  const closed = once(await pending.promise, 'close')
  controller.abort()
  await assert.rejects(check, { code: 'cancelled' })
  await closed
  verify('GET', 'GET')
})

for (const auth of ['none', 'api-key']) test(`standalone native exchange with ${auth} auth never forwards its body or commits a redirect`, async t => {
  const { f, protocol, verify } = await setup(t, anthropic, [307], { managed: false, sameOrigin: true, auth })
  const execution = await f.open({ modelId: 'm' })
  const operation = execution.prepareExchange(protocol.textGeneration.createIntent({ input })).start()
  await blocked(operation.result)
  await operation.done
  const report = await execution.close()
  assert.equal(report.cleanup, 'succeeded')
  assert.equal(report.restoreState, undefined)
  assert.deepEqual(report.records.map(record => record.kind), ['request'])
  assert.equal(JSON.stringify(report).includes(key), false)
  verify('POST')
})
