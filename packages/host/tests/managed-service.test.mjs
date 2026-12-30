import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createApplicationArchive, validateApplicationArchiveManifest } from '../dist/package-management/archive.js'
import { startManagedApplicationHost } from '../dist/package-management/managed-process.js'
import { managedInstaller } from './helpers/managed-install.mjs'

const supported = process.platform !== 'win32' && (Number(process.versions.node.split('.')[0]) > 22 || Number(process.versions.node.split('.')[0]) === 22 && Number(process.versions.node.split('.')[1]) >= 15)
const manifest = {
  schemaVersion: 1, lifecycleVersion: 1, appId: 'notes', displayName: 'Notes', version: '1.0.0', publisher: 'fixture',
  applicationApi: '^0.1.0', target: { os: process.platform, arch: process.arch },
  entries: { client: 'payload/notes.js', execution: 'payload/notes.js' }, services: ['index', 'sync'],
  runtimeRequirements: Object.fromEntries(['client', 'execution'].map(role => [role, { profile: 'anybox-node-runtime-1', sharedRuntime: 'nya-runtime-1', node: '>=22.15.0' }])),
}
test('a managed service is a bounded, unique name in a package with both factories', () => {
  assert.deepEqual(validateApplicationArchiveManifest(manifest).services, ['index', 'sync'])
  for (const services of [null, [], ['../other'], ['index', 'index'], ['__proto__'], ['constructor'], ['a'.repeat(64)], [7], Array.from({ length: 33 }, (_, i) => 'service-' + i)]) {
    assert.throws(() => validateApplicationArchiveManifest({ ...manifest, services }), error => error.code === 'invalid-services')
  }
  for (const change of [{ lifecycleVersion: undefined }, { entries: { client: 'payload/notes.js' } }, { entries: { execution: 'payload/notes.js' } }]) {
    assert.throws(() => validateApplicationArchiveManifest({ ...manifest, ...change }), error => error.code === 'invalid-services')
  }
})
test('the independent worker contract is unambiguous and keeps the old archive spelling readable', () => {
  const worker = 'payload/worker.js'
  const runtimeRequirements = { ...manifest.runtimeRequirements, worker: manifest.runtimeRequirements.client }
  const settings = { ...manifest, entries: { ...manifest.entries, worker }, runtimeRequirements }
  assert.equal(validateApplicationArchiveManifest(settings).entries.worker, worker)
  assert.throws(() => validateApplicationArchiveManifest({ ...settings, entries: { ...settings.entries, computerWorker: worker } }), { code: 'invalid-worker-entry' })
  assert.throws(() => validateApplicationArchiveManifest({ ...settings, lifecycleVersion: undefined }), { code: 'invalid-worker-entry' })
})
const fixture = async (t, legacy = false) => {
  const directory = await mkdtemp(join(tmpdir(), 'anybox-managed-services-'))
  const keys = generateKeyPairSync('ed25519'), trustPolicyPath = join(directory, 'trust.json')
  const events = join(directory, 'events')
  await writeFile(trustPolicyPath, JSON.stringify({ schemaVersion: 1, publishers: [{ publisher: 'fixture', keyId: 'fixture', publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), appIds: ['notes'] }] }))
  const code = `import {appendFileSync} from 'node:fs';
  import {productActivityServiceKey} from '@anybox/application-api';
  import {createApplicationRuntime} from '@anybox/application-api/nya';
  import {json, requestObject} from '@anybox/application-api/node';
  const mark = value => appendFileSync(${JSON.stringify(events)}, value+'\\n');
  export function createRegistration(context) {
    if (context.phase==='prepare' && (context.services||context.dataDirectory||context.serviceId)) throw Error('not pure');
    const definition={id:'notes', name:'Notes', icon:'notes'};
    if(context.role==='client')return {definition,http:{service:'notes.http'},createRuntime:root=>createApplicationRuntime(root,installation=>{
      installation.install({name:'notes-client',apply(ctx){ctx.provide('notes.http',{async handle(request,response,url,http){
        const {id,action}=await requestObject(request,['id','action']);
        const service=context.services[id], signal=http.signal;
        if (!Object.hasOwn(context.services,id)) return json(response,200,{error:'undeclared'});
        try{
          if(action==='start') await service.start(signal);
          if(action==='stop') await service.stop(signal);
          if(action==='inspect'||action==='stop')return json(response,200,{running:!!await service.getLocal(signal)});
          if(action==='cross'){
            const token=await service.issue(signal);
            const other=await context.services.sync.getLocal(signal);
            const status=(await fetch(other.endpoint+'/api/v1/instance',{headers:{Authorization:'Bearer '+token},signal})).status;
            await service.reconcile(undefined,signal);
            return json(response,200,{status})
          }
          const local=await service.getLocal(signal);
          const result=await service.request({action},signal);
          if(!response.destroyed) json(response,200,{...result,instanceId:local.instanceId})
        }catch(error){if(!response.destroyed)json(response,200,{error:error.code||'failed'})}
      }})}})
    })};
    if (context.serviceId) mark('start '+context.serviceId);
    let lease;
    return {definition,channel:{async handle(root,payload,request){
      if(payload.action==='hold') lease=root.get(productActivityServiceKey).enter('notes');
      if(payload.action==='release') lease.release();
      if(payload.action==='wait'){
        mark('accepted');
        await new Promise(resolve=>{if(request.signal.aborted) resolve();else request.signal.addEventListener('abort',resolve,{once:true})});
        await new Promise(resolve=>setTimeout(resolve,80));mark('joined');
      }
      return {name:context.serviceId,pid:process.pid};
    }},createRuntime:root=>createApplicationRuntime(root,()=>{})};
  }`
  const archive = version => Buffer.from(createApplicationArchive({ keyId: 'fixture', privateKey: keys.privateKey, manifest: { ...manifest, version, ...(legacy && version === '1.0.0' ? { services: undefined } : {}) },
    files: [{ path: 'licenses/LICENSE', bytes: Buffer.from('MIT fixture') }, { path: 'payload/package.json', bytes: Buffer.from('{"type":"module"}') }, { path: 'payload/notes.js', bytes: Buffer.from(code) }] }))
  const options = { path: join(directory, 'client.sqlite'), packageDirectory: join(directory, 'apps'), trustPolicyPath }
  const host = await startManagedApplicationHost(options)
  t.after(async () => { await host.close().catch(() => {}); await rm(directory, { recursive: true, force: true }) })
  const { call, install, activate } = managedInstaller(host)
  await install(archive('1.0.0')); await activate()
  assert.deepEqual(host.state.roles.map(item => item.role), legacy ? ['client', 'execution'] : ['client'])
  const product = await call('/products/notes/open', {})
  assert.equal(product.state, 'running')
  const run = (action, id = 'index', options) => call('/apps/notes', { action, id }, options)
  return { directory, events, host, run, call, install, activate, archive }
}
test('named services launch once on demand, isolate local tokens, restart and retire with the selected package', { skip: !supported }, async t => {
  const { host, directory, events, run, install, activate, archive } = await fixture(t)
  assert.deepEqual(await run('inspect'), { running: false })
  assert.deepEqual(await run('start', 'missing'), { error: 'undeclared' })
  await assert.rejects(readFile(events), error => error.code === 'ENOENT')
  await assert.rejects(readFile(join(directory, 'execution.sqlite')), error => error.code === 'ENOENT')
  const [a, b] = await Promise.all([run('start'), run('start')])
  assert.equal(a.name, 'index', JSON.stringify(a)); assert.deepEqual(a, b)
  assert.equal(await readFile(events, 'utf8'), 'start index\n')
  const sync = await run('start', 'sync')
  assert.equal(sync.name, 'sync'); assert.notEqual(sync.instanceId, a.instanceId); assert.notEqual(sync.pid, a.pid)
  assert.deepEqual(await run('cross'), { status: 401 })
  assert.deepEqual(host.state.roles.filter(item => item.serviceId).map(item => item.serviceId), ['index', 'sync'])
  assert.deepEqual(await run('stop'), { running: false })
  assert.throws(() => process.kill(a.pid, 0), error => error.code === 'ESRCH')
  assert.deepEqual(await run('inspect', 'sync'), { running: true })
  const restarted = await run('start')
  assert.equal(restarted.instanceId, a.instanceId)
  assert.notEqual(restarted.pid, a.pid)
  assert.equal((await host.inspectForQuit()).busy, false)
  await host.releaseQuit()
  await install(archive('1.0.1')); await activate()
  assert.equal(host.state.roles.length, 1)
  for (const previous of [sync, restarted]) assert.throws(() => process.kill(previous.pid, 0), error => error.code === 'ESRCH')
  const updated = await run('start')
  assert.equal(updated.instanceId, a.instanceId)
  await activate({ kind: 'remove', appIds: ['notes'] })
  assert.equal(host.state.roles.length, 1)
  assert.throws(() => process.kill(updated.pid, 0), error => error.code === 'ESRCH')
  await host.close()
})
test('stopping a managed host joins cancelled service channel work before releasing its child', { skip: !supported }, async t => {
  const { host, events, run } = await fixture(t)
  const started = await run('start')
  assert.equal(started.name, 'index', JSON.stringify(started))
  const waiting = run('wait').catch(() => {})
  for (let i = 0; i < 150; i++) { if ((await readFile(events, 'utf8')).includes('accepted')) break; await delay(20) }
  assert.match(await readFile(events, 'utf8'), /accepted/)
  await host.close(); await waiting
  assert.match(await readFile(events, 'utf8'), /joined/)
  assert.throws(() => process.kill(started.pid, 0), error => error.code === 'ESRCH')
})

test('client stop fences all its services before changing the target, releases on busy and joins actual child exits', { skip: !supported }, async t => {
  const { host, run, call } = await fixture(t)
  const first = await run('start'), second = await run('start', 'sync')
  await run('hold', 'sync')
  assert.equal((await host.inspect()).busy, true)
  await assert.rejects(call('/products/notes/stop', {}), /product-busy/)
  assert.equal((await call('/products/notes')).desiredEnabled, true)
  assert.equal((await run('read')).pid, first.pid)
  assert.equal((await run('release', 'sync')).pid, second.pid)
  assert.equal((await call('/products/notes/stop', {})).state, 'disabled')
  assert.deepEqual(host.state.roles.map(item => item.role), ['client'])
  for (const prior of [first, second]) assert.throws(() => process.kill(prior.pid, 0), error => error.code === 'ESRCH')
  assert.equal((await call('/products/notes/open', {})).state, 'running')
  assert.deepEqual(await run('inspect'), { running: false })
  assert.equal((await run('start')).instanceId, first.instanceId)
  await host.close()
})

test('an unexpected service exit stays isolated and only an explicit request restarts its slot', { skip: !supported }, async t => {
  const { host, run, events } = await fixture(t)
  const prior = await run('start')
  assert.equal(prior.name, 'index')
  const sync = await run('start', 'sync')
  process.kill(prior.pid, 'SIGKILL')
  for (let i = 0; i < 200 && !host.state.roles.some(role => role.serviceId === 'index' && role.exited); i++) await delay(10)
  assert.equal(host.state.phase, 'ready')
  assert.deepEqual(await run('inspect'), { running: false })
  assert.equal((await run('read', 'sync')).pid, sync.pid)
  assert.equal(await readFile(events, 'utf8'), 'start index\nstart sync\n')
  const next = await run('start')
  assert.equal(next.instanceId, prior.instanceId)
  assert.notEqual(next.pid, prior.pid)
  await host.close()
})

test('a legacy execution process can retire when its signed update selects named services', { skip: !supported }, async t => {
  const { host, run, install, activate, archive } = await fixture(t, true)
  await install(archive('1.0.1'))
  await activate()
  assert.deepEqual(host.state.roles.map(item => item.role), ['client'])
  assert.equal((await run('start')).name, 'index')
  await host.close()
})

test('the host confirms a crashed service exit before an upgrade or shutdown without relaunching it', { skip: !supported }, async t => {
  const { host, run, install, activate, archive } = await fixture(t)
  for (const action of ['upgrade', 'quit']) {
    const prior = await run('start')
    process.kill(prior.pid, 'SIGKILL')
    for (let i = 0; i < 200 && !host.state.roles.some(role => role.serviceId === 'index' && role.exited); i++) await delay(10)
    assert.deepEqual(await run('inspect'), { running: false })
    if (action === 'upgrade') {
      await install(archive('1.0.1'))
      await activate()
      assert.deepEqual(host.state.roles.map(item => item.role), ['client'])
    } else {
      await host.close()
      assert.equal(host.state.phase, 'closed')
    }
  }
})
