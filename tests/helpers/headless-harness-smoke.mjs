// Disposable execution hosts only. Supply the device token through a pipe, never argv.
// Run "stub PORT" on the server's loopback (or forward it over SSH), then
// "start ORIGIN INSTANCE_ID EMPTY_PROJECT_PATH PORT". After a service restart use
// "resume ORIGIN INSTANCE_ID SESSION_ID PORT" to prove the first exchange survived.
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { isAbsolute } from 'node:path'

const fixture = 'anybox-headless-smoke'
const protocolId = 'chat-completions'
// Never include a response body, header or upstream error text in diagnostics.
const check = (condition, message) => { if (!condition) throw Object.assign(new Error(message), { smoke: true }) }
const id = value => /^[0-9a-f-]{36}$/.test(value)
const port = value => {
  check(/^\d+$/.test(value) && +value > 0 && +value <= 65535, 'Expected a TCP port')
  return +value
}
const challenge = /^anybox-test ([0-9a-f-]{36})$/
const answer = nonce => 'anybox-response ' + nonce

function stub(number) {
  const server = createServer(async (request, response) => {
    try {
      check(request.method === 'POST' && request.url === '/chat/completions' && !request.headers.authorization, 'Bad request')
      let raw = ''
      request.setEncoding('utf8')
      for await (const part of request) { raw += part; check(raw.length < 1_048_576, 'Too large') }
      const body = JSON.parse(raw)
      const prompt = body.messages.findLast(message => message.role === 'user').content
      const text = Array.isArray(prompt) ? prompt.find(part => part.type === 'text')?.text : prompt
      // The runtime may append tool guidance to the final user message.
      const match = challenge.exec(text.split('\n', 1)[0])
      check(body.model === fixture && match, 'Unexpected model request')
      const message = { role: 'assistant', content: answer(match[1]) }
      const choice = fields => JSON.stringify({ choices: [{ index: 0, ...fields }] })
      if (body.stream) {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write('data: ' + choice({ delta: message, finish_reason: null }) + '\n\n')
        response.end('data: ' + choice({ delta: {}, finish_reason: 'stop' }) + '\n\ndata: [DONE]\n\n')
      } else {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(choice({ message, finish_reason: 'stop' }))
      }
    } catch { response.writeHead(400); response.end() }
  })
  server.listen(number, '127.0.0.1', () => console.log(JSON.stringify({ ready: true, port: number })))
}

async function run([action, origin, instanceId, target, number, ...extra]) {
  check(['start', 'resume'].includes(action) && id(instanceId) && !extra.length, 'Expected start/resume ORIGIN INSTANCE_ID PATH_OR_SESSION PORT')
  const endpoint = new URL(origin)
  check(endpoint.origin === origin && (endpoint.protocol === 'https:' ||
    endpoint.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(endpoint.hostname)), 'Use an HTTPS or loopback HTTP origin')
  check(action === 'start' ? target && isAbsolute(target) : id(target), 'Expected an absolute project path or a session ID')
  const baseUrl = 'http://127.0.0.1:' + port(number)
  check(!process.stdin.isTTY, 'Pipe the device token to stdin')
  let token = ''
  for await (const part of process.stdin) { token += part; check(token.length <= 256, 'Bad input') }
  token = token.trim()
  check(/^[0-9a-f-]{36}\.[a-zA-Z0-9_-]{43}$/.test(token), 'Invalid device token format')
  const signal = AbortSignal.timeout(60_000)
  async function open(path, body) {
    const response = await fetch(origin + '/api/v1' + path, {
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal,
      headers: { authorization: 'Bearer ' + token, 'x-anybox-instance-id': instanceId, ...(body ? { 'content-type': 'application/json' } : {}) },
    })
    check(response.ok, path + ' HTTP ' + response.status)
    check(response.headers.get('x-anybox-instance-id') === instanceId, 'Instance mismatch')
    return response
  }
  const json = async (path, body) => (await open(path, body)).json()
  const api = (path, body) => json('/apps/agent' + path, body)
  check((await json('/instance')).instanceId === instanceId, 'Wrong execution host')
  const product = await json('/products/agent')
  if (product.state === 'disabled' && action === 'start') await json('/products/agent/open', {})
  else check(product.state === 'running', 'Application is not running')

  if (action === 'start') {
    check((await api('/projects')).length === 0 && (await api('/models/provider-settings')).length === 0, 'Use a dedicated blank test instance')
    const connectionHints = { protocolIds: [protocolId] }
    const capabilities = { tools: { support: 'supported' }, streaming: { support: 'supported' },
      imageInput: { support: 'unsupported' }, reasoning: { support: 'unsupported' } }
    const provider = await api('/models/providers', { id: fixture, name: fixture, connectionHints })
    await api('/models/definitions', { providerId: provider.id, id: fixture, name: fixture, remoteModelId: fixture,
      capabilities, controls: { temperature: 'unknown' }, modalities: { input: ['text'], output: ['text'] }, limits: {}, connectionHints })
    await api('/models/provider-settings', { providerId: provider.id, name: fixture, enabled: true, protocolId, baseUrl, auth: 'none', timeoutMs: 15_000 })
  }
  const providers = await api('/models/provider-settings')
  check(providers.length === 1 && providers[0].id === fixture && providers[0].baseUrl === baseUrl && providers[0].auth === 'none', 'Unexpected provider')
  const models = await api('/models')
  check(models.length === 1 && models[0].modelDefinitionId === fixture, 'Unexpected model')
  const modelId = models[0].id
  let session, parentNodeId = null
  if (action === 'start') {
    const project = await api('/projects', { path: target })
    session = await api('/sessions', { projectId: project.id, agentId: 'assistant', modelId })
  } else {
    session = await api('/sessions/' + target)
    const { nodes } = await api('/sessions/' + target + '/nodes?parentNodeId=root')
    const nonce = challenge.exec(nodes[0]?.input)?.[1]
    check(session.id === target && nodes.length === 1 && nonce && nodes[0].output === answer(nonce), 'First exchange not restored')
    parentNodeId = nodes[0].id
  }
  check(id(session.id) && session.modelId === modelId, 'Unexpected session')
  const changes = await open('/apps/agent/changes?sessionId=' + session.id)
  check(changes.headers.get('content-type')?.startsWith('text/event-stream'), 'Missing event stream')
  const reader = changes.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  const awaitEvent = async (type, runId) => {
    for (;;) {
      while (!buffer.includes('\n\n')) {
        const { value, done } = await reader.read()
        check(!done && buffer.length < 2_000_000, 'Invalid event stream')
        buffer += value
      }
      const end = buffer.indexOf('\n\n'), frame = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      if (/^event: (.+)$/m.exec(frame)?.[1] !== type) continue
      if (!runId || JSON.parse(/^data: (.+)$/m.exec(frame)[1]).runId === runId) return
    }
  }
  const nonce = randomUUID()
  try {
    await awaitEvent('ready')
    const accepted = await api('/sessions/' + session.id + '/runs', { input: 'anybox-test ' + nonce, parentNodeId, idempotencyKey: randomUUID() })
    check(id(accepted.id), 'Invalid run ID')
    await awaitEvent('run-changed', accepted.id)
    const { done, run } = await api('/runs/' + accepted.id + '/wait?timeoutMs=25000')
    check(done && run.status === 'completed' && run.output === answer(nonce), 'Offline model response did not match')
    check(run.id === accepted.id && run.sessionId === session.id, 'Mismatched run')
    console.log(JSON.stringify({ action, instanceId, sessionId: session.id, runId: run.id, sse: true, verified: true }))
  } finally { await reader.cancel().catch(() => {}) }
}

try {
  if (process.argv[2] === 'stub' && process.argv.length === 4) stub(port(process.argv[3]))
  else await run(process.argv.slice(2))
} catch (error) {
  console.error('Headless smoke failed:', error.smoke ? error.message : 'Connection failed or malformed response')
  process.exitCode = 1
}
