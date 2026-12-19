import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '@anybox/storage-sqlite/sqlite'
import { createSkillsComponent } from '@anybox/app-harness/core/skill/component'
import { parseSkill, skillLimits } from '@anybox/app-harness/core/skill/domain'
import { skillError, skillsServiceKey } from '@anybox/app-harness/core/skill/port'
import { executeSkillTool, prepareRunSkills, skillTools, withSkillTools } from '@anybox/app-harness/core/skill/runtime'
import { deferred } from './helpers/controlled-models.mjs'

const source = (name, text = 'Review the changes.') => `---\nname: ${name}\ndescription: Review code\n---\n${text}\n`
const digest = value => createHash('sha256').update(value).digest('hex')
const signal = () => new AbortController().signal

async function fixture(t, embedded = false) {
  const base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'anybox-skills-')))
  const database = join(base, 'state.sqlite'), directory = database + '.skills'
  let root
  const close = async () => { const current = root; root = undefined; await current?.fiber.dispose() }
  t.after(async () => { try { await close() } finally { await fs.rm(base, { recursive: true, force: true }) } })
  const open = async () => {
    root = new Context()
    await root.installComponent(createLocalSqliteComponent(database))
    await root.installComponent(createSkillsComponent(embedded ? {} : { directory }))
    return root.get(skillsServiceKey)
  }
  const write = async (name, value) => {
    await fs.mkdir(join(directory, name), { recursive: true })
    await fs.writeFile(join(directory, name, 'SKILL.md'), value)
  }
  return { base, directory, close, open, write, skills: await open(), db: root.get('local-storage') }
}

test('Skill frontmatter accepts real YAML, keeps exact bytes and exposes only supported metadata', () => {
  const raw = '\ufeff---\r\nname: code-review\r\ndescription: >-\r\n  Review\r\n  code.\r\nmetadata:\r\n  version: "2"\r\nallowed-tools: bash\r\n---\r\n\r\n审查代码\r\n---\r\nDone.\r\n'
  assert.deepEqual(parseSkill(raw, true), { name: 'code-review', description: 'Review code.', digest: digest(raw),
    source: raw, instructions: '审查代码\r\n---\r\nDone.', enabled: true })
  for (const bad of ['no frontmatter', source('UpperCase'), source('two--dashes'), source('a'.repeat(65)),
    source('../outside'), source('test', ''), source('test', '\0'), source('test', '\ud800'),
    source('test', 'Authorization: Bearer fixture'), source('test').replace('Review code', 'a'.repeat(1025)),
    source('test').replace('Review code', '[bad]'), source('test').replace('Review code', '*missing'),
    source('test').replace('Review code', 'x\nname: bad'), source('test').replace('Review code', 'x\nbroken: [')]) {
    assert.throws(() => parseSkill(bad, true), { code: 'skill-invalid' })
  }
  assert.throws(() => parseSkill(source('test', '今'.repeat(skillLimits.bytes / 2)), true), { code: 'skill-too-large' })
  assert.throws(() => parseSkill(source('test').replace('Review code', 'x'.repeat(skillLimits.frontmatterBytes)), true), { code: 'skill-too-large' })
})

test('Embedded core without a user directory has no implicit skill reads, writes or migration', async t => {
  const { db, skills } = await fixture(t, true)
  assert.equal(skills.configured, false)
  assert.deepEqual(await skills.list(), [])
  assert.deepEqual(await skills.snapshot(signal()), [])
  await assert.rejects(skills.install(source('test')), { code: 'skill-unavailable' })
  assert.equal(await db.read(reader => reader.get("SELECT name FROM sqlite_schema WHERE name='harness_disabled_skills'")), undefined)
})

test('Skill declarations respect the Run snapshot, tool capacity and existing environment names', () => {
  const doc = parseSkill(source('review'), true)
  const input = (tools, writable) => ({ schemaVersion: 3, skills: prepareRunSkills(undefined, [doc], tools, true, writable) })
  const names = value => skillTools(value).map(tool => tool.name)
  const legacy = { schemaVersion: 3, skills: { version: 1, catalog: [{ name: doc.name, digest: doc.digest, description: doc.description }] } }
  assert.deepEqual(names(legacy), ['read_skill'])
  assert.deepEqual(names(input([], false)), ['read_skill'])
  const collisions = [{ name: 'create_skill' }, { name: 'update_skill' }]
  assert.deepEqual(names(input(collisions, true)), ['read_skill'])
  assert.deepEqual(names(input([{ name: 'read_skill' }], true)), ['create_skill'])
  const environment = Array.from({ length: 255 }, (_, i) => ({ name: 'tool' + i }))
  assert.deepEqual(names(input(environment, true)), ['read_skill'])
  assert.deepEqual(names(input([...environment, { name: 'last' }], true)), [])
  assert.throws(() => withSkillTools(collisions, input([], true)), { code: 'skill-conflict' })
})

test('Pending Skill writes never replay and cannot change a renamed or newly disabled target', async t => {
  const { skills } = await fixture(t)
  const before = await skills.install(source('review'))
  const docs = await skills.snapshot(signal())
  const input = { schemaVersion: 3, skills: prepareRunSkills(undefined, docs, [], true, true) }
  const call = (name, args, resuming = false) => executeSkillTool(input, docs, skills, { name, arguments: args }, resuming, signal())
  const edit = { source: source('review', 'replacement'), expectedDigest: before.digest }
  assert.throws(() => call('create_skill', { source: source('unexpected') }, true), { category: 'tool-unavailable' })
  assert.throws(() => call('update_skill', edit, true), { category: 'tool-unavailable' })
  assert.deepEqual(await skills.list(), [before])
  const renamed = call('update_skill', { ...edit, source: source('other') })
  assert.equal((await renamed.result).result.error.code, 'skill-conflict')
  await renamed.done
  await skills.setEnabled('review', false, before.digest)
  const disabled = call('update_skill', edit)
  assert.equal((await disabled.result).result.error.code, 'skill-conflict')
  await disabled.done
  assert.deepEqual(await skills.list(), [{ ...before, enabled: false }])
})

test('Agent Skill writes wait for actual exit on cancellation and report failed cleanup through done', async () => {
  const input = { schemaVersion: 3, skills: prepareRunSkills(undefined, [], [], true, true) }
  const request = { name: 'create_skill', arguments: { source: source('new') } }
  const release = deferred()
  let aborted = false, closed = false
  const call = executeSkillTool(input, [], { configured: true, async install(_source, _digest, signal) {
    signal.addEventListener('abort', () => { aborted = true })
    await release.promise
    throw skillError('skill-cancelled')
  } }, request, false, signal())
  call.cancel('user-requested')
  const done = call.done.then(() => { closed = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(aborted, true)
  assert.equal(closed, false)
  release.resolve()
  await assert.rejects(call.result, { category: 'tool-cancelled' })
  await done
  const error = Object.assign(skillError('skill-unavailable'), { cleanupFailed: true })
  const failed = executeSkillTool(input, [], { configured: true, async install() { throw error } }, request, false, signal())
  await Promise.all([assert.rejects(failed.result, error), assert.rejects(failed.done, error)])
})

test('Global preferences persist across restarts, updates require the current digest and old snapshots remain unchanged', async t => {
  const { skills, directory, open, close, db } = await fixture(t)
  assert.equal(skills.configured, true)
  assert.deepEqual(await skills.snapshot(signal()), [])
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' })
  const initial = source('review')
  const [installed, duplicate] = await Promise.allSettled([skills.install(initial), skills.install(initial)])
  assert.equal(installed.status, 'fulfilled')
  assert.equal(duplicate.reason.code, 'skill-conflict')
  const before = installed.value
  const old = await skills.snapshot(signal())
  assert.deepEqual(await skills.list(), [{ name: 'review', description: 'Review code', digest: digest(initial), enabled: true }])
  assert.deepEqual(old, [{ ...before, source: initial, instructions: 'Review the changes.' }])
  await assert.rejects(skills.install(source('another'), before.digest), { code: 'skill-conflict' })
  await assert.rejects(fs.stat(join(directory, 'another')), { code: 'ENOENT' })
  await skills.setEnabled('review', false, before.digest)
  assert.deepEqual(await db.read(reader => reader.all('SELECT * FROM harness_disabled_skills').map(row => ({ ...row }))), [{ name: 'review' }])
  await close()
  await assert.rejects(skills.list(), { code: 'skill-unavailable' })
  const reopened = await open()
  assert.deepEqual(await reopened.snapshot(signal()), [])
  assert.deepEqual(await reopened.snapshot(signal(), true), [{ ...old[0], enabled: false }])
  const after = await reopened.install(source('review', 'new instructions'), before.digest)
  assert.equal(after.enabled, false)
  assert.notEqual(after.digest, before.digest)
  assert.equal((await reopened.get('review')).instructions, 'new instructions')
  assert.equal(old[0].source, initial)
  await assert.rejects(reopened.install(initial, before.digest), { code: 'skill-conflict' })
  await assert.rejects(reopened.setEnabled('review', true, before.digest), { code: 'skill-conflict' })
  await assert.rejects(reopened.remove('review', before.digest), { code: 'skill-conflict' })
  await reopened.setEnabled('review', true, after.digest)
  assert.equal((await reopened.snapshot(signal()))[0].digest, after.digest)
  await fs.writeFile(join(directory, 'review', 'notes.md'), 'keep')
  await reopened.setEnabled('review', false, after.digest)
  await reopened.remove('review', after.digest)
  assert.equal(await fs.readFile(join(directory, 'review', 'notes.md'), 'utf8'), 'keep')
  await assert.rejects(reopened.get('review'), { code: 'skill-missing' })
  assert.equal((await reopened.install(initial)).enabled, true)
})

test('Manual discovery skips malformed files, invalid UTF-8, aliases and oversized content without following links', async t => {
  const { base, directory, write, skills } = await fixture(t)
  await write('z', source('z'))
  await write('a', source('a'))
  await write('broken', 'bad')
  await write('wrong', source('other'))
  await write('binary', Buffer.from([0xff]))
  await write('long', source('long', 'a'.repeat(skillLimits.bytes)))
  await write('hard', source('hard'))
  await fs.link(join(directory, 'hard', 'SKILL.md'), join(base, 'alias'))
  const outside = join(base, 'outside')
  await fs.mkdir(outside)
  await fs.writeFile(join(outside, 'SKILL.md'), source('linked'))
  await fs.symlink(outside, join(directory, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(skills.install(source('linked')), { code: 'skill-invalid' })
  await assert.rejects(skills.get('linked'), { code: 'skill-invalid' })
  await assert.rejects(skills.remove('linked', digest(source('linked'))), { code: 'skill-invalid' })
  if (process.platform !== 'win32') {
    await fs.mkdir(join(directory, 'file-link'))
    await fs.symlink(join(outside, 'SKILL.md'), join(directory, 'file-link', 'SKILL.md'))
    await assert.rejects(skills.get('file-link'), { code: 'skill-invalid' })
  }
  for (const invalid of ['wrong', 'binary', '../outside', 'hard', 'broken']) await assert.rejects(skills.get(invalid), { code: 'skill-invalid' })
  await assert.rejects(skills.get('long'), { code: 'skill-too-large' })
  await assert.rejects(skills.install(source('broken')), { code: 'skill-conflict' })
  assert.deepEqual((await skills.list()).map(item => item.name), ['a', 'z'])
  await write('a', source('a', 'revised'))
  assert.equal((await skills.snapshot(signal()))[0].instructions, 'revised')
  assert.equal(await fs.readFile(join(outside, 'SKILL.md'), 'utf8'), source('linked'))
})

test('Cancellation, queued work and Nya disposal wait for actual handle closure', async t => {
  const { skills, write, close } = await fixture(t)
  await write('review', source('review'))
  const opened = deferred(), release = deferred(), original = fs.open
  fs.open = async (...args) => {
    const file = await original(...args)
    const finish = file.close.bind(file)
    file.close = async () => { opened.resolve(); await release.promise; await finish() }
    return file
  }
  syncBuiltinESMExports()
  try {
    const controller = new AbortController()
    let settled = false
    const task = skills.snapshot(controller.signal).finally(() => { settled = true })
    await opened.promise
    const queued = skills.list()
    controller.abort()
    let closed = false
    const disposing = close().then(() => { closed = true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(closed, false)
    assert.equal(settled, false)
    release.resolve()
    await assert.rejects(task, { code: 'skill-cancelled' })
    await assert.rejects(queued, { code: 'skill-cancelled' })
    await disposing
  } finally { release.resolve(); fs.open = original; syncBuiltinESMExports() }
})

test('Failed handle cleanup stops directory admission and propagates through Nya disposal', async t => {
  const { skills, write, close } = await fixture(t)
  await write('review', source('review'))
  const original = fs.open
  fs.open = async (...args) => {
    const file = await original(...args)
    const finish = file.close.bind(file)
    file.close = async () => { await finish(); throw new Error('private file handle detail') }
    return file
  }
  syncBuiltinESMExports()
  try {
    await assert.rejects(skills.get('review'), { code: 'skill-unavailable', message: 'skill-unavailable' })
  } finally { fs.open = original; syncBuiltinESMExports() }
  await assert.rejects(skills.list(), { code: 'skill-unavailable' })
  await assert.rejects(close())
})

test('A cancelled update closes and removes its staging file without replacing the active version', async t => {
  const { skills, directory } = await fixture(t)
  const previous = await skills.install(source('review'))
  const staging = deferred(), release = deferred(), original = fs.open
  fs.open = async (...args) => {
    const handle = await original(...args)
    if (args[1] === 'wx') {
      const finish = handle.close.bind(handle)
      handle.close = async () => { staging.resolve(); await release.promise; await finish() }
    }
    return handle
  }
  syncBuiltinESMExports()
  try {
    const controller = new AbortController()
    const update = skills.install(source('review', 'replacement'), previous.digest, controller.signal)
    await staging.promise
    controller.abort()
    release.resolve()
    await assert.rejects(update, { code: 'skill-cancelled' })
  } finally { release.resolve(); fs.open = original; syncBuiltinESMExports() }
  assert.deepEqual(await fs.readdir(join(directory, 'review')), ['SKILL.md'])
  assert.deepEqual(await skills.list(), [previous])
})

test('recovery resolves only pinned revisions and a missing directory cannot invalidate previously observed work', async t => {
  const { skills, directory, close, open } = await fixture(t)
  await skills.install(source('original'))
  const changed = await skills.install(source('changed'))
  const disabled = await skills.install(source('disabled'))
  const refs = await skills.list()
  await skills.install(source('changed', 'different content'), changed.digest)
  await skills.setEnabled('disabled', false, disabled.digest)
  await skills.install(source('later'))
  await close()
  const next = await open()
  assert.deepEqual((await next.restore(refs, signal())).map(item => item.name), ['original'])
  await fs.rename(directory, directory + '-away')
  await fs.writeFile(directory, 'unavailable')
  assert.deepEqual(await next.restore(refs, signal()), [])
  await assert.rejects(next.restore(refs, AbortSignal.abort()), { code: 'skill-cancelled' })
})
