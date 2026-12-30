import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { runServerServiceCommand } from '../dist/package-management/server-service.js'

// Drive a fake user manager. No user unit, daemon or session bus is touched.
const linux = { skip: process.platform !== 'linux' }
async function fixture(t, name = 'server') {
  const configHome = await mkdtemp(join(tmpdir(), 'anybox-unit-'))
  t.after(() => rm(configHome, { recursive: true, force: true }))
  const directory = join(configHome, name), entry = join(configHome, 'anybox.mjs')
  await mkdir(directory)
  await writeFile(join(directory, 'server.json'), '{"schemaVersion":1}')
  await writeFile(entry, '')
  const unit = 'anybox-server-' + createHash('sha256').update(directory).digest('hex').slice(0, 16) + '.service'
  const path = join(configHome, 'systemd', 'user', unit)
  const state = { LoadState: 'not-found', ActiveState: 'inactive', SubState: 'dead', UnitFileState: '', Result: 'success', FragmentPath: '' }
  const commands = [], hooks = {}
  async function systemctl(args, signal) {
    assert.deepEqual(args.slice(0, 3), ['--user', '--no-pager', '--no-ask-password'])
    const action = args[3]
    if (action !== 'daemon-reload') assert.equal(args.at(-1), unit)
    commands.push(action)
    if (hooks[action]) return hooks[action](signal)
    switch (action) {
      case 'show': return Object.entries(state).map(([key, value]) => key + '=' + value).join('\n')
      case 'daemon-reload': Object.assign(state, { LoadState: 'loaded', FragmentPath: path, UnitFileState: state.UnitFileState || 'disabled' }); break
      case 'enable': state.UnitFileState = 'enabled'; break
      case 'disable': state.UnitFileState = 'disabled'; break
      case 'start': Object.assign(state, { ActiveState: 'active', SubState: 'running' }); break
      case 'stop': Object.assign(state, { ActiveState: 'inactive', SubState: 'dead' }); break
      default: assert.fail(action)
    }
    return ''
  }
  async function run(action, options = {}) {
    let output, error
    commands.length = 0
    const code = await runServerServiceCommand([action, '--directory', options.directory ?? directory, ...options.extra ?? []],
      { configHome, entry: options.entry ?? entry, systemctl, stdout: text => { output = JSON.parse(text) }, stderr: text => { error = JSON.parse(text).error } })
    return { code, output, error }
  }
  return { directory, path, configHome, state, run, commands, hooks, unit, entry }
}

test('service enable/disable preserve activity, start/stop preserve boot, and status never writes', linux, async t => {
  const f = await fixture(t)
  assert.equal((await f.run('status')).output.loadState, 'not-found')
  assert.deepEqual(f.commands, ['show'])
  await assert.rejects(readFile(f.path), { code: 'ENOENT' })
  const enabled = await f.run('enable')
  assert.equal(enabled.code, 0); assert.equal(enabled.output.activeState, 'inactive')
  assert.equal(enabled.output.unitFileState, 'enabled')
  assert.equal((await f.run('start')).output.activeState, 'active')
  assert.deepEqual(f.commands, ['show', 'start', 'show'])
  assert.equal((await f.run('disable')).output.activeState, 'active')
  assert.equal(f.state.UnitFileState, 'disabled')
  assert.equal((await f.run('restart')).output.activeState, 'active')
  assert.deepEqual(f.commands, ['show', 'stop', 'show', 'start', 'show'])
  await unlink(join(f.directory, 'server.json'))
  assert.equal((await f.run('stop')).output.activeState, 'inactive')
  assert.equal(f.state.UnitFileState, 'disabled')
  assert.equal((await f.run('start')).error.code, 'server-setup-required')
  assert.deepEqual(f.commands, [])
})

test('one service per canonical root, systemd paths are literal and a moved host updates only the generated unit', linux, async t => {
  const f = await fixture(t, '项目 %n ${HOME} "quoted" \\ value')
  const alias = join(f.configHome, 'alias')
  await symlink(f.directory, alias)
  assert.equal((await f.run('start', { directory: alias })).output.unit, f.unit)
  const unit = await readFile(f.path, 'utf8')
  const path = f.directory.replaceAll('%', '%%')
  assert.ok(unit.includes('WorkingDirectory=' + path + '\n'))
  assert.ok(unit.includes(`ExecStart=":${process.execPath}" "${f.entry}" "server" "run" "--directory" ${JSON.stringify(path)}\n`))
  for (const field of ['Type=notify', 'NotifyAccess=all', 'Restart=no', 'KillMode=control-group', 'TimeoutStopSec=infinity']) assert.ok(unit.includes(field + '\n'))
  const entry = join(f.configHome, 'next host %a ${FOO}.mjs')
  await writeFile(entry, '')
  assert.equal((await f.run('enable', { entry })).output.unit, f.unit)
  assert.equal(f.commands.includes('start'), false)
  assert.ok((await readFile(f.path, 'utf8')).includes('next host %%a ${FOO}.mjs'))
  await writeFile(f.path, unit + '# local edit\n')
  assert.equal((await f.run('start')).error.code, 'server-unit-conflict')
  assert.equal(await readFile(f.path, 'utf8'), unit + '# local edit\n')
  assert.deepEqual(f.commands, [])
})

test('reject unit injection, symlinked config and unit files, and conflicting fragments', linux, async t => {
  const malformed = await fixture(t, 'data\nExecStart=false')
  assert.equal((await malformed.run('enable')).error.code, 'invalid-service-path')
  await assert.rejects(readFile(malformed.path), { code: 'ENOENT' })
  const f = await fixture(t)
  assert.equal((await f.run('stop', { extra: ['--now'] })).error.code, 'invalid-input')
  const config = join(f.directory, 'server.json')
  await unlink(config); await symlink(f.entry, config)
  assert.equal((await f.run('start')).error.code, 'server-setup-required')
  await unlink(config); await writeFile(config, '{}')
  await mkdir(dirname(f.path), { recursive: true }); await symlink(f.entry, f.path)
  assert.equal((await f.run('enable')).error.code, 'server-unit-conflict')
  assert.equal(await readFile(f.entry, 'utf8'), '')
  await unlink(f.path)
  Object.assign(f.state, { LoadState: 'loaded', FragmentPath: '/etc/systemd/user/' + f.unit })
  assert.equal((await f.run('start')).error.code, 'server-unit-conflict')
  assert.deepEqual(f.commands, ['show'])
})

test('unknown outcomes are not retried and failed stops prevent restart', linux, async t => {
  const f = await fixture(t)
  f.hooks.start = () => { throw new Error('private command details') }
  const lost = await f.run('start')
  assert.equal(lost.code, 1); assert.deepEqual(lost.error, { code: 'systemctl-failed' })
  assert.equal(f.commands.filter(name => name === 'start').length, 1)
  f.hooks.start = () => ''
  assert.equal((await f.run('start')).error.code, 'server-start-unconfirmed')
  f.hooks.stop = () => { f.state.Result = 'timeout'; return '' }
  assert.equal((await f.run('restart')).error.code, 'server-stop-unconfirmed')
  assert.deepEqual(f.commands, ['show', 'stop', 'show'])
})

test('interrupting restart joins the observer and does not dispatch a start', linux, async t => {
  const f = await fixture(t)
  assert.equal((await f.run('start')).code, 0)
  const before = process.listeners('SIGTERM')
  let closed = false
  f.hooks.stop = async signal => {
    // Exercise only this invocation's signal handler, not the test runner.
    const interrupt = process.listeners('SIGTERM').find(listener => !before.includes(listener))
    interrupt()
    assert.equal(signal.aborted, true)
    await new Promise(resolve => setImmediate(resolve))
    closed = true
    return ''
  }
  const result = await f.run('restart')
  assert.equal(result.code, 130); assert.equal(closed, true)
  assert.equal(result.error.code, 'server-command-cancelled')
  assert.deepEqual(f.commands, ['show', 'stop'])
  assert.deepEqual(process.listeners('SIGTERM'), before)
})
