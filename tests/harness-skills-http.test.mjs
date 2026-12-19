import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '@anybox/storage-sqlite/sqlite'
import { createSkillsComponent } from '@anybox/app-harness/core/skill/component'
import { skillError } from '@anybox/app-harness/core/skill/port'
import { createHarnessServerAccessComponent, harnessServerAccessServiceKey } from '@anybox/app-harness/server-access'
import { createHarnessServerHttpComponent, harnessServerHttpServiceKey } from '@anybox/app-harness/http/harness-http'
import { startHarnessServerHttpServer } from '@anybox/app-harness/http/server'
import { startHarnessServerHttp } from './helpers/harness-server-http.mjs'
import { startClientGateway } from './helpers/client-gateway.mjs'
import { deferred } from './helpers/controlled-models.mjs'

async function call(base, path, body, headers = {}) {
  const response = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(body === undefined ? {} : { Origin: new URL(base).origin, 'Content-Type': 'application/json' }), ...headers },
    body: JSON.stringify(body),
  })
  return { status: response.status, data: await response.json() }
}

const source = '---\nname: code-review\ndescription: Review a change.\n---\nList findings first.\n'
const canonical = '/api/v1/apps/agent/skills'

test('Skill management uses the authenticated application route, an explicit source projection and digest checks', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-skills-http-'))
  const root = new Context()
  let server, gateway
  try {
    await root.installComponent(createLocalSqliteComponent(join(directory, 'harness.sqlite')))
    await root.installComponent(createHarnessServerAccessComponent())
    const access = root.get(harnessServerAccessServiceKey), { token } = await access.issue('device')
    const installed = root.installComponent(createSkillsComponent({ directory: join(directory, 'skills') }))
    await installed
    await root.installComponent(createHarnessServerHttpComponent(root, [], () => ({ onRevoked: access.onRevoked })))
    server = await startHarnessServerHttpServer({ access, handler: () => root.get(harnessServerHttpServiceKey) })
    const instanceId = access.instance.instanceId, headers = { Authorization: 'Bearer ' + token, 'X-Anybox-Instance-Id': instanceId }
    gateway = await startClientGateway({
      async acquire() { return { token, connection: { instanceId, endpoint: server.url } } },
    })
    const base = gateway.url + '/api/connections/test/v1/skills'
    assert.equal((await call(server.url, canonical)).status, 401)
    assert.equal((await call(server.url, '/api/v1/skills', undefined, headers)).status, 404)
    assert.equal((await call(server.url, canonical, undefined, { ...headers, 'X-Anybox-Product-Id': 'other' })).status, 403)
    assert.ok((await call(server.url, '/api/v1/instance', undefined, headers)).data.capabilities.includes('skills.v1'))
    assert.deepEqual(await call(base, ''), { status: 200, data: { skills: [] } })
    assert.equal((await call(base, '?path=/tmp')).status, 400)
    assert.equal((await call(base, '', { source, path: '/tmp' })).status, 400)
    assert.equal((await call(base, '/a%2Fb')).status, 404)
    assert.equal((await call(base, '/code-review/other', {})).status, 404)
    assert.equal((await call(base, '/code-review/remove')).status, 404)
    assert.deepEqual(await call(base, '', { source: 'bad' }), { status: 400, data: { error: { code: 'skill-invalid' } } })
    assert.deepEqual(await call(base, '', { source: source + 'a'.repeat(65536) }), { status: 413, data: { error: { code: 'skill-too-large' } } })
    const { data: { skill } } = await call(base, '', { source })
    assert.match(skill.digest, /^[0-9a-f]{64}$/)
    assert.deepEqual(skill, { name: 'code-review', description: 'Review a change.', digest: skill.digest, enabled: true })
    assert.deepEqual((await call(base, '')).data, { skills: [skill] })
    assert.deepEqual((await call(base, '/code-review')).data, { skill: { ...skill, source, instructions: 'List findings first.' } })
    const expectedDigest = skill.digest
    assert.equal((await call(base, '/code-review/remove', {})).status, 400)
    assert.equal((await call(base, '/code-review/enabled', { expectedDigest, enabled: 'false' })).status, 400)
    const conflict = { status: 409, data: { error: { code: 'skill-conflict' } } }
    assert.deepEqual(await call(base, '', { source: source + 'extra' }), conflict)
    assert.deepEqual(await call(base, '', { source: source.replace('code-review', 'other'), expectedDigest }), conflict)
    assert.deepEqual((await call(base, '/code-review/enabled', { expectedDigest, enabled: false })).data, { skill: { ...skill, enabled: false } })
    const changed = (await call(base, '', { source: source + 'extra', expectedDigest })).data.skill
    assert.notEqual(changed.digest, expectedDigest)
    assert.equal(changed.enabled, false)
    assert.deepEqual(await call(base, '/code-review/remove', { expectedDigest }), conflict)
    assert.deepEqual((await call(base, '/code-review/remove', { expectedDigest: changed.digest })).data, { removed: true })
    assert.deepEqual(await call(base, '/code-review'), { status: 404, data: { error: { code: 'skill-missing' } } })
    await installed.dispose()
    assert.deepEqual(await call(base, ''), { status: 503, data: { error: { code: 'skill-unavailable' } } })
    await root.installComponent(createSkillsComponent({}))
    assert.deepEqual(await call(base, ''), { status: 503, data: { error: { code: 'skill-unavailable' } } })
    assert.ok(!(await call(server.url, '/api/v1/instance', undefined, headers)).data.capabilities.includes('skills.v1'))
  } finally {
    await gateway?.close()
    await server?.close()
    await root.fiber.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})

test('revoking a Skill reader cancels and joins the original operation before returning', { timeout: 10000 }, async () => {
  const entered = deferred(), aborted = deferred(), exited = deferred()
  const listeners = new Set()
  const access = {
    instance: { instanceId: 'test' }, authenticate: () => 'owner',
    onRevoked(listener) { listeners.add(listener); return () => listeners.delete(listener) },
  }
  const server = await startHarnessServerHttp({
    skills: {
      async list(signal) {
        signal.addEventListener('abort', () => aborted.resolve(), { once: true })
        entered.resolve()
        await exited.promise
        throw skillError('skill-cancelled')
      },
    },
    async startRun() { throw skillError('skill-missing') },
  }, 0, { access })
  const headers = { 'X-Anybox-Instance-Id': 'test' }
  try {
    const missing = await call(server.url, '/api/v1/sessions/id/runs', { input: '/gone', parentNodeId: null, idempotencyKey: 'key' }, headers)
    assert.deepEqual(missing, { status: 404, data: { error: { code: 'skill-missing' } } })
    const read = call(server.url, canonical, undefined, headers).catch(() => {})
    await entered.promise
    let settled = false
    const revoke = Promise.all([...listeners].map(listener => listener('owner'))).then(() => { settled = true })
    await aborted.promise
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(settled, false)
    exited.resolve()
    await Promise.all([read, revoke])
  } finally { exited.resolve(); await server.close() }
})
