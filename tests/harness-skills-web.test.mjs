import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSkillPicker, setupSkillsSettings, skillQuery } from '../packages/app-harness/dist/web/skills-client.js'
import { messageFor } from '../packages/app-harness/dist/web/client-errors.js'
import { toolTrace } from '../packages/app-harness/dist/web/tool-trace.js'
import { summarizeToolRequest } from '../packages/app-harness/dist/web/tool-call-view.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const review = { name: 'review', description: '审查当前变更', enabled: true, digest: 'a'.repeat(64) }
const source = '---\nname: review\ndescription: 审查当前变更\n---\n\n检查回归。'

// Only the settings panel and composer methods used by the Skill views.
function fixture(t) {
  const previous = globalThis.document
  function createElement(tag) {
    return Object.assign(new EventTarget(), {
      tag, value: '', textContent: '', children: [], attributes: {}, dataset: {},
      setAttribute(key, value) { this.attributes[key] = value },
      removeAttribute(key) { delete this.attributes[key] },
      append(...nodes) { this.children.push(...nodes) },
      before(node) { this.picker = node },
      replaceChildren(...nodes) { this.children = nodes },
      setRangeText(value, start, end) {
        this.value = this.value.slice(0, start) + value + this.value.slice(end)
        this.selectionStart = this.selectionEnd = start + value.length
      },
      focus() {}, scrollIntoView() {},
      change(value, caret = value.length) {
        this.value = value; this.selectionStart = this.selectionEnd = caret
        this.dispatchEvent(new Event('input'))
      },
      click() { assert.ok(!this.disabled); this.dispatchEvent(new Event('click')) },
    })
  }
  globalThis.document = { createElement }
  t.after(() => { if (previous === undefined) delete globalThis.document; else globalThis.document = previous })
  const panel = createElement('section')
  const flatten = node => [node, ...node.children.flatMap(flatten)]
  const find = (tag, text) => flatten(panel).find(node => node.tag === tag && (!text || node.textContent === text))
  const click = label => find('button', label).click()
  const submit = () => find('form').dispatchEvent(new Event('submit'))
  return { panel, find, click, submit, input: createElement('textarea') }
}

test('global Skill management imports text, previews, confirms updates and removal, and guards drafts and revisions', async t => {
  const { panel, find, click, submit } = fixture(t), calls = []
  const updated = { ...review, digest: 'b'.repeat(64) }
  const view = setupSkillsSettings(async (path, body) => {
    calls.push([path, body])
    if (path === '/skills' && !body) return { skills: [] }
    if (path === '/skills') return { skill: body.expectedDigest ? updated : review }
    if (path === '/skills/review') return { skill: { ...review, source } }
    if (path.endsWith('/enabled')) return { skill: { ...updated, enabled: body.enabled } }
    if (path.endsWith('/remove')) return { removed: true }
    throw new Error('unexpected path')
  }, messageFor, panel)
  t.after(() => view.dispose())
  await view.refresh()
  click('导入 Skill')
  const input = find('textarea')
  input.change(source)
  assert.equal(view.canLeave(), false)
  await view.refresh()
  assert.equal(calls.length, 1, 'switching settings while editing retains the draft')
  submit(); await tick()
  assert.deepEqual(calls.at(-1), ['/skills', { source }])
  assert.equal(view.canLeave(), true)
  click('查看 / 更新'); await tick()
  assert.equal(input.value, source)
  assert.equal(view.canLeave(), true)
  const next = source + '补全测试。'
  const file = find('input')
  file.files = [new File([next], 'SKILL.md')]
  file.dispatchEvent(new Event('change')); await tick()
  assert.equal(input.value, next)
  submit()
  assert.equal(calls.length, 3)
  input.change(next + '再检查。')
  submit()
  assert.equal(calls.length, 3, 'changing the source invalidates the confirmation')
  submit(); await tick()
  assert.deepEqual(calls.at(-1), ['/skills', { source: next + '再检查。', expectedDigest: review.digest }])
  click('停用'); await tick()
  assert.deepEqual(calls.at(-1), ['/skills/review/enabled', { enabled: false, expectedDigest: updated.digest }])
  assert.ok(find('button', '启用'))
  click('删除'); click('取消')
  assert.equal(calls.length, 5)
  click('删除'); click('确认删除'); await tick()
  assert.deepEqual(calls.at(-1), ['/skills/review/remove', { expectedDigest: updated.digest }])
  assert.equal(find('button', '删除'), undefined)
})

test('management reports conflicts without losing the draft and disposal waits for a submitted write', async t => {
  const { panel, find, click, submit } = fixture(t)
  const pending = Promise.withResolvers()
  let attempt = 0, signal
  const view = setupSkillsSettings(async (_, body, cancellation) => {
    if (!body) return { skills: [] }
    if (!attempt++) throw Object.assign(new Error(), { status: 409, code: 'skill-conflict' })
    signal = cancellation
    return pending.promise
  }, messageFor, panel)
  await view.refresh()
  click('导入 Skill'); find('textarea').change(source)
  submit(); await tick()
  assert.equal(find('textarea').value, source)
  assert.ok(find('p', messageFor(Object.assign(new Error(), { status: 409, code: 'skill-conflict' }))))
  submit(); await tick()
  let closed = false
  const done = view.dispose().then(() => { closed = true })
  await tick()
  assert.equal(signal.aborted, false)
  assert.equal(closed, false)
  pending.resolve({ skill: review })
  await done
})

test('import preserves the BOM and CRLF of an untouched UTF-8 file', async t => {
  const { panel, find, click, submit } = fixture(t)
  const original = '\ufeff' + source.replaceAll('\n', '\r\n')
  let imported
  const view = setupSkillsSettings(async (_, body) => {
    if (!body) return { skills: [] }
    imported = body.source
    return { skill: review }
  }, messageFor, panel)
  t.after(() => view.dispose())
  await view.refresh()
  click('导入 Skill')
  const file = find('input')
  file.files = [new File([original], 'SKILL.md')]
  file.dispatchEvent(new Event('change')); await tick()
  const input = find('textarea')
  input.value = input.value.replaceAll('\r\n', '\n')
  submit(); await tick()
  assert.equal(imported, original)
})

test('slash selection filters enabled entries, preserves message text and emits a normal draft edit', async t => {
  const { input } = fixture(t)
  const available = { ...review, name: 'explain', description: '解释代码' }
  let requests = 0, draft
  const picker = createSkillPicker(async path => {
    requests++
    assert.equal(path, '/skills')
    return { skills: [review, { ...review, name: 'disabled', enabled: false }, available] }
  }, input)
  t.after(() => picker.dispose())
  input.addEventListener('input', () => { draft = input.value })
  const key = (key, isComposing = false) => picker.keydown({ key, isComposing, preventDefault() {} })
  for (const invalid of ['/tmp/code', 'x /review', 'abc\n/review', ' /review']) assert.equal(skillQuery(invalid, invalid.length), undefined)
  input.change('/'); await tick()
  assert.equal(input.picker.children[0].children.length, 2)
  assert.equal(key('Enter', true), false)
  assert.equal(key('ArrowDown'), true)
  assert.equal(key('Enter'), true)
  assert.equal(draft, '/explain ')
  assert.ok(input.picker.hidden)
  input.change('/'); await tick()
  input.change('/审查 这一轮', 3)
  assert.equal(requests, 2, 'one fetch per popup, filtered locally')
  const matches = input.picker.children[0].children
  assert.equal(matches.length, 1)
  matches[0].click()
  assert.equal(draft, '/review 这一轮')
  assert.equal(input.selectionStart, '/review '.length)
})

test('escape and pane disposal cancel pending lists and discard late responses', async t => {
  const { input } = fixture(t)
  const requests = []
  const picker = createSkillPicker((_, __, signal) => {
    const pending = Promise.withResolvers()
    requests.push({ signal, ...pending })
    return pending.promise
  }, input)
  input.change('/r')
  assert.equal(picker.keydown({ key: 'Escape', preventDefault() {} }), true)
  assert.ok(requests[0].signal.aborted)
  input.change('/')
  requests[0].resolve({ skills: [review] }); await tick()
  assert.equal(input.picker.children[0].children.length, 0)
  picker.dispose()
  assert.ok(requests[1].signal.aborted)
  requests[1].resolve({ skills: [review] }); await tick()
  assert.ok(input.picker.hidden)
  input.change('/r')
  assert.equal(requests.length, 2)
})

test('the native trace shows which Skill was requested and preserves unrelated provider results', () => {
  const request = { name: 'read_skill', requestId: 'read', arguments: '{"name":"review"}' }
  const trace = (result, environmentTool) => {
    const [call] = toolTrace({ status: 'completed' }, [
      { kind: 'tool-started', name: request.name, requestId: 'read', arguments: { name: 'review' }, environmentTool },
      { kind: 'tool-observed', name: request.name, requestId: 'read', result },
    ])
    return summarizeToolRequest(request, call)
  }
  const read = trace({ name: 'review', instructions: 'Very long instructions' })
  assert.equal(read.preview, '/review')
  assert.ok(read.success)
  const missing = { error: { code: 'skill-version-unavailable' } }
  assert.ok(trace(missing).attention)
  const other = trace(missing, { environmentId: 'custom', toolId: 'third-party.read', version: '1' })
  assert.equal(other.preview, '工具请求')
  assert.ok(other.success)
})

test('skill writes show the saved name or the failure without reinterpreting environment tools', () => {
  for (const name of ['create_skill', 'update_skill']) {
    const args = name === 'create_skill' ? { source } : { source, expectedDigest: review.digest }
    const trace = (result, environmentTool) => {
      const [call] = toolTrace({ status: 'completed' }, [
        { kind: 'tool-started', name, requestId: 'write', arguments: args, environmentTool },
        { kind: 'tool-observed', name, requestId: 'write', result },
      ])
      return summarizeToolRequest({ name, requestId: 'write', arguments: JSON.stringify(args) }, call)
    }
    const saved = { name: 'review', digest: 'b'.repeat(64), enabled: true }
    assert.equal(trace(saved).preview, '/review')
    assert.ok(trace(saved).success)
    const conflict = { error: { code: 'skill-conflict', message: 'Version conflict' } }
    const failed = trace(conflict)
    assert.equal(failed.success, false)
    assert.equal(failed.shortReason, 'skill-conflict：Version conflict')
    const environment = { environmentId: 'custom', toolId: name, version: '1' }
    assert.equal(trace(saved, environment).preview, '工具请求')
    assert.ok(trace(conflict, environment).success)
  }
})

test('an old server closes the picker without intercepting Enter and settings reads can be cancelled', async t => {
  const { input, panel } = fixture(t)
  const picker = createSkillPicker(async () => { throw Object.assign(new Error(), { status: 404 }) }, input)
  input.change('/tmp'); await tick()
  assert.equal(picker.keydown({ key: 'Enter' }), false)
  assert.equal(input.value, '/tmp')
  picker.dispose()
  let readSignal
  const view = setupSkillsSettings((_, __, signal) => {
    readSignal = signal
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  }, messageFor, panel)
  const pending = view.refresh()
  await tick()
  assert.ok(view.canLeave())
  await view.dispose()
  assert.ok(readSignal.aborted)
  await pending
})
