import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

export function managedInstaller(host) {
  async function call(path, body, options = {}) {
    const raw = Buffer.isBuffer(body)
    const response = await fetch(host.url + '/api/client/v1' + path, {
      method: body === undefined ? 'GET' : raw ? 'PUT' : 'POST',
      ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body), headers: { Origin: host.url, 'Content-Type': raw ? 'application/octet-stream' : 'application/json' } }),
      ...options,
    })
    const value = await response.json()
    assert.ok(response.ok, JSON.stringify({ path, status: response.status, code: value.error?.code }))
    return value
  }
  async function install(bytes) {
    const intent = await call('/app-packages/operations', { requestId: randomUUID(), filename: 'package.anybox-app', archiveDigest: createHash('sha256').update(bytes).digest('hex'), archiveSize: bytes.length })
    const result = await call('/app-packages/operations/' + intent.id + '/archive', bytes)
    assert.equal(result.phase, 'installed', JSON.stringify(result.error))
  }
  async function activate(selection = {}) {
    const generation = host.state.roles.find(item => item.role === 'client').generation
    const before = await call('/app-packages')
    const activation = await call('/app-packages/activations', { requestId: randomUUID(), expectedRegistryRevision: before.registryRevision, ...selection })
    await call('/app-packages/activations/' + activation.id + '/commit', {}).catch(error => {
      if (error.name !== 'TypeError') throw error
    })
    for (let i = 0; i < 1500; i++) {
      if (['failed', 'recovery-required'].includes(host.state.phase)) assert.fail(JSON.stringify(host.state))
      if (host.state.phase === 'ready' && host.state.roles.find(item => item.role === 'client').generation !== generation) {
        const status = await call('/app-packages/activations/' + activation.id)
        assert.equal(status.phase, 'completed')
        return status
      }
      await delay(20)
    }
    assert.fail(JSON.stringify(host.state))
  }
  return { call, install, activate }
}
