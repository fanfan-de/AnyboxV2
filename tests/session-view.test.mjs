import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSessionPanel } from '../packages/app-harness/dist/web/session-view.js'
import { conversationTree } from '../packages/app-harness/dist/web/conversation-tree.js'
import { createConversationTreeView } from '../packages/app-harness/dist/web/conversation-tree-view.js'
import { mapResourceIds, scopedId } from '../packages/app-harness/dist/web/harness-client.js'
import { renderMarkdown } from '../packages/app-harness/dist/web/markdown.js'
import { createSessionPanel as createPersonalSessionPanel } from '../packages/app-personal-agent/dist/web/session-view.js'
import { createTrajectoryView } from '../packages/app-harness/dist/web/trajectory-view.js'
import { createTrajectoryView as createPersonalTrajectoryView } from '../packages/app-personal-agent/dist/web/trajectory-view.js'

// A local DOM surface keeps these tests about panel behavior without a browser dependency.
function documentFixture() {
  const document = { activeElement: undefined }
  const attributeName = name => name.replace(/-([a-z])/g, (_, value) => value.toUpperCase())
  const simpleMatch = (node, selector) => {
    if (!node.tagName) return false
    const tag = selector.match(/^[\w-]+/)
    if (tag && node.tagName !== tag[0].toLowerCase()) return false
    for (const match of selector.matchAll(/([.#])([\w-]+)|\[([^\]=]+)(?:=["']?([^\]"']*)["']?)?\]/g)) {
      if (match[1] === '.' && !node.classList.contains(match[2])) return false
      if (match[1] === '#' && node.id !== match[2]) return false
      if (match[3]) {
        const value = node.getAttribute(match[3])
        if (value === null || (match[4] !== undefined && value !== match[4])) return false
      }
    }
    return true
  }
  const match = (node, selector) => selector.split(',').some(part => {
    const tokens = part.trim().replace(/\s*>\s*/g, ' > ').split(/\s+/)
    const matchesAt = (current, index) => {
      if (!current || !simpleMatch(current, tokens[index])) return false
      if (index === 0) return true
      if (tokens[index - 1] === '>') return matchesAt(current.parentElement, index - 2)
      for (let parent = current.parentElement; parent; parent = parent.parentElement) if (matchesAt(parent, index - 1)) return true
      return false
    }
    return matchesAt(node, tokens.length - 1)
  })
  const createElement = tagName => {
    let ownText = '', ownWidth = 640, ownHeight = 400, ownScrollHeight = 1800
    const node = {
      ownerDocument: document, tagName: tagName.toLowerCase(), className: '', dataset: {}, children: [], parentElement: undefined,
      attributes: {}, listeners: new Map(), style: { setProperty() {} }, scrollTop: 0, value: '', hidden: false, inert: false, disabled: false, open: false,
      classList: {
        toggle(name, force) { const values = new Set(node.className.split(/\s+/).filter(Boolean)); if (force ?? !values.has(name)) values.add(name); else values.delete(name); node.className = [...values].join(' ') },
        contains(name) { return node.className.split(/\s+/).includes(name) },
        add(...names) { for (const name of names) this.toggle(name, true) },
        remove(...names) { for (const name of names) this.toggle(name, false) },
      },
      setAttribute(name, value) {
        value = String(value); this.attributes[name] = value
        if (name === 'class') this.className = value
        if (name === 'id') this.id = value
        if (name.startsWith('data-')) this.dataset[attributeName(name.slice(5))] = value
        if (name === 'hidden') this.hidden = true
        if (name === 'inert') this.inert = true
      },
      getAttribute(name) {
        if (name.startsWith('data-')) return this.dataset[attributeName(name.slice(5))] ?? null
        if (name === 'class') return this.className || null
        if (name === 'id') return this.id ?? null
        return this.attributes[name] ?? null
      },
      removeAttribute(name) { delete this.attributes[name]; if (name === 'hidden') this.hidden = false; if (name === 'inert') this.inert = false },
      append(...children) { for (let child of children) { if (typeof child === 'string') child = document.createTextNode(child); child.remove(); child.parentElement = this; this.children.push(child) } },
      prepend(child) { this.insertBefore(child, this.firstChild) },
      insertBefore(child, target) { child.remove(); const index = this.children.indexOf(target); child.parentElement = this; if (index < 0) this.children.push(child); else this.children.splice(index, 0, child) },
      replaceChildren(...children) { for (const child of [...this.children]) child.remove(); ownText = ''; this.append(...children) },
      remove() { if (this.parentElement) { if (this.contains(document.activeElement)) document.activeElement = document.body; this.parentElement.children = this.parentElement.children.filter(child => child !== this) } this.parentElement = undefined },
      contains(child) { return child === this || this.children.some(node => node.contains(child)) },
      closest(selector) { return match(this, selector) ? this : this.parentElement?.closest(selector) },
      querySelectorAll(selector) { return this.children.flatMap(child => [...(match(child, selector) ? [child] : []), ...child.querySelectorAll(selector)]) },
      querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null },
      addEventListener(type, callback, options) { const list = this.listeners.get(type) ?? []; list.push({ callback, signal: options?.signal, capture: Boolean(options?.capture) }); this.listeners.set(type, list) },
      dispatch(type, extra = {}) {
        let stopped = false
        const event = { type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() { stopped = true }, ...extra }
        const path = []
        for (let current = this; current; current = current.parentElement) path.push(current)
        for (const capture of [true, false]) for (const current of path.reverse()) {
          if (stopped) break
          for (const listener of current.listeners.get(type) ?? []) if (listener.capture === capture && !listener.signal?.aborted) listener.callback(event)
        }
        return event
      },
      dispatchEvent(event) { this.dispatch(event.type, { key: event.key }); return true },
      click() { if (!this.disabled) this.dispatch('click') },
      focus() { document.activeElement = this },
      getBoundingClientRect() { const top = node.offsetTop; return { top, left: 0, right: node.clientWidth, bottom: top + node.clientHeight, width: node.clientWidth, height: node.clientHeight } },
    }
    const visible = () => { for (let current = node; current; current = current.parentElement) if (current.hidden) return false; return true }
    Object.defineProperties(node, {
      firstChild: { get: () => node.children[0] ?? null },
      firstElementChild: { get: () => node.children.find(child => child.tagName !== '#text') ?? null },
      childNodes: { get: () => node.children },
      nextSibling: { get: () => node.parentElement?.children[node.parentElement.children.indexOf(node) + 1] ?? null },
      nextElementSibling: { get: () => node.parentElement?.children.slice(node.parentElement.children.indexOf(node) + 1).find(child => child.tagName !== '#text') ?? null },
      isConnected: { get: () => node === document.body || Boolean(node.parentElement?.isConnected) },
      clientWidth: { get: () => visible() ? ownWidth : 0, set(value) { ownWidth = value } },
      clientHeight: { get: () => visible() ? ownHeight : 0, set(value) { ownHeight = value } },
      scrollHeight: { get: () => visible() ? node.measureScroll?.() ?? ownScrollHeight : 0, set(value) { ownScrollHeight = value } },
      offsetTop: { get: () => (node.parentElement?.children.indexOf(node) ?? 0) * 96 },
      textContent: { get: () => ownText + node.children.map(child => child.textContent).join(''), set(value) { ownText = String(value); for (const child of node.children) child.parentElement = undefined; node.children = [] } },
      innerHTML: { set(value) {
        node.replaceChildren()
        const stack = [node], voidTags = new Set(['input', 'img', 'br', 'hr', 'meta', 'link'])
        for (const token of value.matchAll(/<\/?[^>]+>|[^<]+/g)) {
          const text = token[0]
          if (text.startsWith('</')) { if (stack.length > 1) stack.pop(); continue }
          if (text.startsWith('<')) {
            const tag = text.match(/^<([\w-]+)/)?.[1]; if (!tag) continue
            const child = createElement(tag)
            const attributes = text.slice(tag.length + 1, -1)
            for (const attr of attributes.matchAll(/([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) child.setAttribute(attr[1], attr[2] ?? attr[3] ?? attr[4] ?? '')
            stack.at(-1).append(child)
            if (!voidTags.has(tag) && !text.endsWith('/>')) stack.push(child)
          } else if (text.trim()) stack.at(-1).append(document.createTextNode(text))
        }
      } },
    })
    return node
  }
  document.createElement = createElement
  document.createTextNode = text => { const node = createElement('#text'); node.textContent = text; return node }
  document.body = createElement('body')
  return document
}

function markdownFixture(t, source, citations = []) {
  const previous = globalThis.document
  globalThis.document = documentFixture()
  t.after(() => { if (previous === undefined) delete globalThis.document; else globalThis.document = previous })
  return renderMarkdown(source, citations)
}

const run = (id, status = 'completed', parentNodeId = null) => ({ id, sessionId: 'session', input: `Input ${id}`, status,
  history: { kind: 'tree', parentNodeId }, revision: 1, createdAt: id, ...(status === 'completed' ? { resultNodeId: `node-${id}`, output: `Answer ${id}` } : {}) })
const projection = (id, text, status = 'committed', viewRevision = 1) => ({ envelopeVersion: 1, viewSchemaVersion: 2,
  protocolId: 'chat-completions', sessionId: 'session', runId: id, viewRevision, status,
  exchanges: [{ id: 'exchange', blocks: [{ id: 'text', type: 'chat.content', text }] }] })
const traceAt = seconds => new Date(Date.UTC(2026, 9, 2, 1, 0, seconds)).toISOString()
const traceRun = (id, status = 'completed', extra = {}) => ({ ...run(id, status), createdAt: traceAt(0), updatedAt: traceAt(10),
  modelId: 'configuration', modelSnapshot: { remoteModelId: 'deepseek-chat', protocolId: 'chat-completions' },
  protocolBinding: { protocolId: 'chat-completions' }, ...extra })
const modelStarted = (id, seconds) => ({ kind: 'operation-started', operationId: id, operationKind: 'model', at: traceAt(seconds) })
const operationObserved = (id, seconds) => ({ kind: 'operation-observed', operationId: id, at: traceAt(seconds) })

function fixture(t, { runs = [run('first')], position = {}, initialScroll = { dialogue: 0 }, path, models, readHistory, personal = false, searchFiles, openFile } = {}) {
  const previous = globalThis.document, document = documentFixture(), calls = []
  globalThis.document = document
  const state = { session: { id: 'session', projectId: 'project', agentId: 'assistant', protocolId: 'chat-completions', historyMode: 'native-local-v1' },
    runs, position: { viewNodeId: 'node-first', ...position }, path: (path ?? [{ id: 'node-first', parentId: null, input: 'Thread input', output: 'Thread answer', sourceRunId: 'first' }]).map(node => ({ sessionId: 'session', parentId: null, ...node })),
    children: [], moreChildren: false, loading: false, busy: false, notice: '', draft: 'Unsent draft', images: [], files: [], events: new Map(), expanded: new Set(),
    views: new Map([['first', projection('first', 'Thread answer')]]), ...(personal ? { continuous: true } : {}) }
  let panel
  const changed = () => panel?.render()
  const controller = {
    readHistory, searchFiles, fileMessage: error => error.message,
    snapshot: () => ({ ...state, run: state.runs.find(item => item.id === state.position.focusedRunId) }),
    setViewMode(mode) { calls.push(['mode', mode]); state.position = { ...state.position, viewMode: mode }; changed() },
    navigate(id, ...draft) { calls.push(['navigate', id, ...draft]); state.position = { viewNodeId: id, viewMode: 'dialogue' }; changed(); return Promise.resolve() },
    regenerate(node) { calls.push(['regenerate', node]); return Promise.resolve() },
    focusRun(id) { calls.push(['focus', id]); state.position = { ...state.position, focusedRunId: id, follow: undefined }; state.expanded.add(id); changed() },
    toggleTrace(id) { calls.push(['trace', id]); if (state.expanded.has(id)) state.expanded.delete(id); else state.expanded.add(id); changed() },
    setTraceViewport(ids) { calls.push(['viewport', ids]) }, setTraceSearch(query) { calls.push(['search', query]); changed() }, retryTrace(id) { calls.push(['retry', id]) },
    cancel(id) { calls.push(['cancel', id]); return Promise.resolve() },
    setDraft(value) { state.draft = value; changed() }, setFiles(value) { state.files = value; changed() },
    selectTarget(target) { calls.push(['target', target]) },
    inboxAction(action) { calls.push(['inbox', action]); return Promise.resolve(true) },
    submit(...args) { calls.push(['submit', ...args]); return Promise.resolve() }, moreChildren() { return Promise.resolve() },
    morePath() { calls.push(['morePath']); return Promise.resolve() },
    answerQuestion(value) { calls.push(['answer', value]); return Promise.resolve() },
    setModel(id) { calls.push(['model', id]); state.session.modelId = id; state.busy = true; changed(); return Promise.resolve() },
    refreshDefaultModel() { calls.push(['read-default']); return Promise.resolve() },
    setDefaultModel(id) { calls.push(['default', id]); state.defaultModelId = id; changed(); return Promise.resolve() },
    compactContext() { calls.push(['compact']); return Promise.resolve() },
    cancelCompaction() { calls.push(['cancel-compaction']); return Promise.resolve() },
  }
  const mount = (scroll, id = 'session') => {
    const pane = { id, sessionId: 'session', projectId: 'project' }
    panel = personal ? createPersonalSessionPanel({ ...pane, continuous: true }, controller, () => {}, scroll, models)
      : createSessionPanel(pane, 'Project', controller, () => {}, () => {}, scroll, models, undefined, openFile)
    document.body.append(panel.element); panel.render()
    return panel
  }
  mount(initialScroll)
  t.after(() => { panel.dispose(); if (previous === undefined) delete globalThis.document; else globalThis.document = previous })
  const find = selector => { const found = panel.element.querySelector(selector); assert.ok(found, `missing ${selector}`); return found }
  return { panel, state, calls, document, find, mount, dialogue: () => find('[data-view-mode="dialogue"]'), history: () => find('[data-view-mode="runs"]') }
}

test('the Harness window drag region leaves the session title and close button interactive', t => {
  const { find } = fixture(t)
  const space = find('.pane-heading [data-window-drag-region]')
  assert.equal(space.textContent, '')
  assert.equal(space.querySelector('button'), null)
  const title = find('.pane-title strong')
  assert.equal(title.closest('[data-drag-session]').dataset.dragSession, 'session')
  assert.ok(!title.closest('[data-window-drag-region]'))
  assert.ok(!find('.pane-close').closest('[data-window-drag-region]'))
})

test('the earlier dialogue control preserves mounted turns and distinguishes a suffix from the full depth', t => {
  const f = fixture(t), turn = f.find('.protocol-turn')
  f.state.morePath = true
  f.panel.render()
  assert.equal(f.find('.branch-position').textContent, '最近 1 轮')
  const earlier = f.find('[data-more-path]')
  earlier.click(); earlier.click()
  assert.deepEqual(f.calls.filter(call => call[0] === 'morePath'), [['morePath']])
  f.state.path = [{ id: 'earlier', parentId: null, input: 'Earlier input', output: 'Earlier output', sourceRunId: null }, ...f.state.path]
  f.state.morePath = false
  f.panel.render()
  assert.equal(f.find('.branch-position').textContent, '第 2 轮')
  assert.equal(f.find('.transcript').querySelector('[data-more-path]'), null)
  assert.equal(f.find('.protocol-turn'), turn)
})

test('earlier answers replacing placeholders keep the current user message at the same offset', t => {
  const f = fixture(t, { runs: [run('before'), run('first', 'completed', 'node-before')], initialScroll: { dialogue: 200 },
    path: [{ id: 'node-first', parentId: 'node-before', input: 'Read here', sourceRunId: 'first' }] })
  const transcript = f.find('.transcript'), message = f.find('.message.user')
  f.state.path = [{ id: 'node-before', sessionId: 'session', parentId: null, input: 'Earlier', sourceRunId: 'before' }, ...f.state.path]
  f.panel.render()
  const anchor = transcript.querySelectorAll('.message.user')[1]
  f.document.elementFromPoint = () => anchor
  anchor.getBoundingClientRect = () => ({ top: (transcript.querySelector('[data-run-id="before"]') ? 530 : 220) - transcript.scrollTop })
  f.state.views.set('before', projection('before', 'An earlier response that has now arrived'))
  f.panel.render()
  assert.equal(transcript.scrollTop, 510)
  assert.equal(transcript.querySelectorAll('.message.user')[1], message)
  f.panel.render()
  assert.equal(transcript.scrollTop, 510)
  let offset = 510
  Object.defineProperty(transcript, 'scrollTop', { get: () => offset, set: top => { offset = Math.round(top) } })
  anchor.getBoundingClientRect = () => ({ top: 530 + 2.4 * f.find('[data-run-id="before"] .native-text').textContent.length - offset })
  for (let i = 0; i < 20; i++) {
    const prior = f.state.views.get('before').exchanges[0].blocks[0].text
    f.state.views.set('before', projection('before', prior + 'x', 'committed', 2 + i))
    f.panel.render()
  }
  assert.equal(transcript.scrollTop, 558, 'fractional heights do not accumulate a drift across 20 updates')
})

const pickerCatalog = () => ({ snapshot: () => ({ models: [
  { id: 'first', name: 'First', providerId: 'provider', available: true, parameters: { protocolId: 'chat-completions' } },
  { id: 'unknown-protocol', name: 'Unknown protocol', providerId: 'provider', available: true, parameters: { protocolId: 'missing' } },
  { id: 'other-protocol', name: 'Other protocol', providerId: 'provider', available: true, parameters: { protocolId: 'responses' } },
  { id: 'second', name: 'Second', providerId: 'provider', available: true, parameters: { protocolId: 'chat-completions' } },
], providers: [{ id: 'provider', name: 'Provider' }], loading: false }) })

test('Personal Agent Composer uses the reported default model without a model picker', t => {
  const f = fixture(t, { models: pickerCatalog(), personal: true })
  const composer = f.find('.composer'), send = f.find('.send-button'), hint = f.find('.composer-model-hint')
  assert.equal(composer.querySelector('.composer-model'), null)
  assert.ok(composer.querySelector('.context-usage-button'))
  assert.equal(send.disabled, true)
  assert.match(hint.textContent, /设置 → 常规/)

  f.state.session.modelId = 'other-protocol'
  f.panel.render()
  assert.equal(hint.hidden, true)
  assert.equal(send.disabled, false)
  composer.dispatch('submit')
  assert.deepEqual(f.calls.filter(call => ['submit', 'model', 'read-default', 'default'].includes(call[0])), [['submit']])
})

test('Composer single-click selects this Session and double-click sets a default through the same mounted option', t => {
  const f = fixture(t, { models: pickerCatalog() })
  const trigger = f.find('.composer-model'), option = f.find('[data-model-id="second"]')
  trigger.click()
  assert.deepEqual(f.calls, [['read-default']])
  option.dispatch('click', { detail: 1 })
  assert.deepEqual(f.calls.at(-1), ['model', 'second'])
  assert.equal(f.calls.some(call => call[0] === 'default'), false)
  assert.equal(trigger.getAttribute('aria-expanded'), 'true')
  assert.equal(f.find('[data-model-id="second"]'), option, 'selection rerenders preserve the double-click target')
  assert.equal(option.disabled, false, 'the second click can arrive while the selection is saving')
  option.dispatch('click', { detail: 2 }); option.dispatch('dblclick')
  assert.deepEqual(f.calls.filter(call => call[0] === 'model'), [['model', 'second']])
  assert.deepEqual(f.calls.at(-1), ['default', 'second'])
  assert.equal(option.querySelector('.model-picker-default').hidden, false)
  f.find('.model-picker-list').dispatch('keydown', { key: 'Escape' })
  assert.ok(f.document.activeElement === trigger, 'Escape restores focus even while the first selection is still saving')
})

test('Composer keyboard model selection skips unknown protocols and can set another supported protocol', t => {
  const f = fixture(t, { models: pickerCatalog() })
  f.find('.composer-model').dispatch('keydown', { key: 'ArrowDown' })
  const list = f.find('.model-picker-list')
  assert.equal(f.document.activeElement, list)
  assert.equal(f.find('[data-model-id="unknown-protocol"]').disabled, true)
  assert.equal(f.find('[data-model-id="other-protocol"]').disabled, false)
  list.dispatch('keydown', { key: 'ArrowDown' })
  assert.equal(list.getAttribute('aria-activedescendant'), f.find('[data-model-id="other-protocol"]').id)
  list.dispatch('keydown', { key: 'Enter', shiftKey: true })
  assert.deepEqual(f.calls.at(-1), ['default', 'other-protocol'])
  list.dispatch('keydown', { key: 'Escape' })
  assert.equal(f.find('.composer-model').getAttribute('aria-expanded'), 'false')
  assert.equal(f.document.activeElement, f.find('.composer-model'))
})

test('Composer model list closes on outside input, view changes and disposal', t => {
  const f = fixture(t, { models: pickerCatalog() }), trigger = f.find('.composer-model')
  trigger.click(); f.find('.message-input').dispatch('pointerdown')
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  trigger.click(); f.history().click()
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  f.dialogue().click(); trigger.click(); f.panel.dispose()
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  const callCount = f.calls.length
  trigger.click()
  assert.equal(f.calls.length, callCount)
})

test('composer context details open with hover, keyboard and touch and close with Escape or an outside click', t => {
  const f = fixture(t)
  const root = f.find('.context-usage'), button = f.find('.context-usage-button')
  root.dispatch('pointerenter')
  assert.equal(button.getAttribute('aria-expanded'), 'true')
  f.find('.message-input').dispatch('keydown', { key: 'Escape' })
  assert.equal(button.getAttribute('aria-expanded'), 'false', 'Escape dismisses hover details while input keeps focus')
  button.dispatch('focusin')
  assert.equal(button.getAttribute('aria-expanded'), 'true')
  f.find('.message-input').dispatch('pointerdown')
  assert.equal(button.getAttribute('aria-expanded'), 'false')
  button.click()
  root.dispatch('pointerleave')
  assert.equal(button.getAttribute('aria-expanded'), 'true', 'a tap pins the details')
  button.click()
  assert.equal(button.getAttribute('aria-expanded'), 'false')
  root.dispatch('pointerenter')
  f.history().click()
  assert.equal(button.getAttribute('aria-expanded'), 'false', 'hidden composers do not retain a fixed popup')
  f.panel.dispose()
  root.dispatch('pointerenter')
  assert.equal(button.getAttribute('aria-expanded'), 'false', 'disposed panels remove their listeners')
})

test('assistant Markdown renders CommonMark and GFM blocks with readable tables and copyable literal code', t => {
  const source = '# Heading\n\nA **bold** and *emphasis* with `inline` and ~~removed~~.\n\n> Quoted text\n\n1. First\n2. Second\n\n- [x] Done\n- [ ] Pending\n\n| Name | Value |\n| --- | --- |\n| Alpha | 42 |\n\n```ts\nconst answer = 42\n```'
  const content = markdownFixture(t, source)
  assert.equal(content.tagName, 'div')
  assert.ok(content.classList.contains('message-content')); assert.ok(content.classList.contains('markdown-content'))
  assert.equal(content.querySelector('h1').textContent, 'Heading')
  assert.equal(content.querySelector('strong').textContent, 'bold'); assert.equal(content.querySelector('em').textContent, 'emphasis')
  assert.equal(content.querySelector('del').textContent, 'removed'); assert.equal(content.querySelector('p code').textContent, 'inline')
  assert.equal(content.querySelector('blockquote').textContent, 'Quoted text')
  assert.deepEqual(content.querySelector('ol').querySelectorAll('li').map(item => item.textContent), ['First', 'Second'])
  const checkboxes = content.querySelector('ul').querySelectorAll('input')
  assert.equal(checkboxes.length, 2); assert.ok(checkboxes.every(checkbox => checkbox.disabled))
  assert.deepEqual(checkboxes.map(checkbox => checkbox.checked), [true, false])
  const table = content.querySelector('table')
  assert.equal(table.parentElement.classList.contains('markdown-table-container'), true)
  assert.equal(table.parentElement.tabIndex, 0)
  assert.deepEqual(table.querySelectorAll('th').map(cell => cell.textContent), ['Name', 'Value'])
  assert.deepEqual(table.querySelectorAll('td').map(cell => cell.textContent), ['Alpha', '42'])
  assert.equal(content.querySelector('pre code').textContent, 'const answer = 42')
  assert.equal(content.querySelector('.markdown-code-copy').getAttribute('aria-label'), '复制代码')
})

test('Markdown code copy preserves the original code without fences or button text', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator'), copied = []
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async value => { copied.push(value) } } } })
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'navigator', previous); else delete globalThis.navigator })
  const content = markdownFixture(t, '```sh\nprintf "<tag>\\n"\n```')
  content.querySelector('.markdown-code-copy').click()
  await Promise.resolve()
  assert.deepEqual(copied, ['printf "<tag>\\n"'])
})

test('Markdown displays HTML literally and never loads remote images or unsafe links', t => {
  const payload = '<script>attack()</script>\n\n<img src=x onerror="attack()">\n\n<svg onload="attack()"></svg>'
  const content = markdownFixture(t, `${payload}\n\n[unsafe](javascript:attack%281%29) [data](data:text/html;base64,c2NyaXB0) [account](https://secret:password@example.test/private) [relative](/private) [safe](https://example.test/page "Safe")\n\n![diagram](https://images.example.test/chart.png) ![leak](data:image/svg+xml;base64,c2NyaXB0)`)
  assert.ok(content.textContent.includes('<script>attack()</script>'))
  assert.ok(content.textContent.includes('<img src=x onerror="attack()">'))
  assert.ok(content.textContent.includes('<svg onload="attack()"></svg>'))
  assert.equal(content.querySelectorAll('img, script, svg, iframe, object, embed').length, 0)
  const links = content.querySelectorAll('a'), urls = links.map(link => link.href ?? link.getAttribute('href'))
  assert.deepEqual(urls, ['https://example.test/page', 'https://images.example.test/chart.png'])
  assert.equal(links[0].textContent, 'safe'); assert.equal(links[0].title, 'Safe')
  assert.match(links[1].textContent, /diagram/); assert.match(content.textContent, /leak/)
  assert.ok(links.every(link => link.target === '_blank' && /noopener/.test(link.rel) && /noreferrer/.test(link.rel)))
})

test('Markdown file buttons leave commands, external links, unsafe paths and code blocks alone', t => {
  const source = [
    '`psychedelic.html` `./demo.html` `libs/foo.js` `shanghai.html?psy=1#scene`',
    '[**查看** `report.html`](./docs/my%20report.html?mode=2) [读文档][note]',
    '[`site.html`](https://example.test/site.html) [`unsafe.html`](javascript:evil)',
    '`https://example.test/app.html` `node index.js` `../demo.html` `/tmp/demo.html` `foo().js` `x = y.js` `x.y` `me@site.js`',
    '[bad](%2e%2e/demo.html) [device](file:///tmp/demo.html) [bad](//host/demo.html)',
    '```\nexample.html\n```', '[note]: docs/README.md',
  ].join('\n\n')
  const content = markdownFixture(t, source)
  const buttons = content.querySelectorAll('button[data-project-file]')
  assert.deepEqual(buttons.map(button => button.dataset.projectFile),
    ['psychedelic.html', 'demo.html', 'libs/foo.js', 'shanghai.html', 'docs/my report.html', 'docs/README.md'])
  assert.deepEqual(buttons.filter(button => button.dataset.fileByName).map(button => button.dataset.projectFile), ['psychedelic.html', 'shanghai.html'])
  assert.deepEqual(buttons.filter(button => button.dataset.fileQuery).map(button => button.dataset.fileQuery), ['?psy=1#scene', '?mode=2'])
  assert.equal(buttons[4].querySelector('strong').textContent, '查看')
  assert.equal(content.querySelectorAll('button button, a button, button a').length, 0)
  assert.equal(content.querySelector('a').href, 'https://example.test/site.html')
})

test('conversation links open supported documents without embedding their content or loading an image', t => {
  const view = markdownFixture(t, '`plan.markdown` [手册](docs/guide.PDF) `chart.svg` ![本地图片](./sample.webp) [数据](a.json) ![越界](../bad.png) `file.bmp?url=x`')
  assert.deepEqual(view.querySelectorAll('button[data-project-file]').map(button => button.dataset.projectFile),
    ['plan.markdown', 'docs/guide.PDF', 'chart.svg', 'sample.webp', 'a.json'])
  assert.equal(view.querySelectorAll('img, iframe, svg, object, embed').length, 0)
})

test('chat file clicks open only the matching current project file and preserve HTML parameters separately', async t => {
  const requests = [], searched = []
  const f = fixture(t, { openFile: value => requests.push(value), searchFiles: async query => {
    searched.push(query)
    return { paths: ['examples/shanghai.html', 'shanghai.html.bak', 'docs/shanghai.html/notes.md'], incomplete: false }
  } })
  f.state.views.set('first', projection('first', '`shanghai.html?psy=1` [源码](libs/three.min.js) `./demo.html`', 'committed', 2))
  f.panel.render()
  assert.equal(searched.length, 0)
  f.find('[data-project-file="shanghai.html"] code').click()
  await Promise.resolve()
  f.find('[data-project-file="libs/three.min.js"]').click()
  f.find('[data-project-file="demo.html"]').click()
  assert.deepEqual(searched, ['shanghai.html'])
  assert.deepEqual(requests.map(request => [request.item.selection.path, request.query]),
    [['examples/shanghai.html', '?psy=1'], ['libs/three.min.js', undefined], ['demo.html', undefined]])
  for (const request of requests) {
    assert.equal(request.ref.sessionId, 'session'); assert.equal(request.ref.projectId, 'project')
    assert.equal(request.kind, 'current'); assert.equal(request.parentNodeId, 'node-first')
    assert.equal(request.item.selection.kind, 'project-file')
  }
})

test('ambiguous, missing and incomplete chat filename searches explain why no file was opened', async t => {
  let result
  const requests = []
  const f = fixture(t, { openFile: value => requests.push(value), searchFiles: async () => result })
  f.state.views.set('first', projection('first', '`demo.html`', 'committed', 2)); f.panel.render()
  const notice = f.find('.file-link-notice')
  for (const [paths, incomplete, expected] of [
    [['a/demo.html', 'b/demo.html'], false, /多个同名/],
    [['a/demo.html'], true, /未能搜索整个项目/],
    [['demo.html.bak'], false, /找不到/],
  ]) {
    result = { paths, incomplete }
    f.find('[data-project-file="demo.html"]').click()
    await Promise.resolve()
    assert.equal(notice.hidden, false); assert.match(notice.textContent, expected)
    notice.querySelector('button').click(); assert.equal(notice.hidden, true)
  }
  assert.equal(requests.length, 0)
})

test('a late filename lookup cannot override the next file, refocus a different pane or reopen a disposed view', async t => {
  const requests = [], pending = []
  const f = fixture(t, { openFile: value => requests.push(value), searchFiles: (_, signal) =>
    new Promise(resolve => pending.push({ signal, resolve })) })
  f.state.views.set('first', projection('first', '`demo.html` `./next.html`', 'committed', 2)); f.panel.render()
  const file = f.find('[data-project-file="demo.html"]')
  file.click(); file.click(); f.find('[data-project-file="next.html"]').click()
  file.click(); f.panel.deactivate()
  file.click(); f.history().click(); f.dialogue().click()
  file.click(); f.panel.dispose()
  assert.equal(pending.length, 4)
  for (const { signal, resolve } of pending) {
    assert.equal(signal.aborted, true)
    resolve({ paths: ['demo.html'], incomplete: false })
  }
  await Promise.resolve()
  assert.deepEqual(requests.map(request => request.item.selection.path), ['next.html'])
})

test('Markdown falls back to the complete literal source for too many nodes or oversized content', t => {
  // Many short paragraphs exceed the node budget while staying below the character limit.
  const source = 'a\n\n'.repeat(21_000)
  const content = markdownFixture(t, source)
  assert.equal(content.classList.contains('markdown-plain'), true)
  assert.equal(content.textContent, source); assert.equal(content.children.length, 0)
  const oversized = '**literal** '.repeat(100_000), large = renderMarkdown(oversized)
  assert.equal(large.classList.contains('markdown-plain'), true)
  assert.equal(large.textContent, oversized); assert.equal(large.children.length, 0)
})

test('Markdown citations beside entities, nested link labels and inline code never create nested anchors', t => {
  const source = 'Plain &amp; tail [**linked**](https://example.test/link) and `x & y` final.'
  const content = markdownFixture(t, source, [
    { start: source.indexOf('x & y'), end: source.indexOf('x & y') + 2, url: 'https://example.test/code' },
    { start: source.indexOf('linked'), end: source.indexOf('linked') + 3, url: 'https://example.test/link-source' },
    { start: source.indexOf('&amp;'), end: source.indexOf('&amp;') + 3, url: 'https://example.test/entity' },
    { start: source.indexOf('linked'), end: source.indexOf('linked') + 6, url: 'https://example.test/overlap' },
  ])
  const paragraph = content.querySelector('p'), link = paragraph.querySelectorAll('a').find(link => link.href === 'https://example.test/link'), code = paragraph.querySelector('code')
  assert.equal(paragraph.firstChild.textContent, 'Plain & tail ')
  assert.equal(paragraph.firstChild.nextSibling.textContent, '[3]', 'a decoded entity keeps the mark after its text node')
  assert.equal(link.querySelector('strong').textContent, 'linked')
  assert.equal(link.nextSibling.textContent, '[2]'); assert.equal(link.nextSibling.nextSibling.textContent, '[4]')
  assert.equal(code.textContent, 'x & y'); assert.equal(code.nextSibling.textContent, '[1]')
  assert.equal(content.querySelectorAll('sup').length, 4)
  assert.ok(content.querySelectorAll('a').every(link => link.querySelectorAll('a, sup').length === 0))
})

test('Markdown citations preserve source order for overlapping ranges and the original citation numbering', t => {
  const source = 'Alpha Bravo Charlie', content = markdownFixture(t, source, [
    { start: 0, end: 11, url: 'https://example.test/first' },
    { start: 0, end: 5, url: 'https://example.test/second' },
    { start: 6, end: 11, url: 'https://example.test/third' },
  ])
  assert.equal(content.querySelector('p').textContent, 'Alpha[2] Bravo[1][3] Charlie')
  assert.deepEqual(content.querySelectorAll('sup a').map(link => link.href), [
    'https://example.test/second', 'https://example.test/first', 'https://example.test/third',
  ])
})

test('streaming Markdown reparses an unfinished fence while preserving protocol turn and block identities', t => {
  const f = fixture(t, { runs: [run('first'), run('live', 'running', 'node-first')], position: { focusedRunId: 'live' } })
  f.state.views.set('live', projection('live', '```js\nconst partial = "x"', 'provisional')); f.panel.render()
  const turn = f.find('.protocol-turn[data-run-id="live"]'), block = turn.querySelector('[data-block-id="text"]')
  const completedTurn = f.find('.protocol-turn[data-run-id="first"]')
  assert.equal(block.querySelector('pre code').textContent, 'const partial = "x"')
  f.history().click()
  f.state.views.set('live', projection('live', '```js\nconst partial = "x";\n```\n\n**Complete**', 'provisional', 2)); f.panel.render()
  f.dialogue().click()
  assert.equal(f.find('.protocol-turn[data-run-id="live"]'), turn)
  assert.equal(turn.querySelector('[data-block-id="text"]'), block)
  assert.equal(f.find('.protocol-turn[data-run-id="first"]'), completedTurn)
  assert.equal(block.querySelector('pre code').textContent, 'const partial = "x";')
  assert.equal(block.querySelector('strong').textContent, 'Complete')
  assert.equal(block.querySelectorAll('pre').length, 1)
})

for (const parentNodeId of [null, 'node-first']) test(`followed completion keeps the visible turn until the result path commits from ${parentNodeId ?? 'the root'}`, t => {
  const existingPath = parentNodeId ? [{ id: 'node-first', parentId: null, input: 'Thread input', output: 'Thread answer', sourceRunId: 'first' }] : []
  const f = fixture(t, { runs: [...(parentNodeId ? [run('first')] : []), run('live', 'running', parentNodeId), run('other', 'completed', parentNodeId)],
    path: existingPath, position: { viewNodeId: parentNodeId, focusedRunId: 'live', follow: { runId: 'live', parentNodeId } } })
  const text = '```js\nconst answer = 42\n```'
  f.state.views.set('live', projection('live', text, 'provisional'))
  f.state.views.set('other', projection('other', 'A different completed branch'))
  f.panel.render()
  const transcript = f.find('.transcript'), turn = f.find('.protocol-turn[data-run-id="live"]')
  const block = turn.querySelector('[data-block-id="text"]'), copy = block.querySelector('.markdown-code-copy')
  assert.equal(transcript.querySelector('.protocol-turn[data-run-id="other"]'), null)
  assert.match(transcript.textContent, /正在生成/)
  f.state.runs = f.state.runs.map(item => item.id === 'live' ? run('live', 'completed', parentNodeId) : item)
  f.panel.render()
  assert.equal(transcript.hidden, false); assert.equal(f.find('.empty-state').hidden, true)
  assert.equal(f.panel.element.classList.contains('is-empty'), false)
  assert.equal(transcript.querySelector('.protocol-turn[data-run-id="live"]'), turn)
  assert.equal(turn.isConnected, true); assert.equal(block.querySelector('.markdown-code-copy'), copy)
  assert.doesNotMatch(transcript.textContent, /正在生成/); assert.match(transcript.textContent, /已完成/)
  f.state.path = [...existingPath, { id: 'node-live', parentId: parentNodeId, input: 'Input live', output: text, sourceRunId: 'live' }]
  f.state.position = { ...f.state.position, viewNodeId: 'node-live', follow: undefined }
  f.state.views.set('live', projection('live', text, 'committed', 2)); f.panel.render()
  assert.equal(transcript.hidden, false); assert.equal(f.find('.empty-state').hidden, true)
  assert.equal(transcript.querySelectorAll('.protocol-turn[data-run-id="live"]').length, 1)
  assert.equal(transcript.querySelector('.protocol-turn[data-run-id="live"]'), turn)
  assert.equal(turn.querySelector('[data-block-id="text"]'), block)
  assert.equal(block.querySelector('.markdown-code-copy'), copy)
  assert.doesNotMatch(transcript.textContent, /正在生成|临时输出/)
})

test('clearing follow removes completed transition output without another run or view update', t => {
  const f = fixture(t, { runs: [run('first'), run('live', 'completed', 'node-first')],
    position: { focusedRunId: 'live', follow: { runId: 'live', parentNodeId: 'node-first' } } })
  f.state.views.set('live', projection('live', 'Completed transition output')); f.panel.render()
  const turn = f.find('.protocol-turn[data-run-id="live"]')
  f.state.position = { ...f.state.position, follow: undefined }; f.panel.render()
  assert.equal(f.find('.transcript').hidden, false)
  assert.equal(f.find('.transcript').querySelector('.protocol-turn[data-run-id="live"]'), null)
  assert.equal(turn.isConnected, false)
  assert.equal(f.find('.protocol-turn[data-run-id="first"]').textContent, 'Thread answer')
})

test('protocol updates retain unchanged Markdown controls across block reorder and remove obsolete blocks', t => {
  const f = fixture(t), code = { id: 'code', type: 'chat.content', text: '```js\nconst kept = true\n```' }
  const update = (viewRevision, blocks) => {
    f.state.views.set('first', { ...projection('first', '', 'committed', viewRevision), exchanges: [{ id: 'exchange', blocks }] })
    f.panel.render()
  }
  update(2, [code, { id: 'status', type: 'harness.unsupported', text: 'Waiting' }])
  const turn = f.find('.protocol-turn[data-run-id="first"]'), block = turn.querySelector('[data-block-id="code"]'), copy = block.querySelector('.markdown-code-copy')
  const status = turn.querySelector('[data-block-id="status"]')
  update(3, [{ id: 'status', type: 'harness.unsupported', text: 'Completed' }, code])
  assert.equal(f.find('.protocol-turn[data-run-id="first"]'), turn)
  assert.equal(turn.querySelector('[data-block-id="code"]'), block)
  assert.equal(block.querySelector('.markdown-code-copy'), copy)
  assert.equal(turn.querySelector('[data-block-id="status"]'), status)
  assert.equal(status.textContent, 'Completed')
  assert.deepEqual(turn.querySelectorAll('.protocol-block').map(node => node.dataset.blockId), ['status', 'code'])
  update(4, [{ id: 'status', type: 'harness.unsupported', text: 'Completed' }])
  assert.equal(turn.querySelector('[data-block-id="code"]'), null)
  assert.equal(block.isConnected, false)
  update(5, [code])
  assert.notEqual(turn.querySelector('[data-block-id="code"]'), block)
  assert.equal(turn.querySelectorAll('.markdown-code-copy').length, 1)
})

test('native citation source offsets coexist with Markdown lists and emphasis without changing source text', t => {
  const f = fixture(t, { runs: [traceRun('cite', 'completed', { protocolBinding: { protocolId: 'anthropic-messages' } })], path: [{ id: 'node-cite', input: 'Question', output: 'Answer', sourceRunId: 'cite' }] })
  const text = '- **Alpha** detail\n- Beta [page](https://example.test/page)', citations = [
    { start: text.indexOf('Alpha'), end: text.indexOf('Alpha') + 5, url: 'https://example.test/alpha', title: 'Alpha source' },
    { start: text.indexOf('Beta'), end: text.indexOf('Beta') + 4, url: 'https://example.test/beta', title: 'Beta source' },
  ]
  f.state.views.set('cite', { ...projection('cite', text, 'committed', 2), protocolId: 'anthropic-messages', exchanges: [{ id: 'exchange', blocks: [{ id: 'text', type: 'anthropic.text', text, citations }] }] })
  f.panel.render()
  const block = f.find('.native-text'), content = block.querySelector('.markdown-content'), items = content.querySelector('ul').querySelectorAll('li')
  assert.equal(items.length, 2); assert.match(items[0].querySelector('strong').textContent, /Alpha/)
  assert.equal(items[0].querySelector('sup').textContent, '[1]'); assert.equal(items[1].querySelector('sup').textContent, '[2]')
  assert.deepEqual(content.querySelectorAll('sup a').map(link => link.href), ['https://example.test/alpha', 'https://example.test/beta'])
  assert.deepEqual(block.querySelector('ol[aria-label="引用来源"]').querySelectorAll('li').map(item => item.textContent), ['Alpha source', 'Beta source'])
  assert.equal(f.state.views.get('cite').exchanges[0].blocks[0].text, text)
  assert.doesNotMatch(content.textContent, /\*\*Alpha\*\*|\[page\]\(/)
})

test('only legacy dialogue falls back to saved Markdown when native presentation is unavailable', t => {
  const input = '**Question**\n\n- plain input', output = '**Answer**\n\n- first\n- second'
  const f = fixture(t, { path: [{ id: 'node-first', parentId: null, input, output, sourceRunId: 'first' }] })
  f.state.views.clear(); f.panel.render()
  const user = f.find('.message.user .message-content')
  assert.equal(user.textContent, input); assert.equal(user.querySelectorAll('strong, ul, li').length, 0)
  assert.equal(user.classList.contains('markdown-content'), false)
  assert.equal(f.find('.transcript').querySelector('.message.assistant'), null)
  assert.match(f.find('.native-display-missing').textContent, /原生模型展示暂不可用/)
  f.state.traceLoading = { total: 1, loaded: 0, pending: 1, failed: 0, states: new Map([['first', 'loading']]), errors: new Map() }; f.panel.render()
  assert.match(f.find('.native-display-missing').textContent, /正在读取原生模型展示/)
  f.state.traceLoading.states.set('first', 'failed'); f.state.notice = '协议展示版本不兼容，请一起升级。'; f.panel.render()
  assert.match(f.find('.native-display-missing').textContent, /原生模型展示暂不可用/)
  assert.doesNotMatch(f.find('.transcript').textContent, /Answer|firstsecond/)
  assert.match(f.find('.pane-notice').textContent, /协议展示版本不兼容/)
  f.state.session = { ...f.state.session, historyMode: 'dialogue-v1' }; f.panel.render()
  assert.equal(f.find('.message.user .message-content').textContent, input)
  const assistant = f.find('.message.assistant .message-content')
  assert.equal(assistant.querySelector('strong').textContent, 'Answer')
  assert.deepEqual(assistant.querySelectorAll('li').map(item => item.textContent), ['first', 'second'])
  assert.equal(f.find('.message-input').disabled, true)
})

test('protocol reasoning uses Markdown but status and tool details keep literal operational facts', t => {
  const f = fixture(t), detail = '**stdout**\n- literal tool output'
  f.state.views.set('first', { ...projection('first', '', 'committed', 2), exchanges: [{ id: 'exchange', blocks: [
    { id: 'reasoning', type: 'chat.reasoning_content', text: '## Reasoning\n\n**Read** the manifest.' },
    { id: 'status', type: 'harness.unsupported', text: '**Waiting**' },
    { id: 'tool', type: 'chat.tool_call', name: '**Bash**', arguments: detail },
  ] }] }); f.panel.render()
  assert.equal(f.find('.native-reasoning-toggle').getAttribute('aria-expanded'), 'false')
  assert.equal(f.find('.native-reasoning-body').hidden, true)
  assert.equal(f.find('.native-reasoning-body').querySelector('.markdown-content'), null)
  f.find('.native-reasoning-toggle').click()
  assert.equal(f.find('.native-reasoning h2').textContent, 'Reasoning')
  assert.equal(f.find('.native-notice').textContent, '**Waiting**')
  assert.equal(f.find('.native-notice').querySelectorAll('.markdown-content, strong').length, 0)
  assert.equal(f.find('.native-function-request pre').textContent, detail)
  assert.equal(f.find('.native-function-request').querySelectorAll('.markdown-content, ul, li').length, 0)
})

function branchingFixture(t) {
  const first = run('first'), second = { ...run('second', 'completed', 'node-first'), input: 'Same question' }
  const alternative = { ...run('alternative', 'completed', 'node-first'), input: 'Same question', createdAt: 'third' }
  const f = fixture(t, { runs: [first, second, alternative, run('pending', 'running', 'node-first'), run('failure', 'failed', 'node-first')],
    position: { viewNodeId: 'node-second' }, path: [
      { id: 'node-first', parentId: null, input: 'Shared root', output: 'Shared answer', sourceRunId: 'first' },
      { id: 'node-second', parentId: 'node-first', input: 'Same question', output: 'First version', sourceRunId: 'second' },
    ] })
  f.state.views.set('second', projection('second', 'First version')); f.panel.render()
  return f
}

test('branch overview highlights the current path and navigates sibling nodes without submitting or replacing drafts', t => {
  const f = branchingFixture(t), toggle = f.find('[data-toggle-tree]'), tree = f.find('.conversation-tree-panel')
  assert.equal(tree.hidden, true); assert.equal(tree.inert, true)
  toggle.click()
  assert.equal(toggle.getAttribute('aria-expanded'), 'true'); assert.equal(toggle.getAttribute('aria-controls'), tree.id)
  assert.equal(tree.hidden, false); assert.equal(tree.inert, false)
  assert.equal(f.find('[data-tree-navigate="node:node-second"]').getAttribute('aria-current'), 'location')
  assert.deepEqual(tree.querySelectorAll('.conversation-tree-item.is-path').map(row => row.dataset.treeKey), ['root', 'node:node-first', 'node:node-second'])
  assert.equal(tree.querySelector('[data-tree-navigate="node:node-failure"]'), null)
  assert.match(f.find('[data-tree-navigate="run:pending"]').textContent, /进行中/)
  const previous = f.find('[data-tree-navigate="node:node-first"]')
  f.state.draft = 'Draft remains at its selected parent'; f.panel.render()
  assert.equal(f.find('[data-tree-navigate="node:node-first"]'), previous)
  f.find('[data-tree-navigate="node:node-alternative"]').click()
  assert.equal(f.state.position.viewNodeId, 'node-alternative')
  assert.equal(f.state.draft, 'Draft remains at its selected parent')
  assert.ok(f.calls.some(([kind, id]) => kind === 'navigate' && id === 'node-alternative'))
  assert.equal(f.calls.some(([kind]) => ['submit', 'cancel'].includes(kind)), false)
  tree.dispatch('keydown', { key: 'Escape' })
  assert.equal(tree.hidden, true); assert.equal(tree.inert, true); assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(f.document.activeElement, toggle)
})

test('branch folds and scrolling survive refresh and mode changes, and locating reopens the current path', t => {
  const f = branchingFixture(t)
  f.find('[data-toggle-tree]').click()
  const viewport = f.find('.conversation-tree-viewport'), tree = f.find('.conversation-tree-panel')
  f.find('[data-tree-toggle="node:node-first"]').click()
  assert.equal(tree.querySelector('[data-tree-navigate="node:node-second"]'), null)
  viewport.scrollTop = 64
  f.panel.render()
  assert.equal(f.find('[data-tree-toggle="node:node-first"]').getAttribute('aria-expanded'), 'false')
  assert.equal(viewport.scrollTop, 64)
  f.history().click(); assert.equal(tree.hidden, true); assert.equal(tree.inert, true)
  f.dialogue().click(); assert.equal(tree.hidden, false)
  assert.equal(f.find('[data-tree-toggle="node:node-first"]').getAttribute('aria-expanded'), 'false')
  f.find('.conversation-tree-locate').click()
  const selected = f.find('[data-tree-navigate="node:node-second"]')
  assert.equal(f.find('[data-tree-toggle="node:node-first"]').getAttribute('aria-expanded'), 'true')
  assert.equal(f.document.activeElement, selected)
  f.panel.render(); assert.equal(f.document.activeElement, selected)
})

test('turn icons name and dispatch continuation, editing the original input and regeneration separately', async t => {
  const f = branchingFixture(t), node = f.state.path[1]
  const tools = f.find('[data-edit-node="node-second"]').parentElement
  const buttons = tools.querySelectorAll('button')
  assert.deepEqual(buttons.map(button => button.title), ['从这里继续聊', '编辑提问', '重新回答'])
  for (const button of buttons) assert.equal(button.getAttribute('aria-label'), button.title)
  assert.equal(tools.textContent, '')
  assert.equal(tools.querySelectorAll('button > svg[aria-hidden="true"]').length, 3)
  tools.querySelector('[data-view-node]').click()
  tools.querySelector('[data-edit-node]').click()
  await Promise.resolve()
  assert.equal(f.document.activeElement, f.find('.message-input'))
  tools.querySelector('[data-regenerate-node]').click()
  assert.deepEqual(f.calls.filter(([kind]) => ['navigate', 'regenerate', 'submit'].includes(kind)), [
    ['navigate', node.id], ['navigate', node.parentId, node.input, node.images, node.files], ['regenerate', node],
  ])
})

test('round branch controls switch siblings and remain available in archived history while writes stay disabled', t => {
  const f = branchingFixture(t), versions = f.find('.node-versions')
  const tools = f.find('[data-edit-node="node-second"]').parentElement
  assert.equal(versions.parentElement.firstElementChild, tools)
  assert.equal(tools.nextElementSibling, versions)
  assert.equal(versions.querySelector('.node-version-label').textContent, '1 / 2')
  const previous = versions.querySelector('[aria-label="查看此轮的上一个分支"]'), next = versions.querySelector('[aria-label="查看此轮的下一个分支"]')
  assert.equal(previous.disabled, true); assert.equal(next.disabled, false)
  f.state.session = { ...f.state.session, archivedAt: '2026-10-04T00:00:00.000Z' }; f.panel.render()
  assert.equal(f.find('[data-view-node="node-second"][aria-label="查看此处"]').disabled, false)
  assert.equal(f.find('[data-edit-node="node-second"]').disabled, true)
  assert.equal(f.find('[data-regenerate-node="node-second"]').disabled, true)
  assert.equal(f.find('.node-versions [aria-label="查看此轮的下一个分支"]').disabled, false)
  f.find('.node-version-label').click()
  assert.equal(f.find('.conversation-tree-panel').hidden, false)
  f.find('.node-versions [aria-label="查看此轮的下一个分支"]').click()
  assert.ok(f.calls.some(([kind, id]) => kind === 'navigate' && id === 'node-alternative'))
  assert.equal(f.calls.some(([kind]) => kind === 'submit'), false)
})

test('active attempts in the tree open their trajectory and disposing removes overview controls', t => {
  const f = branchingFixture(t)
  f.find('[data-toggle-tree]').click()
  f.find('[data-tree-navigate="run:pending"]').click()
  assert.equal(f.state.position.viewMode, 'runs')
  assert.equal(f.state.position.focusedRunId, 'pending')
  assert.equal(f.state.position.viewNodeId, 'node-second')
  assert.equal(f.find('.conversation-tree-panel').hidden, true)
  f.dialogue().click()
  const toggle = f.find('[data-toggle-tree]')
  f.panel.dispose()
  const expanded = toggle.getAttribute('aria-expanded')
  toggle.click()
  assert.equal(toggle.getAttribute('aria-expanded'), expanded)
})

test('legacy navigation expands the selected ancestors after the new path finishes loading', t => {
  const f = branchingFixture(t), originalPath = f.state.path
  f.state.session = { ...f.state.session, historyMode: 'dialogue-v1' }
  f.state.position = { viewNodeId: 'node-first' }
  f.state.path = [originalPath[0]]; f.state.children = [originalPath[1]]; f.panel.render()
  f.find('[data-toggle-tree]').click()
  f.find('[data-tree-toggle="node:node-first"]').click()
  f.state.position = { viewNodeId: 'node-second' }; f.state.loading = true
  f.state.path = []; f.state.children = []; f.panel.render()
  f.state.path = originalPath; f.state.loading = false; f.panel.render()
  assert.equal(f.find('[data-tree-toggle="node:node-first"]').getAttribute('aria-expanded'), 'true')
  assert.equal(f.find('[data-tree-navigate="node:node-second"]').getAttribute('aria-current'), 'location')
})

test('a paged legacy overview starts at its known parent and expands to the root when earlier turns arrive', t => {
  const path = ['one', 'two', 'three'].map((id, i, ids) => ({ id, parentId: ids[i - 1] ?? null, input: id, output: id, sourceRunId: null }))
  const f = fixture(t, { runs: [], path, position: { viewNodeId: 'three' } })
  const complete = f.state.path
  f.state.session = { ...f.state.session, historyMode: 'dialogue-v1' }
  f.state.path = complete.slice(1)
  f.state.morePath = true
  f.panel.render()
  f.find('[data-toggle-tree]').click()
  assert.equal(f.find('[data-tree-navigate="node:three"]').getAttribute('aria-current'), 'location')
  assert.match(f.find('[data-tree-navigate="root"]').textContent, /更早/)
  assert.match(f.find('[data-tree-navigate="node:two"]').title, /本段/)
  assert.equal(f.panel.element.querySelector('[data-tree-navigate="node:one"]'), null)
  f.state.path = complete
  f.state.morePath = false
  f.panel.render()
  assert.match(f.find('[data-tree-navigate="root"]').textContent, /会话起点/)
  assert.equal(f.find('[data-tree-navigate="node:three"]').getAttribute('aria-current'), 'location')
  assert.match(f.find('[data-tree-navigate="node:one"]').title, /第 1 轮/)
})

test('long single-child segments fold without hiding forks, current nodes or active attempts', t => {
  const path = Array.from({ length: 7 }, (_, index) => ({ id: `node-chain-${index + 1}`, sessionId: 'session',
    parentId: index ? `node-chain-${index}` : null, input: `Round ${index + 1}`, output: 'Answer', sourceRunId: `chain-${index + 1}` }))
  const runs = path.map((node, index) => ({ ...run(node.sourceRunId, 'completed', node.parentId), resultNodeId: node.id, createdAt: String(index) }))
  const f = fixture(t, { runs: [...runs, run('alternative', 'completed', path[0].id), run('pending', 'running', path[0].id)],
    position: { viewNodeId: path.at(-1).id }, path })
  f.find('[data-toggle-tree]').click()
  const tree = f.find('.conversation-tree-panel'), group = f.find('[data-tree-chain]')
  assert.match(group.textContent, /中间 4 轮/)
  assert.equal(group.getAttribute('aria-expanded'), 'false')
  assert.equal(tree.querySelector('[data-tree-navigate="node:node-chain-3"]'), null)
  assert.ok(tree.querySelector('[data-tree-navigate="node:node-chain-2"]'))
  assert.ok(tree.querySelector('[data-tree-navigate="node:node-alternative"]'))
  assert.ok(tree.querySelector('[data-tree-navigate="run:pending"]'))
  assert.equal(f.find('[data-tree-navigate="node:node-chain-7"]').getAttribute('aria-current'), 'location')
  const navigations = f.calls.filter(([kind]) => kind === 'navigate').length
  group.focus(); group.click()
  assert.equal(group.getAttribute('aria-expanded'), 'true')
  assert.ok(tree.querySelector('[data-tree-navigate="node:node-chain-3"]'))
  assert.ok(tree.querySelector('[data-tree-navigate="node:node-chain-6"]'))
  f.panel.render()
  assert.equal(f.find('[data-tree-chain]'), group); assert.equal(f.document.activeElement, group)
  group.click()
  assert.equal(tree.querySelector('[data-tree-navigate="node:node-chain-3"]'), null)
  assert.equal(f.calls.filter(([kind]) => kind === 'navigate').length, navigations)
  const container = f.document.createElement('aside'); f.document.body.append(container)
  const view = createConversationTreeView(container, { navigate() { assert.fail('locating must not navigate') }, showRun() {}, close() {} })
  view.update(f.state, conversationTree(f.state)); view.locate('node-chain-4')
  assert.equal(container.querySelector('[data-tree-chain]').getAttribute('aria-expanded'), 'true')
  assert.equal(f.document.activeElement, container.querySelector('[data-tree-navigate="node:node-chain-4"]'))
  view.dispose(); container.remove()
})

test('dialogue is the default and switching shows all session records without changing the branch or draft', t => {
  const f = fixture(t, { runs: [run('first'), run('other', 'failed', 'other-parent'), run('live', 'running'), run('stopping', 'cancelling', 'another-parent')],
    position: { follow: { runId: 'live', parentNodeId: 'node-first' }, focusedRunId: 'live' } })
  assert.equal(f.dialogue().getAttribute('aria-selected'), 'true')
  assert.equal(f.find('.transcript').hidden, false); assert.equal(f.find('.transcript').inert, false)
  assert.equal(f.find('.run-history').hidden, true); assert.equal(f.find('.run-history').inert, true)
  assert.equal(f.find('.composer').hidden, false)
  assert.equal(f.find('.transcript').querySelectorAll('.run-card').length, 0)
  assert.equal(f.find('.run-count').hidden, false); assert.match(f.history().getAttribute('aria-label'), /2/)
  const position = { ...f.state.position }
  f.history().click()
  assert.equal(f.history().getAttribute('aria-selected'), 'true')
  assert.equal(f.find('.transcript').hidden, true); assert.equal(f.find('.transcript').inert, true)
  assert.equal(f.find('.run-history').hidden, false); assert.equal(f.find('.run-history').inert, false)
  assert.equal(f.find('.composer').hidden, true); assert.equal(f.find('.composer').inert, true)
  assert.equal(f.find('.branch-controls').hidden, true)
  assert.equal(f.find('.run-history-scope').hidden, false); assert.match(f.find('.run-history-scope').textContent, /整个会话|全部|所有/)
  assert.deepEqual(f.find('.run-history').querySelectorAll('.trajectory-group').map(card => card.dataset.runId), ['first', 'live', 'other', 'stopping'])
  assert.deepEqual(f.state.position, { ...position, viewMode: 'runs' }); assert.equal(f.state.draft, 'Unsent draft')
  assert.equal(f.calls.some(([kind]) => ['navigate', 'focus', 'submit', 'cancel'].includes(kind)), false)
  f.state.runs = f.state.runs.map(item => ({ ...item, status: 'completed' })); f.panel.render()
  assert.equal(f.find('.run-count').hidden, true)
})

test('the two view tabs support keyboard selection and record reply navigation returns to dialogue', t => {
  const f = fixture(t)
  assert.equal(f.dialogue().getAttribute('role'), 'tab'); assert.equal(f.history().getAttribute('role'), 'tab')
  assert.equal(f.dialogue().dispatch('keydown', { key: 'ArrowRight' }).defaultPrevented, true)
  assert.equal(f.history().getAttribute('aria-selected'), 'true'); assert.equal(f.document.activeElement, f.history())
  f.history().dispatch('keydown', { key: 'Home' }); assert.equal(f.dialogue().getAttribute('aria-selected'), 'true')
  f.dialogue().dispatch('keydown', { key: 'End' }); assert.equal(f.history().getAttribute('aria-selected'), 'true')
  f.history().dispatch('keydown', { key: 'ArrowLeft' }); assert.equal(f.dialogue().getAttribute('aria-selected'), 'true')
  f.history().click()
  f.find('.trajectory-row').click()
  f.find('.trajectory-detail-actions button').click()
  assert.ok(f.calls.some(([kind, id]) => kind === 'navigate' && id === 'node-first'))
  assert.equal(f.dialogue().getAttribute('aria-selected'), 'true'); assert.equal(f.find('.composer').hidden, false)
})

test('empty run history stays visible and archived or legacy dialogue keeps its read-only boundary', t => {
  const f = fixture(t, { runs: [], path: [], position: { viewNodeId: null } })
  f.history().click()
  assert.equal(f.find('.run-history').hidden, false)
  assert.equal(f.find('.run-history-empty').hidden, false); assert.match(f.find('.run-history-empty').textContent, /暂无|没有|尚无/)
  assert.equal(f.find('.empty-state').hidden, true); assert.equal(f.find('.composer').hidden, true)
  for (const session of [{ archivedAt: '2026-10-02T00:00:00.000Z' }, { historyMode: 'dialogue-v1' }]) {
    f.state.session = { ...f.state.session, archivedAt: undefined, historyMode: 'native-local-v1', ...session }; f.panel.render(); f.dialogue().click()
    assert.equal(f.find('.message-input').disabled, true); assert.equal(f.find('.send-button').disabled, true)
    f.history().click(); assert.equal(f.find('.composer').hidden, true)
  }
})

test('switching modes preserves native turn elements and updates provisional text while history is visible', t => {
  const f = fixture(t, { runs: [run('first'), run('live', 'running', 'node-first')], position: { focusedRunId: 'live' } })
  f.state.views.set('live', projection('live', 'Partial', 'provisional')); f.panel.render()
  const savedTurn = f.find('.transcript [data-run-id="first"]'), liveTurn = f.find('.transcript [data-run-id="live"]')
  f.history().click()
  f.state.views.set('live', projection('live', 'Partial answer grows', 'provisional', 2)); f.panel.render()
  assert.doesNotMatch(liveTurn.textContent, /grows/, 'defer work on the hidden dialogue until it becomes visible')
  f.dialogue().click()
  assert.equal(f.find('.transcript [data-run-id="first"]'), savedTurn)
  assert.equal(f.find('.transcript [data-run-id="live"]'), liveTurn)
  assert.match(liveTurn.textContent, /Partial answer grows/)
})

test('streaming a new reply leaves older messages intact and never serializes the conversation or renders hidden rows', t => {
  const f = fixture(t, { runs: [run('first'), run('live', 'running', 'node-first')] })
  f.state.views.set('live', projection('live', 'Part', 'provisional')); f.panel.render()
  const first = f.find('.message.user'), action = f.find('.node-actions')
  assert.equal(f.find('.trajectory-ledger').children.length, 0)
  const forbidden = () => { throw Error('serialized older content') }
  f.state.views.get('first').toJSON = forbidden
  f.state.path[0].toJSON = forbidden
  f.state.runs[0].toJSON = forbidden
  f.state.views.set('live', projection('live', 'Part two', 'provisional', 2)); f.panel.render()
  assert.equal(f.find('.message.user'), first)
  assert.equal(f.find('.node-actions'), action)
  assert.equal(f.find('.trajectory-ledger').children.length, 0)
  assert.match(f.find('.transcript').textContent, /Part two/)
})

test('a hidden pane renders only the latest frame when the workspace restores it', t => {
  const f = fixture(t, { initialScroll: { dialogue: 275 } })
  const turn = f.find('.transcript [data-run-id="first"]')
  f.panel.element.hidden = true
  for (let at = 2; at <= 5; at++) {
    f.state.views.set('first', projection('first', 'Revised ' + at, 'committed', at))
    f.panel.render()
    assert.equal(turn.textContent, 'Thread answer')
  }
  f.panel.element.hidden = false
  f.panel.restoreScroll({ dialogue: 275 })
  assert.equal(turn.textContent, 'Revised 5')
  assert.equal(f.find('.transcript').scrollTop, 275)
})

test('dialogue reasoning choices survive branch navigation and update on revisit until the panel closes', t => {
  const f = fixture(t, { runs: [run('first'), run('other')] }), originalPath = f.state.path
  const view = revision => ({ ...projection('first', '', 'committed', revision), exchanges: [{ id: 'exchange', blocks: [
    { id: 'thinking', type: 'chat.reasoning_content', text: `Reasoning ${revision}` },
    { id: 'text', type: 'chat.content', text: 'First branch answer' },
  ] }] })
  f.state.views.set('first', view(2)); f.panel.render()
  const turn = f.find('.transcript [data-run-id="first"]'), fold = turn.querySelector('.native-reasoning-toggle')
  fold.click(); assert.equal(fold.getAttribute('aria-expanded'), 'true')
  f.state.path = []; f.state.position.viewNodeId = 'node-other'; f.panel.render()
  f.state.path = [{ id: 'node-other', parentId: null, input: 'Other input', output: 'Other answer', sourceRunId: 'other' }]
  f.state.views.set('other', projection('other', 'Other answer')); f.state.views.set('first', view(3)); f.panel.render()
  assert.equal(turn.isConnected, false)
  f.state.path = originalPath; f.state.position.viewNodeId = 'node-first'; f.panel.render()
  assert.equal(f.find('.transcript [data-run-id="first"]'), turn)
  assert.equal(turn.querySelector('.native-reasoning-toggle'), fold)
  assert.equal(fold.getAttribute('aria-expanded'), 'true'); assert.match(turn.textContent, /Reasoning 3/)
})

test('a text-only trajectory shows model timing and opens safe output and reasoning in a persistent inspector', t => {
  const f = fixture(t, { runs: [traceRun('first')], position: { viewMode: 'runs' } })
  f.state.events.set('first', [modelStarted('exchange', 1), operationObserved('exchange', 4)])
  f.state.views.set('first', { ...projection('first', ''), exchanges: [{ id: 'exchange', inputs: [
    { id: 'system', role: 'system', text: 'Project instructions.' }, { id: 'context', role: 'context', text: 'Workspace context.' },
    { id: 'user', role: 'user', text: 'Prepared: Input first' },
  ], blocks: [{ id: 'reasoning', type: 'chat.reasoning_content', text: 'Read the manifest.' }, { id: 'text', type: 'chat.content', text: 'This is AnyboxV2.' }] }] })
  f.panel.render()
  const group = f.find('.trajectory-group'), rows = group.querySelectorAll('.trajectory-row')
  assert.deepEqual(rows.map(row => row.dataset.role), ['system', 'context', 'user', 'assistant'])
  assert.equal(rows[2].querySelector('.trajectory-preview').textContent, 'Input first')
  assert.equal(rows[3].querySelector('.trajectory-row-state').textContent, '3 s')
  assert.match(group.querySelector('.trajectory-group-heading').textContent, /1 次模型/)
  assert.equal(group.querySelectorAll('[data-role="tool"]').length, 0)
  rows[3].click()
  const inspector = f.find('.trajectory-inspector')
  assert.equal(inspector.hidden, false); assert.doesNotMatch(inspector.textContent, /Read the manifest/); assert.match(inspector.textContent, /This is AnyboxV2/)
  const nativeTurn = inspector.querySelector('.protocol-turn'), fold = inspector.querySelector('.native-reasoning-toggle')
  assert.equal(fold.getAttribute('aria-expanded'), 'false')
  fold.click(); assert.equal(fold.getAttribute('aria-expanded'), 'true')
  assert.match(inspector.textContent, /Read the manifest/)
  const selected = f.find('.trajectory-row[aria-selected="true"]').dataset.rowId
  f.state.views.set('first', { ...f.state.views.get('first'), viewRevision: 2, exchanges: [{ id: 'exchange', blocks: [{ id: 'text', type: 'chat.content', text: 'Updated output.' }] }] })
  f.panel.render()
  assert.equal(f.find('.trajectory-row[aria-selected="true"]').dataset.rowId, selected)
  assert.match(inspector.textContent, /Updated output/)
  assert.equal(inspector.querySelector('.protocol-turn'), nativeTurn)
  f.find('.trajectory-detail-close').click(); assert.equal(inspector.hidden, true)
  assert.equal(f.document.activeElement.dataset.rowId, selected)
})

test('dialogue tool requests adopt durable outcomes independently of model frames', t => {
  const f = fixture(t, { runs: [traceRun('live', 'running')], path: [{ id: 'node-live', input: 'Question', output: '', sourceRunId: 'live' }] }), request = { id: 'request', type: 'chat.tool_call', name: 'bash', requestId: 'call', arguments: '{"command":"pwd"}' }
  f.state.runs = [traceRun('live', 'running')]
  f.state.views.set('live', { ...projection('live', '', 'provisional'), exchanges: [{ id: 'exchange', blocks: [request] }] })
  f.state.events.set('live', [modelStarted('exchange', 0), operationObserved('exchange', 1)])
  f.state.traceLoading = { states: new Map([['live', 'loading']]) }
  f.panel.render()
  const turn = f.find('.protocol-turn[data-run-id="live"]'), nativeRequest = turn.querySelector('[data-block-id="request"]')
  assert.match(nativeRequest.textContent, /执行事实待同步/)
  assert.equal(nativeRequest.querySelector('.tool-call'), null)
  const toggle = nativeRequest.querySelector('.native-tool-summary'), body = nativeRequest.querySelector('.native-tool-details')
  assert.equal(toggle.getAttribute('aria-expanded'), 'false'); assert.equal(body.hidden, true)
  toggle.click(); toggle.focus(); body.scrollTop = 42
  f.state.events.set('live', [...f.state.events.get('live'),
    { kind: 'tool-started', requestId: 'call', name: 'bash', command: 'pwd', at: traceAt(2) },
    { kind: 'tool-observed', requestId: 'call', name: 'bash', exitCode: 0, signal: null, stdout: '/project', stderr: '', truncated: false, at: traceAt(3) }])
  f.state.traceLoading.states.set('live', 'loaded'); f.panel.render()
  assert.equal(f.find('.protocol-turn[data-run-id="live"]'), turn)
  assert.equal(turn.querySelector('[data-block-id="request"]'), nativeRequest)
  assert.equal(nativeRequest.querySelector('.native-tool-summary'), toggle); assert.equal(f.document.activeElement, toggle)
  assert.equal(body.hidden, false); assert.equal(body.scrollTop, 42)
  assert.equal(nativeRequest.querySelector('.tool-command').textContent, '$ pwd')
  assert.ok(nativeRequest.querySelectorAll('.tool-output').some(output => output.textContent === '/project'))
  assert.doesNotMatch(nativeRequest.textContent, /执行事实待同步|执行结果未记录/)
})

test('dialogue tool folds survive branch and view switches independently from detailed trajectory mounts', t => {
  const f = fixture(t), request = { id: 'request', type: 'chat.tool_call', requestId: 'call', name: 'bash', arguments: '{"command":"pwd"}' }
  const snapshot = revision => ({ ...projection('first', '', 'committed', revision), exchanges: [{ id: 'exchange', blocks: [request] }] })
  f.state.views.set('first', snapshot(2))
  f.state.events.set('first', [modelStarted('exchange', 0), operationObserved('exchange', 1),
    { kind: 'tool-started', requestId: 'call', name: 'bash', command: 'pwd', at: traceAt(2) },
    { kind: 'tool-observed', requestId: 'call', name: 'bash', exitCode: 0, signal: null, stdout: '/project', stderr: '', truncated: false, at: traceAt(3) }])
  f.panel.render()
  const turn = f.find('.transcript [data-run-id="first"]'), toggle = turn.querySelector('.native-function-request').querySelector('.native-tool-summary'), body = turn.querySelector('.native-tool-details')
  assert.equal(body.hidden, true); toggle.click(); body.scrollTop = 29
  const oldPath = f.state.path
  f.state.path = []; f.state.position = { viewNodeId: null }; f.panel.render()
  f.state.views.set('first', snapshot(3)); f.state.path = oldPath; f.state.position = { viewNodeId: 'node-first' }; f.panel.render()
  assert.equal(f.find('.transcript [data-run-id="first"]'), turn); assert.equal(turn.querySelector('.native-function-request').querySelector('.native-tool-summary'), toggle)
  assert.equal(body.hidden, false); assert.equal(body.scrollTop, 29)
  f.history().click()
  const modelRow = f.find('.trajectory-group').querySelector('[data-role="assistant"]'); modelRow.click()
  const detail = f.find('.trajectory-inspector')
  assert.ok(detail.querySelectorAll('.native-tool-summary').every(summary => summary.hidden), 'model inspector uses detail presentation')
  assert.equal(detail.querySelector('.native-tool-group-toggle'), null, 'model inspector does not add collapsed tool groups')
  assert.equal(detail.querySelector('.native-tool-details').hidden, false)
  f.dialogue().click(); assert.equal(body.hidden, false); assert.equal(body.scrollTop, 29)
  f.panel.dispose()
  const fresh = f.mount({ dialogue: 0 }); assert.equal(fresh.element.querySelector('.native-tool-details').hidden, true)
})

test('trajectory tool details retain copy focus and scroll across durable updates and abort detached copy actions', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator'), copied = []
  let settleCopy
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: value => {
    copied.push(value); return new Promise(resolve => { settleCopy = resolve })
  } } } })
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'navigator', previous); else delete globalThis.navigator })
  const f = fixture(t, { runs: [traceRun('first', 'running')], position: { viewMode: 'runs' } })
  const started = [modelStarted('exchange', 0), operationObserved('exchange', 1), { kind: 'tool-started', requestId: 'call', name: 'bash', command: 'npm test', at: traceAt(2) }]
  f.state.events.set('first', started); f.panel.render(); f.find('.trajectory-row[data-role="tool"]').click()
  const inspector = f.find('.trajectory-inspector'), card = inspector.querySelector('.tool-call')
  const copy = card.querySelectorAll('.tool-copy').find(button => button.dataset.copyField === 'command')
  copy.focus(); inspector.scrollTop = 54; inspector.dispatch('scroll')
  f.state.events.set('first', [...started, { kind: 'tool-observed', requestId: 'call', name: 'bash', exitCode: 0, signal: null, stdout: 'Done', stderr: '', truncated: false, at: traceAt(4) }])
  f.state.runs = [traceRun('first')]; f.panel.render()
  assert.equal(inspector.querySelector('.tool-call'), card)
  assert.equal(card.querySelectorAll('.tool-copy').find(button => button.dataset.copyField === 'command'), copy)
  assert.equal(f.document.activeElement, copy); assert.equal(inspector.scrollTop, 54)
  f.find('.trajectory-row[data-role="user"]').click(); f.find('.trajectory-row[data-role="tool"]').click()
  assert.equal(inspector.querySelector('.tool-call'), card, 'row selection reuses the tool details mount')
  f.find('.trajectory-detail-close').click(); f.find('.trajectory-row[data-role="tool"]').click()
  assert.equal(inspector.querySelector('.tool-call'), card, 'closing the inspector keeps the panel-local mount')
  copy.click(); assert.deepEqual(copied, ['npm test'])
  const detachedText = copy.textContent
  f.panel.dispose(); settleCopy(); await Promise.resolve(); await Promise.resolve()
  assert.equal(copy.textContent, detachedText, 'a completed clipboard promise cannot change disposed content')
  copy.click(); await Promise.resolve(); assert.deepEqual(copied, ['npm test'])
})

test('a native trajectory preserves citation blocks and reasoning expansion through updates', t => {
  const f = fixture(t, { runs: [traceRun('first', 'running')], position: { viewMode: 'runs' } })
  f.state.runs[0].protocolBinding = { protocolId: 'anthropic-messages' }
  f.state.runs[0].modelSnapshot.protocolId = 'anthropic-messages'
  f.state.events.set('first', [modelStarted('exchange', 0)])
  const snapshot = viewRevision => ({ ...projection('first', '', 'provisional', viewRevision), protocolId: 'anthropic-messages', exchanges: [{
    id: 'exchange', blocks: [
      { id: 'thinking', type: 'anthropic.thinking', text: `Thinking ${viewRevision}` },
      { id: 'answer', type: 'anthropic.text', text: 'Answer', citations: [{ start: 0, end: 6, url: 'https://example.test/source', title: 'Source' }] },
    ], nativeState: { type: 'anthropic.state', stopReason: 'pause_turn' },
  }] })
  f.state.views.set('first', snapshot(1)); f.panel.render()
  const row = f.find('.trajectory-row[data-role="assistant"]'); row.click()
  const inspector = f.find('.trajectory-inspector'), turn = inspector.querySelector('.protocol-turn')
  const fold = inspector.querySelector('.native-reasoning-toggle'); fold.click()
  fold.focus()
  assert.equal(fold.getAttribute('aria-expanded'), 'true')
  assert.equal(inspector.querySelector('sup a').href, 'https://example.test/source')
  f.state.views.set('first', snapshot(2)); f.panel.render()
  assert.equal(inspector.querySelector('.protocol-turn'), turn)
  assert.equal(inspector.querySelector('.native-reasoning-toggle'), fold)
  assert.equal(fold.getAttribute('aria-expanded'), 'true')
  assert.equal(f.document.activeElement, fold)
  assert.match(inspector.textContent, /Thinking 2/)
  assert.equal(f.find('.trajectory-row[aria-selected="true"]').dataset.rowId, row.dataset.rowId)
})

test('dialogue native toggles keep focus while frames and durable tool events update', t => {
  const f = fixture(t, { runs: [traceRun('focus', 'running')], path: [{ id: 'node-focus', input: 'Question', output: '', sourceRunId: 'focus' }] })
  const view = revision => ({ ...projection('focus', '', 'provisional', revision), exchanges: [{ id: 'exchange', blocks: [
    { id: 'thinking', type: 'chat.reasoning_content', text: `Thinking ${revision}` },
    { id: 'request', type: 'chat.tool_call', requestId: 'call', name: 'bash', arguments: '{"command":"pwd"}' },
  ] }] })
  f.state.views.set('focus', view(1)); f.state.events.set('focus', [modelStarted('exchange', 0)]); f.panel.render()
  const turn = f.find('.protocol-turn[data-run-id="focus"]')
  turn.querySelector('.native-activity-toggle').click()
  const fold = turn.querySelector('.native-reasoning-toggle')
  fold.click(); fold.focus()
  f.state.views.set('focus', view(2)); f.panel.render()
  assert.equal(f.document.activeElement, fold)
  assert.equal(fold.getAttribute('aria-expanded'), 'true')
  f.state.events.set('focus', [...f.state.events.get('focus'), operationObserved('exchange', 1),
    { kind: 'tool-started', requestId: 'call', name: 'bash', command: 'pwd', at: traceAt(2) }]); f.panel.render()
  assert.equal(f.document.activeElement, fold)
  assert.equal(f.find('.protocol-turn[data-run-id="focus"]'), turn)
})

test('trajectory reasoning choices survive row selection, inspector close and view switching for the panel lifetime', t => {
  const f = fixture(t, { runs: [traceRun('folds', 'running')], path: [], position: { viewMode: 'runs' } })
  f.state.events.set('folds', [modelStarted('one', 0), operationObserved('one', 1), modelStarted('two', 2)])
  const view = revision => ({ ...projection('folds', '', 'provisional', revision), exchanges: ['one', 'two'].map(id => ({ id, blocks: [
    { id: 'thinking', type: 'chat.reasoning_content', text: `${id} reasoning ${revision}` },
    { id: 'answer', type: 'chat.content', text: `${id} answer ${revision}` },
  ] })) })
  f.state.views.set('folds', view(1)); f.panel.render()
  const modelRows = () => f.find('.trajectory-group[data-run-id="folds"]').querySelectorAll('.trajectory-row[data-role="assistant"]')
  modelRows()[0].click()
  const inspector = f.find('.trajectory-inspector'), turn = inspector.querySelector('.protocol-turn'), fold = inspector.querySelector('.native-reasoning-toggle')
  fold.click(); assert.equal(fold.getAttribute('aria-expanded'), 'true')
  modelRows()[1].click(); assert.equal(inspector.querySelector('.native-reasoning-toggle').getAttribute('aria-expanded'), 'false')
  modelRows()[0].click()
  assert.equal(inspector.querySelector('.protocol-turn'), turn); assert.equal(inspector.querySelector('.native-reasoning-toggle'), fold)
  assert.equal(fold.getAttribute('aria-expanded'), 'true')
  f.find('.trajectory-detail-close').click(); modelRows()[0].click()
  assert.equal(inspector.querySelector('.native-reasoning-toggle'), fold); assert.equal(fold.getAttribute('aria-expanded'), 'true')
  f.dialogue().click(); f.state.views.set('folds', view(2)); f.panel.render(); f.history().click()
  assert.equal(inspector.querySelector('.native-reasoning-toggle'), fold); assert.equal(fold.getAttribute('aria-expanded'), 'true')
  assert.match(inspector.textContent, /one reasoning 2/)
  f.state.runs = []; f.panel.render(); fold.click()
  assert.equal(fold.getAttribute('aria-expanded'), 'true', 'removing the owning Run disposes its cached toggle listener')
})

test('device-qualified views match local operations without selecting another device exchange', t => {
  const instances = ['11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222']
  const runs = instances.map((instance, index) => mapResourceIds(traceRun('shared-run', 'completed', { output: `Device ${index + 1}` }), id => scopedId(instance, id)))
  const f = fixture(t, { runs, position: { viewMode: 'runs' }, path: [] }); f.state.views.clear()
  for (const [index, instance] of instances.entries()) {
    const id = scopedId(instance, 'shared-run'), view = mapResourceIds(projection('shared-run', `Device ${index + 1}`), value => scopedId(instance, value))
    view.exchanges.unshift({ id: scopedId(instances[1 - index], 'exchange'), blocks: [{ id: 'foreign', type: 'chat.content', text: 'Foreign output' }] })
    f.state.events.set(id, [modelStarted('exchange', 1), operationObserved('exchange', 4)]); f.state.views.set(id, view)
  }
  f.panel.render()
  for (const [index, instance] of instances.entries()) {
    const row = f.find(`.trajectory-group[data-run-id="${scopedId(instance, 'shared-run')}"] [data-role="assistant"]`)
    assert.equal(row.querySelector('.trajectory-preview').textContent, `Device ${index + 1}`)
    row.click(); assert.doesNotMatch(f.find('.trajectory-inspector').textContent, /Foreign output/)
  }
})

test('cancelled trajectories retain ordered tool exits and partial patch facts', t => {
  const f = fixture(t, { runs: [traceRun('mixed', 'cancelled')], position: { viewMode: 'runs' }, path: [] })
  const patch = '*** Begin Patch\n*** Update File: saved.txt\n@@\n-old\n+new\n*** End Patch'
  const result = { status: 'partial', changes: [{ kind: 'updated', path: '/project/saved.txt' }], pending: [{ kind: 'delete', path: '/project/pending.txt' }], diagnostic: { code: 'commit-failed', message: 'Permission denied' } }
  f.state.events.set('mixed', [modelStarted('first-model', 1), operationObserved('first-model', 2),
    { kind: 'tool-started', requestId: 'bash', name: 'bash', command: 'npm test', at: traceAt(2) },
    { kind: 'tool-observed', requestId: 'bash', name: 'bash', exitCode: 2, signal: null, stdout: 'Tests ran.', stderr: 'One failed.', truncated: true, at: traceAt(5) },
    { kind: 'tool-started', requestId: 'patch', name: 'apply_patch', patch, patchTruncated: false, at: traceAt(5) },
    { kind: 'tool-observed', requestId: 'patch', name: 'apply_patch', result, at: traceAt(7) }, modelStarted('last-model', 7)])
  f.state.views.set('mixed', { ...projection('mixed', ''), exchanges: [{ id: 'first-model', blocks: [{ id: 'text', type: 'chat.content', text: 'Checking files.' }] }] })
  f.panel.render()
  const rows = f.find('.trajectory-group').querySelectorAll('.trajectory-row')
  assert.deepEqual(rows.map(row => row.dataset.role), ['user', 'assistant', 'tool', 'tool', 'assistant'])
  assert.deepEqual(rows.map(row => row.querySelector('.trajectory-row-state').textContent), ['', '1 s', '3 s', '2 s', '已取消'])
  rows[2].click(); assert.match(f.find('.trajectory-inspector').textContent, /退出码：2/); assert.match(f.find('.trajectory-inspector').textContent, /Tests ran\./); assert.match(f.find('.trajectory-inspector').textContent, /输出摘要已截断/)
  rows[3].click(); assert.ok(f.find('.trajectory-inspector').querySelectorAll('.tool-output').some(output => output.textContent === '修改 /project/saved.txt'))
  assert.ok(f.find('.trajectory-inspector').querySelectorAll('.tool-output').some(output => output.textContent === '删除 /project/pending.txt'))
  assert.match(f.find('.trajectory-inspector').textContent, /commit-failed：Permission denied/)
  f.find('[data-calls]').click(); assert.equal(f.find('.trajectory-group').querySelectorAll('[data-role="tool"]').length, 0)
  f.find('.trajectory-group').querySelectorAll('[data-role="assistant"]').at(-1).click()
  assert.equal(f.find('[data-calls]').getAttribute('aria-pressed'), 'true')
  f.find('[data-calls]').click(); assert.equal(f.find('.trajectory-group').querySelectorAll('[data-role="tool"]').length, 2)
  const fold = f.find('.trajectory-group-heading'); fold.focus(); fold.click(); assert.equal(f.document.activeElement.dataset.turnRun, 'mixed'); f.find('.trajectory-group-heading').click()
  f.find('[data-turns]').click(); assert.deepEqual(f.find('.trajectory-group').querySelectorAll('.trajectory-row').map(row => row.dataset.role), ['user'])
  f.find('[data-turns]').click()
  f.find('.trajectory-bar[data-row-id="mixed:tool:0:bash:bash"]').click()
  assert.match(f.find('.trajectory-inspector').textContent, /npm test/)
})

test('legacy records show known content and distinguish missing history without inventing timing', t => {
  const old = traceRun('legacy', 'completed', { history: { kind: 'legacy-unknown' }, modelSnapshot: null, protocolBinding: undefined, createdAt: 'unknown', updatedAt: undefined })
  const f = fixture(t, { runs: [old], position: { viewMode: 'runs' }, path: [] })
  f.state.events.set('legacy', []); f.panel.render()
  assert.match(f.find('.trajectory-group-heading').textContent, /旧版记录 · 起点未记录/)
  assert.match(f.find('.trajectory-group').textContent, /Answer legacy/)
  assert.doesNotMatch(f.find('.trajectory-group').textContent, /0 ms|NaN|undefined/)
  f.find('[data-duration]').click(); assert.match(f.find('.trajectory-timing-note').textContent, /暂无可用耗时记录/)
  f.find('.trajectory-row[data-role="assistant"]').click(); assert.match(f.find('.trajectory-inspector').textContent, /Answer legacy/)
})

const trajectories = [['Anybox Harness', createTrajectoryView], ['Personal Agent', createPersonalTrajectoryView]]
for (const [product, mountTrajectory] of trajectories) test(`${product} indents context JSON and preserves its original tokens`, t => {
  const previous = globalThis.document, document = documentFixture()
  globalThis.document = document
  const container = document.createElement('div')
  document.body.append(container)
  const noop = () => {}
  const trajectory = mountTrajectory(container, { viewport: noop, search: noop, retry: noop, answer: noop, cancel: noop })
  t.after(() => { trajectory.dispose(); if (previous === undefined) delete globalThis.document; else globalThis.document = previous })

  const recent = { type: 'recent-conversation', turns: [
    { nodeId: 'first-node', user: '第一行\n第二行', assistant: '介绍 **李白**\n\n- 静夜思\n- 将进酒\n\n<img src=x>' },
    { nodeId: 'second-node', user: '继续介绍', assistant: '这是第二轮的答复' },
  ] }
  const generic = String.raw`[{"2":1e+02,"1":9007199254740993,"1":-0,"empty":{ },"text":"\u0041,]}\""},[ ],true]`
  const formatted = String.raw`[
  {
    "2": 1e+02,
    "1": 9007199254740993,
    "1": -0,
    "empty": {},
    "text": "\u0041,]}\""
  },
  [],
  true
]`
  const cropped = '{"type":"recent-conversation","turns":[{"nodeId":"clipped"'
  const plain = '项目背景\n\n保持原有目录结构。'
  const deep = `${'['.repeat(65)}0${']'.repeat(65)}`
  const cases = [[JSON.stringify(recent), JSON.stringify(recent, null, 2)], [generic, formatted], [cropped, cropped], [plain, plain], [deep, deep]]
  const inputs = cases.map(([text], index) => ({ id: `context-${index}`, role: 'context', text }))
  trajectory.update({
    runs: [traceRun('first')], loading: false,
    events: new Map([['first', [modelStarted('exchange', 0), operationObserved('exchange', 1)]]]),
    views: new Map([['first', { ...projection('first', ''), exchanges: [{ id: 'exchange', blocks: [], inputs }] }]]),
  })

  const rows = () => container.querySelectorAll('.trajectory-row[data-role="context"]')
  const inspector = container.querySelector('.trajectory-inspector'), recentId = rows()[0].dataset.rowId
  for (const [index, [, expected]] of cases.entries()) {
    rows()[index].click()
    assert.equal(inspector.querySelector('.trajectory-detail-heading strong').textContent, '上下文')
    const content = inspector.querySelector('pre.trajectory-context-json')
    assert.equal(content.textContent, expected)
    assert.equal(content.querySelector('img, strong, .markdown-content'), null)
  }

  const search = container.querySelector('.trajectory-search input')
  search.value = '将进酒'; search.dispatch('input')
  assert.deepEqual(rows().map(row => row.dataset.rowId), [recentId])
})

for (const [product, mountTrajectory] of trajectories) test(`${product} shows cache counts for the selected model call only`, t => {
  const previous = globalThis.document, document = documentFixture()
  globalThis.document = document
  const container = document.createElement('div')
  document.body.append(container)
  const noop = () => {}
  const trajectory = mountTrajectory(container, { viewport: noop, search: noop, retry: noop, answer: noop, cancel: noop })
  t.after(() => { trajectory.dispose(); if (previous === undefined) delete globalThis.document; else globalThis.document = previous })

  const exchanges = [
    { id: 'first', blocks: [], usage: { inputTokens: 1234, outputTokens: 45, cachedInputTokens: 0, uncachedInputTokens: 1234 } },
    { id: 'second', blocks: [], usage: { cachedInputTokens: 1024 } },
    { id: 'third', blocks: [], usage: { inputTokens: 5678, outputTokens: 30 } },
  ]
  trajectory.update({
    runs: [traceRun('first')], loading: false,
    events: new Map([['first', exchanges.flatMap(({ id }, index) => [modelStarted(id, index * 2), operationObserved(id, index * 2 + 1)])]]),
    views: new Map([['first', { ...projection('first', ''), exchanges }]]),
  })
  const modelRows = () => container.querySelectorAll('.trajectory-row[data-role="assistant"]')
  const cacheFields = () => container.querySelectorAll('.trajectory-detail-fields dt').filter(field => field.textContent === '输入缓存')
  assert.equal(modelRows().length, 3)
  modelRows()[0].click()
  assert.deepEqual(cacheFields().map(field => field.nextElementSibling.textContent), ['命中 0 tokens · 未命中 1,234 tokens'])
  modelRows()[1].click()
  assert.deepEqual(cacheFields().map(field => field.nextElementSibling.textContent), ['命中 1,024 tokens'])
  modelRows()[2].click()
  assert.deepEqual(cacheFields(), [])
})

test('native trajectory summaries remain searchable while a missing structured inspector shows status and metadata', t => {
  const f = fixture(t, { runs: [traceRun('first')], position: { viewMode: 'runs' } })
  f.state.events.set('first', [modelStarted('exchange', 0), operationObserved('exchange', 2)])
  f.state.views.clear(); f.state.traceLoading = { total: 1, loaded: 0, pending: 1, failed: 0, states: new Map([['first', 'loading']]), errors: new Map() }; f.panel.render()
  const row = f.find('.trajectory-row[data-role="assistant"]'); assert.match(row.textContent, /Answer first/); row.click()
  const inspector = f.find('.trajectory-inspector')
  assert.match(inspector.querySelector('.native-display-missing').textContent, /正在读取原生模型展示/)
  assert.doesNotMatch(inspector.textContent, /Answer first/); assert.match(inspector.textContent, /deepseek-chat|chat-completions/)
  assert.equal(inspector.querySelector('.protocol-turn'), null)
  f.state.traceLoading.states.set('first', 'failed'); f.panel.render()
  assert.match(inspector.querySelector('.native-display-missing').textContent, /原生模型展示暂不可用/)
  assert.doesNotMatch(inspector.textContent, /Answer first/)
  f.state.events.set('first', []); f.panel.render(); f.find('.trajectory-row[data-role="assistant"]').click()
  assert.match(inspector.querySelector('.native-display-missing').textContent, /原生模型展示暂不可用/)
  assert.doesNotMatch(inspector.textContent, /Answer first/)
})

test('a bounded native trajectory inspector keeps its truncation notice without rendering aggregate saved output', t => {
  const saved = `Flattened saved beginning NEEDLE ${'unbounded '.repeat(6000)}Saved end`
  const f = fixture(t, { runs: [traceRun('first', 'completed', { output: saved })], position: { viewMode: 'runs' } })
  f.state.events.set('first', [modelStarted('exchange', 0), operationObserved('exchange', 2)])
  f.state.views.set('first', { ...projection('first', 'Bounded native tail'), exchanges: [
    { id: 'display-limit', blocks: [{ id: 'display-limit', type: 'harness.display_limit', text: 'Native display content is truncated.' }] },
    ...projection('first', 'Bounded native tail').exchanges,
  ] }); f.panel.render()
  f.find('.trajectory-row[data-role="assistant"]').click()
  const inspector = f.find('.trajectory-inspector')
  assert.match(inspector.textContent, /Bounded native tail/)
  assert.equal(inspector.querySelector('.native-notice').textContent, 'Native display content is truncated.')
  assert.doesNotMatch(inspector.textContent, /Flattened saved beginning|unbounded|Saved end|已保存最终回复/)
  const input = f.find('.trajectory-search input'); input.value = 'NEEDLE'; input.dispatch('input')
  assert.ok(f.find('.trajectory-row[data-role="assistant"]'), 'derived search still finds complete saved text')
})

test('search preserves the selected row and scroll, indexes omitted content and reports unfinished reads', t => {
  const f = fixture(t, { runs: [traceRun('first')], position: { viewMode: 'runs' } })
  f.state.events.set('first', [modelStarted('exchange', 1), operationObserved('exchange', 2)])
  f.state.views.set('first', projection('first', `${'Long output '.repeat(40)}UNIQUE needle`)); f.panel.render()
  f.find('.trajectory-row[data-role="assistant"]').click()
  const selection = f.find('.trajectory-row[aria-selected="true"]').dataset.rowId, scroll = f.find('.trajectory-scroll')
  scroll.scrollTop = 123
  const input = f.find('.trajectory-search input'); input.value = 'unique NEEDLE'; input.dispatch('input')
  assert.equal(f.find('.trajectory-group').querySelectorAll('.trajectory-row').length, 1)
  assert.ok(f.calls.some(([kind, query]) => kind === 'search' && query === 'unique NEEDLE'))
  input.value = ''; input.dispatch('input'); assert.equal(scroll.scrollTop, 123)
  assert.equal(f.find('.trajectory-row[aria-selected="true"]').dataset.rowId, selection)
  f.state.traceLoading = { total: 1, loaded: 0, pending: 1, failed: 0, states: new Map([['first', 'loading']]), errors: new Map() }
  input.value = 'missing'; input.dispatch('input')
  assert.match(f.find('.run-history-empty').textContent, /正在搜索其余历史/)
  assert.doesNotMatch(f.find('.run-history-empty').textContent, /没有匹配/)
  input.dispatch('keydown', { key: 'Escape' }); assert.equal(input.value, '')
  input.value = 'UNIQUE'; input.dispatch('input')
  f.find('.trajectory-bar[data-role="user"]').click()
  assert.equal(input.value, '', 'timeline navigation clears a filter hiding its target')
  assert.equal(f.find('.trajectory-row[aria-selected="true"]').dataset.role, 'user')
})

test('inspector scroll survives hidden output updates without zero-size writes', t => {
  const f = fixture(t, { runs: [traceRun('first')], position: { viewMode: 'runs' } })
  f.state.events.set('first', [modelStarted('exchange', 1), operationObserved('exchange', 2)])
  f.panel.render(); f.find('.trajectory-row[data-role="assistant"]').click()
  const inspector = f.find('.trajectory-inspector')
  inspector.scrollTop = 230; inspector.dispatch('scroll')
  f.panel.element.hidden = true; inspector.scrollTop = 0
  f.state.views.set('first', projection('first', 'New hidden output', 'committed', 2)); f.panel.render()
  assert.equal(inspector.scrollTop, 0, 'hidden detail does not write layout')
  f.panel.element.hidden = false; f.panel.render()
  assert.equal(inspector.scrollTop, 230)
})

test('row keyboard selection and literal text keep safe content out of HTML', t => {
  const payload = '<img src=x onerror="attack()">'
  const f = fixture(t, { runs: [traceRun('first')], position: { viewMode: 'runs' } })
  f.state.events.set('first', [modelStarted('exchange', 1), operationObserved('exchange', 2),
    { kind: 'tool-started', requestId: 'literal', name: 'bash', command: payload, at: traceAt(2) },
    { kind: 'tool-observed', requestId: 'literal', name: 'bash', exitCode: 0, signal: null, stdout: '<script>attack()</script>', truncated: false, at: traceAt(3) }])
  f.state.views.set('first', projection('first', payload)); f.panel.render()
  const first = f.find('.trajectory-row'); first.dispatch('keydown', { key: 'ArrowDown' })
  assert.equal(f.find('.trajectory-row[aria-selected="true"]').dataset.role, 'assistant')
  assert.ok(f.find('.trajectory-inspector .native-text').textContent.includes(payload)); assert.equal(f.find('.trajectory-inspector .native-text').querySelectorAll('img, script, svg, iframe').length, 0)
  f.find('.trajectory-row[aria-selected="true"]').dispatch('keydown', { key: 'End' })
  assert.equal(f.find('.trajectory-row[aria-selected="true"]').dataset.role, 'tool')
  assert.equal(f.find('.tool-command').textContent, `$ ${payload}`); assert.equal(f.find('.tool-call').querySelectorAll('img, script, svg, iframe').length, 0)
  f.find('.trajectory-inspector').dispatch('keydown', { key: 'Escape' }); assert.equal(f.find('.trajectory-inspector').hidden, true)
})

for (const status of ['failed', 'cancelled', 'interrupted']) test(`${status} runs keep dialogue notices brief and link to the matching record`, t => {
  const item = { ...run('terminal', status, 'node-first'), error: 'Detailed provider diagnostic' }
  const f = fixture(t, { runs: [run('first'), item], position: { focusedRunId: item.id } })
  f.state.notice = status === 'failed' ? `本次运行失败：${item.error}` : status === 'cancelled' ? '本次运行已取消。' : '本次运行意外中断，请重新发送。'
  f.panel.render()
  const notice = f.find('.pane-notice')
  assert.equal(notice.hidden, false); assert.doesNotMatch(notice.textContent, /Detailed provider diagnostic/)
  assert.equal(f.find('.transcript').querySelectorAll('.run-card').length, 0)
  assert.equal(f.find('.transcript').querySelectorAll('.protocol-turn').length, 1, 'terminal runs do not become assistant turns')
  notice.querySelector('[data-show-run]').click()
  assert.equal(f.history().getAttribute('aria-selected'), 'true')
  const card = f.find('.trajectory-row[aria-selected="true"]')
  assert.equal(card.dataset.runId, item.id); assert.match(f.find('.trajectory-inspector').textContent, /Detailed provider diagnostic/)
  assert.ok(f.calls.some(([kind, id]) => kind === 'focus' && id === item.id))
  assert.equal(f.state.position.viewNodeId, 'node-first'); assert.equal(f.state.draft, 'Unsent draft')
})

test('a cancelled long input keeps the Run status and clipping notice when there is no saved response', async t => {
  const { projectProtocolRecords } = await import('../packages/app-harness/dist/core/protocol-agents/projection.js')
  const { projectHistoryPage } = await import('../packages/app-harness/dist/core/protocol-agents/history.js')
  const item = traceRun('long', 'cancelled', { input: 'x'.repeat(17_500) })
  const reads = []
  const f = fixture(t, { runs: [item], path: [], position: { viewNodeId: null }, readHistory: async (id, query) => {
    reads.push([id, query.toString()])
    if (query.has('activity')) throw new Error('view-unavailable')
    return projectHistoryPage(item, [], false)
  } })
  const exchanges = projectProtocolRecords('chat-completions', [{ id: 'request', kind: 'request',
    payload: { messages: [{ role: 'user', content: item.input }] } }])
  f.state.views.set(item.id, { ...projection(item.id, ''), exchanges })
  f.panel.render()
  await new Promise(resolve => setImmediate(resolve))
  const transcript = f.find('.transcript')
  assert.equal(transcript.hidden, false)
  assert.match(transcript.textContent, /已取消 · 已保留未完成内容/)
  assert.equal(f.find('.protocol-turn').textContent, '当前仅显示部分内容。')
  assert.equal(transcript.querySelector('.node-actions'), null)
  assert.deepEqual(reads, [[item.id, 'activity=1'], [item.id, 'history=1']])
})

for (const status of ['failed', 'cancelled', 'interrupted']) for (const parentNodeId of [null, 'node-first'])
  test(`${status} partial output remains visible at ${parentNodeId ?? 'the root'} without becoming a successful conversation node`, t => {
    const item = run('partial', 'running', parentNodeId), unrelated = run('unrelated', status, 'another-parent')
    const f = fixture(t, { runs: [run('first'), item, unrelated], path: parentNodeId ? undefined : [],
      position: { viewNodeId: parentNodeId, focusedRunId: item.id, follow: { runId: item.id, parentNodeId } } })
    f.state.views.set(item.id, projection(item.id, 'Received private-api-key', 'provisional'))
    f.state.views.set(unrelated.id, projection(unrelated.id, 'Different branch partial'))
    f.panel.render()
    const turn = f.find('.protocol-turn[data-run-id="partial"]')
    item.status = status
    f.state.position.follow = undefined
    f.panel.render()
    assert.equal(f.find('.protocol-turn[data-run-id="partial"]'), turn, 'settlement keeps the existing visible frame during the committed read')
    const diagnostic = projection(item.id, 'Received [redacted]', 'committed', 3)
    diagnostic.exchanges[0].nativeState = { type: 'chat.state', diagnostic: true, partial: true }
    f.state.views.set(item.id, diagnostic)
    f.panel.render()
    const transcript = f.find('.transcript')
    assert.equal(transcript.hidden, false)
    assert.match(transcript.textContent, /Received \[redacted\]/)
    assert.doesNotMatch(transcript.textContent, /private-api-key|Different branch partial/)
    assert.match(transcript.textContent, new RegExp(`${status === 'failed' ? '运行失败' : status === 'cancelled' ? '已取消' : '意外中断'} · 已保留未完成内容`))
    assert.equal(transcript.querySelector('.protocol-turn[data-run-id="unrelated"]'), null)
    assert.equal(transcript.querySelectorAll('.node-actions').length, parentNodeId ? 1 : 0, 'partial content adds no successful-node continuation actions')
    assert.equal(item.resultNodeId, undefined)
    assert.equal(f.state.position.viewNodeId, parentNodeId)
    assert.equal(f.state.draft, 'Unsent draft')
    f.panel.dispose(); f.mount()
    assert.match(f.find('.transcript').textContent, /Received \[redacted\]/)
    assert.match(f.find('.transcript').textContent, /已保留未完成内容/)
  })

test('a slight upward scroll pauses follow without showing a shortcut until the bottom is farther away', t => {
  const f = fixture(t)
  const transcript = f.find('.transcript'), latest = f.find('.follow-latest')
  transcript.scrollTop = transcript.scrollHeight - transcript.clientHeight - 16
  const pause = transcript.scrollTop
  transcript.dispatch('scroll')
  assert.equal(latest.hidden, true)
  transcript.scrollHeight += 200
  f.state.views.set('first', projection('first', 'More output', 'committed', 2)); f.panel.render()
  assert.equal(transcript.scrollTop, pause)
  assert.equal(latest.hidden, false)
  assert.equal(latest.getAttribute('aria-label'), '回到底部')
  assert.equal(latest.classList.contains('has-activity'), false, 'reloading committed history is not fresh activity')
  f.history().click(); assert.equal(latest.hidden, true)
  f.dialogue().click(); assert.equal(latest.hidden, false)
  latest.click()
  assert.equal(transcript.scrollTop, transcript.scrollHeight)
  assert.equal(latest.hidden, true); assert.equal(f.document.activeElement, transcript)
  transcript.scrollTop = 13; transcript.dispatch('scroll')
  assert.equal(latest.hidden, false)
  transcript.scrollTop = transcript.scrollHeight - transcript.clientHeight; transcript.dispatch('scroll')
  assert.equal(latest.hidden, true)
  f.state.views.set('first', projection('first', 'Even more output', 'committed', 3)); f.panel.render()
  assert.equal(transcript.scrollTop, transcript.scrollHeight)
})

test('opening a tall reasoning block pauses follow even before the next frame or scroll event', t => {
  const f = fixture(t), transcript = f.find('.transcript')
  const view = { ...projection('first', '', 'committed', 2), exchanges: [{ id: 'exchange', blocks: [
    { id: 'thinking', type: 'chat.reasoning_content', text: 'A long thought' },
  ] }] }
  f.state.views.set('first', view); f.panel.render()
  const toggle = f.find('.native-reasoning-toggle'), jump = f.find('.follow-latest')
  toggle.addEventListener('click', () => { transcript.scrollHeight = toggle.getAttribute('aria-expanded') === 'true' ? 4000 : 1800 })
  toggle.click()
  assert.equal(jump.hidden, false)
  assert.equal(jump.title, '回到底部')
  assert.equal(jump.classList.contains('has-activity'), false)
  toggle.click()
  assert.equal(jump.hidden, true)
})

test('an expanded preview stays in place when a long saved reasoning field arrives asynchronously', async t => {
  const { projectHistoryPage, projectHistoryPart } = await import('../packages/app-harness/dist/core/protocol-agents/history.js')
  const { projectProtocolRecords } = await import('../packages/app-harness/dist/core/protocol-agents/projection.js')
  const item = traceRun('first'), thought = 'thought '.repeat(5000)
  const record = { id: 'response', seq: 10, kind: 'response', exchangeId: 'e',
    payload: { choices: [{ message: { reasoning_content: thought, content: 'Final' }, finish_reason: 'stop' }] } }
  const f = fixture(t, { runs: [item], readHistory: async (_id, params) => {
    if (params.has('activity')) throw new Error('view-unavailable')
    return params.has('record')
      ? projectHistoryPart(item, record, Number(params.get('block')), Number(params.get('part')), Number(params.get('offset')))
      : projectHistoryPage(item, [record], false)
  } })
  f.state.views.set('first', { ...projection('first', '', 'committed', 2), exchanges: projectProtocolRecords('chat-completions', [record]) })
  f.panel.render()
  await new Promise(resolve => setImmediate(resolve))
  const transcript = f.find('.transcript'), body = f.find('.native-reasoning-body'), jump = f.find('.follow-latest')
  transcript.measureScroll = () => body.textContent.length >= thought.trim().length ? 5000 : 1800
  const position = transcript.scrollTop
  f.find('.native-reasoning-toggle').click()
  assert.equal(jump.hidden, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(transcript.scrollHeight, 5000)
  assert.equal(transcript.scrollTop, position)
  assert.equal(jump.hidden, false)
  assert.equal(jump.classList.contains('has-activity'), false)
  f.panel.render()
  assert.equal(transcript.scrollTop, position)
})

test('a disclosure compensates for a shifted control and resizing to fit hides the arrow without a model event', t => {
  const previous = globalThis.ResizeObserver
  const observers = new Map()
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback }
    observe(element) { this.target = element; observers.set(element, this.callback) }
    disconnect() { observers.delete(this.target) }
  }
  t.after(() => { if (previous) globalThis.ResizeObserver = previous; else delete globalThis.ResizeObserver })
  const f = fixture(t, { initialScroll: { dialogue: 400 } })
  const transcript = f.find('.transcript'), jump = f.find('.follow-latest')
  f.state.views.set('first', { ...projection('first', '', 'committed', 2), exchanges: [{ id: 'exchange', blocks: [
    { id: 'tool', type: 'chat.tool_call', name: 'bash', requestId: 'call', arguments: '{}' },
  ] }] })
  f.panel.render()
  const toggle = f.find('.native-function-request .native-tool-summary')
  toggle.getBoundingClientRect = () => ({ top: (toggle.getAttribute('aria-expanded') === 'true' ? 572 : 486) - transcript.scrollTop })
  toggle.click()
  assert.equal(transcript.scrollTop, 486)
  assert.equal(toggle.getBoundingClientRect().top, 86)
  assert.equal(jump.hidden, false)
  assert.equal(jump.getAttribute('aria-label'), '回到底部')
  transcript.clientHeight = 1314
  observers.get(transcript)()
  assert.equal(jump.hidden, true)
  transcript.clientHeight = 400
  observers.get(transcript)()
  assert.equal(jump.hidden, false)
  toggle.click()
  assert.equal(transcript.scrollTop, 400)
  f.panel.dispose()
  assert.equal(observers.has(transcript), false)
})

test('the shortcut distinguishes live activity from layout changes and resets after returning to the bottom', t => {
  const f = fixture(t, { runs: [run('live', 'running')], path: [], position: { viewNodeId: null } })
  const transcript = f.find('.transcript'), jump = f.find('.follow-latest')
  f.state.views.set('live', projection('live', 'One', 'provisional'))
  f.panel.render()
  transcript.scrollTop = 200
  transcript.dispatch('scroll')
  assert.equal(jump.hidden, false)
  assert.equal(jump.classList.contains('has-activity'), false)
  f.state.runs = [...f.state.runs]
  f.state.views.set('live', { ...f.state.views.get('live') })
  f.panel.render()
  assert.equal(jump.classList.contains('has-activity'), false, 'same revision after relayout')
  f.state.views.set('live', projection('live', 'One two', 'provisional', 2))
  f.panel.render()
  assert.equal(jump.classList.contains('has-activity'), true)
  assert.equal(jump.getAttribute('aria-label'), '有新动态，回到底部')
  assert.equal(jump.title, jump.getAttribute('aria-label'))
  f.history().click()
  assert.equal(jump.hidden, true)
  f.dialogue().click()
  assert.equal(jump.classList.contains('has-activity'), true)
  jump.click()
  assert.equal(jump.hidden, true)
  assert.equal(jump.classList.contains('has-activity'), false)
  transcript.scrollTop = 200
  transcript.dispatch('scroll')
  assert.equal(jump.getAttribute('aria-label'), '回到底部')
  f.state.runs = [{ ...run('live', 'running'), revision: 2 }]
  f.panel.render()
  assert.equal(jump.classList.contains('has-activity'), true)
  transcript.scrollTop = 1400
  transcript.dispatch('scroll')
  assert.equal(jump.classList.contains('has-activity'), false)
})

test('following the reasoning tail never moves a transcript anchored inside the block', t => {
  const f = fixture(t, { runs: [run('live', 'running')], path: [], position: { viewNodeId: null }, initialScroll: { dialogue: 350 } })
  const frame = revision => {
    const view = projection('live', '', 'provisional', revision)
    view.exchanges[0].blocks = [{ id: 'thinking', type: 'chat.reasoning_content', text: 'Reasoning ' + revision }]
    f.state.views.set('live', view)
    f.panel.render()
  }
  frame(1)
  const transcript = f.find('.transcript'), body = f.find('.native-reasoning-body')
  body.clientHeight = 240
  body.scrollHeight = 700
  f.find('.native-reasoning-toggle').click()
  const text = body.querySelector('.native-text')
  f.document.elementFromPoint = () => text
  text.getBoundingClientRect = () => ({ top: 400 - transcript.scrollTop - body.scrollTop })
  body.scrollHeight += 120
  frame(2)
  assert.equal(body.scrollTop, body.scrollHeight)
  assert.equal(transcript.scrollTop, 350)
})

test('opening live reasoning keeps clipped frames streaming until the transcript itself is scrolled up', t => {
  const f = fixture(t, { runs: [run('live', 'running')], path: [], position: { viewNodeId: null } })
  const frame = revision => {
    const view = projection('live', '', 'provisional', revision)
    view.exchanges[0].blocks = [{ id: 'thinking', type: 'chat.reasoning_content', text: 'Reasoning ' + revision }]
    if (revision > 1) view.exchanges.unshift({ id: 'display-limit', blocks: [{ id: 'limit', type: 'harness.display_limit', text: '早期内容' }] })
    f.state.views.set('live', view)
    f.panel.render()
  }
  frame(1)
  const transcript = f.find('.transcript'), fold = f.find('.native-reasoning-toggle'), body = f.find('.native-reasoning-body')
  transcript.scrollTop = transcript.scrollHeight - transcript.clientHeight
  transcript.dispatch('scroll')
  transcript.measureScroll = () => body.hidden ? 1800 : 2040
  fold.click()
  frame(2)
  assert.equal(body.textContent, 'Reasoning 2')
  assert.equal(f.find('.follow-latest').hidden, true)
  transcript.scrollTop = 300; transcript.dispatch('scroll')
  frame(3)
  assert.equal(body.textContent, 'Reasoning 2')
  f.find('.follow-latest').click()
  assert.equal(body.textContent, 'Reasoning 3')
  transcript.scrollTop = 400; transcript.dispatch('scroll')
  frame(4)
  assert.equal(body.textContent, 'Reasoning 3')
  transcript.scrollTop = transcript.scrollHeight - transcript.clientHeight; transcript.dispatch('scroll')
  assert.equal(body.textContent, 'Reasoning 4')
  assert.equal(fold.getAttribute('aria-expanded'), 'true')
})

test('settlement keeps visible progress readable while another panel folds the same turn and shows its real duration', t => {
  const f = fixture(t, { runs: [traceRun('live', 'running')],
    path: [{ id: 'node-live', input: 'Question', output: '', sourceRunId: 'live' }] })
  const reading = f.mount({ dialogue: 350 }, 'reading')
  const transcript = f.find('.transcript')
  const step = id => ({ id, nativeState: { type: 'chat.state', finishReason: 'tool_calls' }, blocks: [
    { id: 'thought', type: 'chat.reasoning_content', text: 'Inspect' },
    { id: 'request', type: 'chat.tool_call', requestId: 'call', name: 'bash', arguments: '{}' },
  ] })
  const text = (id, value) => ({ id, blocks: [{ id, type: 'chat.content', text: value }] })
  const exchanges = [step('before'), text('progress', 'Checking files'), step('after'), text('answer', 'Final answer')]
  const render = (status, revision) => {
    f.state.views.set('live', { ...projection('live', '', status, revision), exchanges })
    f.panel.render(); reading.render()
  }
  render('provisional', 2)
  const progress = f.find('[data-block-id="progress"]')
  assert.equal(f.panel.element.querySelectorAll('.native-activity').length, 2)
  transcript.scrollTop = 350; transcript.dispatch('scroll')
  f.document.elementFromPoint = () => progress
  progress.getBoundingClientRect = () => {
    const top = (progress.closest('.native-activity-body') ? 420 : 380) - transcript.scrollTop
    return { top, bottom: top + 35, height: 35 }
  }
  transcript.getBoundingClientRect = () => ({ top: 0, bottom: 400, height: 400, width: 640, left: 0 })
  f.state.runs = [traceRun('live')]
  render('committed', 3)
  const toggle = f.find('.native-activity-toggle'), body = f.find('.native-activity-body')
  assert.equal(f.panel.element.querySelectorAll('.native-activity').length, 1)
  assert.equal(body.querySelectorAll('.native-activity').length, 2)
  assert.match(toggle.textContent, /已用时 10 s/)
  assert.ok(body.contains(progress)); assert.equal(body.hidden, false)
  assert.equal(progress.getBoundingClientRect().top, 30)
  assert.equal(f.panel.element.querySelector('.native-activity-body').hidden, true)
  assert.equal(body.contains(f.find('[data-block-id="answer"]')), false)
  toggle.click()
  f.state.events.set('live', [])
  render('committed', 4)
  assert.equal(body.hidden, true, 'a later refresh respects the manual fold')
  f.panel.dispose()
})

test('a retained visible line stays in place when a preceding turn grows while reading', t => {
  const f = fixture(t, { runs: [run('first'), run('live', 'running', 'node-first')], initialScroll: { dialogue: 250 } })
  f.state.views.set('live', projection('live', 'Retained line', 'provisional')); f.panel.render()
  const transcript = f.find('.transcript'), line = f.find('[data-run-id="live"] .native-text p')
  const previous = f.find('[data-run-id="first"] .native-text')
  f.document.caretPositionFromPoint = () => ({
    offsetNode: line.firstChild,
    getClientRect: () => ({ top: (previous.textContent.includes('expanded') ? 380 : 280) - transcript.scrollTop }),
  })
  f.state.views.set('first', projection('first', 'Previous turn expanded', 'committed', 2)); f.panel.render()
  assert.equal(transcript.scrollTop, 350)
  f.panel.render()
  assert.equal(transcript.scrollTop, 350, 'the previous adjustment is applied only once')
})

test('four panes keep independent following and reading positions, and disposal removes the jump listener', t => {
  const f = fixture(t)
  const panels = [f.panel, ...[150, 420, 620].map((dialogue, index) => f.mount({ dialogue }, 'pane-' + index))]
  const transcripts = panels.map(panel => panel.element.querySelector('.transcript'))
  const jumps = panels.map(panel => panel.element.querySelector('.follow-latest'))
  f.state.views.set('first', projection('first', 'Another frame', 'committed', 2))
  for (const panel of panels) panel.render()
  assert.deepEqual(jumps.map(button => button.hidden), [true, false, false, false])
  jumps[1].click()
  assert.deepEqual(transcripts.map(value => value.scrollTop), [1800, 1800, 420, 620])
  assert.equal(panels[2].dispose().dialogue, 420)
  jumps[2].click()
  assert.equal(transcripts[2].scrollTop, 420, 'the disposed pane no longer jumps')
  transcripts[3].scrollTop = 1400
  transcripts[3].dispatch('scroll')
  assert.equal(jumps[3].hidden, true)
  panels[0].dispose(); panels[1].dispose()
})

test('each view retains its own scroll and ignores hidden or zero-size measurements', t => {
  const f = fixture(t, { initialScroll: { dialogue: 120 } })
  const transcript = f.find('.transcript'), history = f.find('.trajectory-scroll')
  assert.equal(transcript.scrollTop, 120, 'first connected render retains the supplied reading position')
  transcript.scrollTop = 240
  f.history().click()
  assert.equal(history.scrollTop, history.scrollHeight, 'first entry follows the latest record')
  history.scrollTop = 410
  f.dialogue().click()
  assert.equal(transcript.scrollTop, 240)
  transcript.scrollTop = 260
  f.history().click()
  assert.equal(history.scrollTop, 410)
  assert.deepEqual(f.panel.captureScroll(), { dialogue: 260, runs: 410 })
  f.panel.element.hidden = true; transcript.scrollTop = 0; history.scrollTop = 0
  f.state.runs = [...f.state.runs, run('background')]; f.panel.render()
  assert.deepEqual(f.panel.captureScroll(), { dialogue: 260, runs: 410 })
  f.panel.element.hidden = false; f.panel.element.clientWidth = 0
  f.state.runs = [...f.state.runs, run('resized')]; f.panel.render()
  assert.deepEqual(f.panel.captureScroll(), { dialogue: 260, runs: 410 })
  f.panel.element.clientWidth = 640
  f.panel.restoreScroll({ dialogue: 260, runs: 410 }); f.dialogue().click()
  assert.equal(transcript.scrollTop, 260)
  f.history().click(); assert.equal(history.scrollTop, 410)
})

test('initial dialogue and history offsets survive the first connected render without an explicit restore', t => {
  const f = fixture(t, { initialScroll: { dialogue: 240, runs: 410 } })
  assert.equal(f.find('.transcript').scrollTop, 240)
  f.history().click(); assert.equal(f.find('.trajectory-scroll').scrollTop, 410)
  f.dialogue().click(); assert.equal(f.find('.transcript').scrollTop, 240)
})

test('a panel restored directly to run history uses its saved offset on the first connected render', t => {
  const f = fixture(t, { position: { viewMode: 'runs' }, initialScroll: { dialogue: 240, runs: 410 } })
  assert.equal(f.find('.trajectory-scroll').scrollTop, 410)
  f.dialogue().click(); assert.equal(f.find('.transcript').scrollTop, 240)
  f.history().click(); assert.equal(f.find('.trajectory-scroll').scrollTop, 410)
})

test('closing and mounting the panel again preserves both reading positions and the selected view', t => {
  const f = fixture(t, { initialScroll: { dialogue: 240, runs: 410 } })
  f.find('.transcript').scrollTop = 280
  f.history().click(); f.find('.trajectory-scroll').scrollTop = 460
  const saved = f.panel.dispose()
  assert.deepEqual(saved, { dialogue: 280, runs: 460 })
  f.panel.element.remove()
  const reopened = f.mount(saved)
  assert.equal(f.history().getAttribute('aria-selected'), 'true')
  assert.equal(f.find('.trajectory-scroll').scrollTop, 460)
  f.dialogue().click(); assert.equal(f.find('.transcript').scrollTop, 280)
  f.history().click(); assert.equal(f.find('.trajectory-scroll').scrollTop, 460)
  assert.deepEqual(reopened.captureScroll(), saved)
})

const summarized = { id: 'compaction-1', sessionId: 'session', coveredNodeId: 'node-first', instructionVersion: 1, modelId: 'model', modelRevision: 1,
  protocolId: 'chat-completions', tokensBefore: 152_000, tokensAfter: 1_800, createdAt: 'now' }

test('the context details offer compaction for the viewed node and follow its status', t => {
  const f = fixture(t)
  const section = f.find('.context-compaction'), start = f.find('[data-compact-context]'), stop = f.find('[data-cancel-compaction]')
  const detail = f.find('.context-compaction-detail'), usage = f.find('.context-usage')
  const show = compaction => { f.state.compaction = compaction; f.panel.render() }
  assert.equal(section.hidden, true, 'a device that reports no status offers nothing')

  show({ state: 'none' })
  assert.equal(section.hidden, false)
  assert.equal(start.hidden, false); assert.equal(start.textContent, '压缩上下文'); assert.equal(stop.hidden, true)
  assert.match(detail.textContent, /压缩为一份摘要/)
  start.click()
  assert.deepEqual(f.calls.at(-1), ['compact'])

  show({ state: 'running', startedAt: 'now' })
  assert.equal(start.hidden, true); assert.equal(stop.hidden, false)
  assert.match(detail.textContent, /正在压缩上下文/)
  assert.equal(usage.dataset.compaction, 'running')
  stop.click()
  assert.deepEqual(f.calls.at(-1), ['cancel-compaction'])

  show({ state: 'completed', compaction: summarized })
  assert.equal(start.hidden, true); assert.equal(stop.hidden, true)
  assert.match(detail.textContent, /约 1,800 tokens，替代此前约 152,000 tokens/)

  show({ state: 'failed', code: 'context-compaction-failed', category: 'refused-response', failedAt: 'now' })
  assert.equal(start.hidden, false); assert.equal(start.textContent, '重试压缩')
  assert.match(detail.textContent, /模型拒绝生成摘要/)
  assert.equal(section.dataset.state, 'failed')
  show({ state: 'failed', code: 'context-compaction-failed', category: 'future-category', failedAt: 'now' })
  assert.match(detail.textContent, /请稍后重试/)

  // Nothing is offered at the session start, for read-only sessions or while the location loads.
  for (const change of [{ position: { viewNodeId: null } }, { session: { ...f.state.session, archivedAt: 'now' } },
    { session: { ...f.state.session, historyMode: 'dialogue-v1' } }, { loading: true }]) {
    const previous = { position: f.state.position, session: f.state.session, loading: f.state.loading }
    Object.assign(f.state, change, { compaction: { state: 'none' } }); f.panel.render()
    assert.equal(section.hidden, true, JSON.stringify(Object.keys(change)))
    Object.assign(f.state, previous)
  }
  show({ state: 'none' })
  const count = f.calls.length
  f.panel.dispose()
  start.click(); stop.click()
  assert.equal(f.calls.length, count, 'a disposed panel removed its listeners')
})

test('a turn that started from a summary is marked, and the marker keeps its element across renders', t => {
  const runs = [run('first'), { ...run('second'), compactionId: 'compaction-1' }]
  const f = fixture(t, { runs, position: { viewNodeId: 'node-second' }, path: [
    { id: 'node-first', input: 'First input', output: 'First answer', sourceRunId: 'first' },
    { id: 'node-second', parentId: 'node-first', input: 'Second input', output: 'Second answer', sourceRunId: 'second' }] })
  f.state.views.set('second', projection('second', 'Second answer'))
  f.state.summaries = new Map()
  f.panel.render()
  const transcript = f.find('.transcript')
  const markers = () => transcript.children.filter(node => node.className === 'compaction-marker')
  assert.equal(markers().length, 1)
  const marker = markers()[0]
  assert.equal(marker.tagName, 'details')
  assert.equal(marker.children[0].textContent, '此前内容已压缩为摘要')
  assert.equal(marker.children[1].textContent, '正在读取摘要…')
  // The marker stands between the earlier turn and the turn that started from the summary.
  const order = transcript.children.map(node => node.className)
  const at = order.indexOf('compaction-marker')
  assert.ok(at > order.indexOf('message user') && at < order.lastIndexOf('message user'))
  assert.equal(transcript.children.filter(node => node.className === 'message user').length, 2, 'earlier turns stay visible')

  marker.open = true
  f.state.summaries = new Map([['compaction-1', 'The user set up the project.\nTests pass.']])
  f.panel.render()
  assert.equal(markers()[0], marker, 'the same element is retained')
  assert.equal(marker.open, true)
  assert.equal(marker.children[1].textContent, 'The user set up the project.\nTests pass.')
  f.state.summaries = new Map([['compaction-1', null]])
  f.panel.render()
  assert.equal(marker.children[1].textContent, '摘要暂时无法读取。')
})

test('a submission waiting for a summary and a context-limit refusal each show their state and next steps', t => {
  const f = fixture(t)
  const status = f.find('.run-status'), notice = f.find('.pane-notice')
  Object.assign(f.state, { busy: true, compacting: true }); f.panel.render()
  assert.equal(status.textContent, '正在压缩上下文')
  Object.assign(f.state, { compacting: false }); f.panel.render()
  assert.equal(status.textContent, '正在处理')

  Object.assign(f.state, { busy: false, notice: '对话已超出所选模型的上下文上限。', contextLimit: true, compaction: { state: 'none' } }); f.panel.render()
  const buttons = () => notice.children.filter(node => node.tagName === 'button')
  assert.deepEqual(buttons().map(button => button.textContent), ['压缩上下文', '从更早的节点继续'])
  assert.equal(f.find('.message-input').value, 'Unsent draft', 'the refused input stays in the draft')
  buttons()[0].click()
  assert.deepEqual(f.calls.at(-1), ['compact'])
  buttons()[1].click()
  assert.equal(f.find('.conversation-tree-panel').hidden, false, 'the branch overview opens at the viewed node')

  // With a summary already in place only the earlier-node route remains; other notices get no actions.
  Object.assign(f.state, { compaction: { state: 'completed', compaction: summarized } }); f.panel.render()
  assert.deepEqual(buttons().map(button => button.textContent), ['从更早的节点继续'])
  Object.assign(f.state, { contextLimit: false, notice: '其他提示' }); f.panel.render()
  assert.deepEqual(buttons(), [])
})

test('a waiting ask_user question shows its options above the composer and a chosen option is sent as the answer', t => {
  const f = fixture(t)
  const panel = f.find('.question-panel'), input = f.find('.message-input'), send = f.find('.send-button')
  assert.equal(panel.hidden, true)
  f.state.question = { runId: 'first', requestId: 'q', question: 'Which database?', options: ['SQLite', 'PostgreSQL'] }
  f.state.answering = false
  f.panel.render()
  assert.equal(panel.hidden, false)
  assert.equal(f.find('.question-text').textContent, 'Which database?')
  assert.equal(input.getAttribute('placeholder'), '随心输入，或输入 / 选择 Skill')
  assert.equal(send.getAttribute('aria-label'), '发送消息')
  const answer = f.find('.question-answer')
  assert.equal(answer.value, ''); assert.equal(input.value, 'Unsent draft')
  answer.value = 'new answer'; answer.dispatch('input')
  answer.dispatch('keydown', { key: 'Enter', isComposing: true })
  answer.dispatch('keydown', { key: 'Enter', shiftKey: true })
  assert.equal(f.calls.some(call => call[0] === 'answer'), false)
  answer.dispatch('keydown', { key: 'Enter' })
  assert.deepEqual(f.calls.filter(call => call[0] === 'answer'), [['answer', 'new answer']])
  assert.equal(input.value, 'Unsent draft')
  const options = f.find('.question-options').querySelectorAll('button')
  assert.deepEqual(options.map(button => button.textContent), ['SQLite', 'PostgreSQL'])
  options[1].click()
  assert.deepEqual(f.calls.filter(call => call[0] === 'answer'), [['answer', 'new answer'], ['answer', 'PostgreSQL']])
  f.state.answering = true; f.panel.render()
  assert.ok(f.find('.question-options').querySelectorAll('button').every(button => button.disabled))
  delete f.state.question; f.state.answering = false; f.panel.render()
  assert.equal(panel.hidden, true)
  assert.equal(input.getAttribute('placeholder'), '随心输入，或输入 / 选择 Skill')
  assert.equal(send.getAttribute('aria-label'), '发送消息')
})

test('a click or submit before the panel redraws cannot answer a newer question or start a Run', t => {
  const f = fixture(t)
  const first = { runId: 'first', operationId: 'op-1', requestId: 'reused', question: 'Choose?', options: ['Yes', 'No'] }
  f.state.question = first
  f.panel.render()
  // Another device answered. Events arrived, but the controller is still awaiting the matching view.
  f.state.question = { ...first, operationId: 'op-2' }
  const old = f.find('.question-options button')
  old.click()
  assert.equal(f.calls.some(call => call[0] === 'answer'), false)
  assert.notEqual(f.find('.question-options button'), old)
  f.state.question = { ...first, operationId: 'op-3' }
  f.find('.composer').dispatch('submit')
  delete f.state.question
  f.find('.composer').dispatch('submit')
  assert.equal(f.calls.some(call => call[0] === 'submit'), false)
  assert.equal(f.find('.message-input').value, 'Unsent draft')
  assert.equal(f.find('.question-panel').hidden, true)
})

test('even a small scroll pause exposes a held live frame when actual new output arrives', t => {
  const f = fixture(t, { runs: [run('live', 'running')], path: [], position: { viewNodeId: null } })
  const transcript = f.find('.transcript'), jump = f.find('.follow-latest')
  f.state.views.set('live', projection('live', 'Initial text', 'provisional'))
  f.panel.render()
  transcript.scrollTop = transcript.scrollHeight - transcript.clientHeight - 12
  transcript.dispatch('scroll')
  assert.equal(jump.hidden, true)
  const next = projection('live', 'New text', 'provisional', 2)
  next.exchanges.unshift({ id: 'display-limit', blocks: [{ id: 'limit', type: 'harness.display_limit', text: 'limit' }] })
  f.state.views.set('live', next)
  f.panel.render()
  assert.match(transcript.textContent, /Initial text/)
  assert.equal(jump.hidden, false)
  assert.equal(jump.classList.contains('has-activity'), true)
  jump.click()
  assert.equal(jump.hidden, true)
  assert.match(transcript.textContent, /New text/)
})

function inboxPanel(t) {
  const live = run('live', 'running', 'node-first')
  const f = fixture(t, { runs: [run('first'), live], position: { focusedRunId: live.id } })
  const inbox = { id: 'chain', activeRunId: live.id, currentNodeId: 'node-first', revision: 9 }
  const selected = { run: live, inbox }
  f.state.destination = { mode: 'queue', selected, choices: [selected] }
  f.state.inbox = { inboxes: [inbox], messages: [] }
  f.state.views.set('live', projection('live', 'Working', 'provisional'))
  f.find('form').requestSubmit = () => f.find('form').dispatch('submit')
  f.panel.render()
  return { ...f, live, inbox, selected, input: f.find('.message-input'), action: name => f.find(`[data-inbox-action="${name}"]`) }
}

test('keyboard and buttons distinguish queue, steer, parallel, IME and the independent question controls', t => {
  const f = inboxPanel(t), { input } = f
  assert.equal(f.find('.send-button').getAttribute('aria-label'), '排到下一轮')
  assert.equal(input.dispatch('keydown', { key: 'Enter', shiftKey: true }).defaultPrevented, false)
  assert.equal(input.dispatch('keydown', { key: 'Enter', isComposing: true }).defaultPrevented, false)
  input.dispatch('keydown', { key: 'Enter' })
  input.dispatch('keydown', { key: 'Enter', metaKey: true })
  input.dispatch('keydown', { key: 'Enter', ctrlKey: true })
  f.action('steer').click()
  f.action('parallel').click()
  f.state.question = { runId: 'live', operationId: 'p', requestId: 'r', question: 'Where?', options: [] }
  f.panel.render()
  input.dispatch('keydown', { key: 'Enter' })
  assert.deepEqual(f.calls.filter(call => call[0] === 'submit'), [['submit'], ['submit', 'steer'], ['submit', 'steer'], ['submit', 'steer'], ['submit', 'parallel'], ['submit']])
  assert.equal(f.calls.some(call => call[0] === 'answer'), false)
  const answer = f.find('.question-answer')
  answer.value = 'Shanghai'; answer.dispatch('input')
  f.state.question = { ...f.state.question, operationId: 'next' }
  answer.dispatch('keydown', { key: 'Enter' })
  assert.equal(f.calls.some(call => call[0] === 'answer'), false)
  assert.equal(answer.value, '')
  assert.equal(input.value, 'Unsent draft')
  f.state.files = [{ id: 'file', selection: { kind: 'project-file', path: 'file.txt' } }]
  f.panel.render()
  assert.equal(f.action('steer').disabled, true)
  input.dispatch('keydown', { key: 'Enter', ctrlKey: true })
  assert.equal(f.calls.filter(call => call[0] === 'submit').length, 6, 'a blocked steer shortcut never becomes a queue submission')
})

test('queue actions use the displayed revision, retain composer text, and never send an old promotion to a new Run', async t => {
  const f = inboxPanel(t)
  const message = { id: 'm', inboxId: 'chain', revision: 2, delivery: 'queue', sequence: 1, status: 'pending', input: 'Follow-up' }
  f.state.inbox.messages.push(message)
  f.panel.render()
  f.action('edit').click()
  const editor = f.find('.inbox-editor textarea')
  assert.equal(editor.value, 'Follow-up')
  editor.value = 'Updated text'
  f.action('save').click()
  await Promise.resolve()
  assert.deepEqual(f.calls.filter(call => call[0] === 'inbox').at(-1)[1], { action: 'edit', id: 'm', revision: 2, input: 'Updated text' })
  assert.equal(f.input.value, 'Unsent draft')
  f.action('withdraw').click()
  f.action('promote').click()
  assert.deepEqual(f.calls.filter(call => call[0] === 'inbox').slice(-2), [
    ['inbox', { action: 'withdraw', id: 'm', revision: 2 }], ['inbox', { action: 'promote', id: 'm', revision: 2, runId: 'live' }],
  ])
  const stale = f.action('promote')
  f.inbox.activeRunId = 'next'; f.inbox.revision++
  stale.click()
  assert.equal(f.calls.filter(call => call[0] === 'inbox').length, 3)
  delete f.inbox.activeRunId; f.inbox.revision++; f.inbox.paused = 'failed'; f.panel.render()
  f.action('resume').click()
  assert.deepEqual(f.calls.filter(call => call[0] === 'inbox').at(-1)[1], { action: 'resume', id: 'chain', revision: 11 })
})

test('a pending selection never switches to a sibling automatically, and steer history is scoped to its Run', t => {
  const f = inboxPanel(t)
  f.state.destination = { mode: 'choose', choices: [f.selected, { run: run('another', 'running', 'node-first') }] }
  f.state.inbox = { ...f.state.inbox, messages: [{ id: 's', inboxId: 'chain', runId: 'live', delivery: 'steer', sequence: 1, status: 'responded', input: '<new direction>' },
    { id: 'hidden', inboxId: 'unrelated', runId: 'other', delivery: 'steer', sequence: 1, status: 'responded', input: 'Other branch' }] }
  f.panel.render()
  assert.equal(f.find('.send-button').disabled, true)
  const select = f.find('.inbox select')
  select.value = '1'; select.dispatch('change')
  assert.deepEqual(f.calls.at(-1), ['target', { kind: 'run', id: 'another' }])
  const guide = f.find('.steer-message')
  assert.match(guide.textContent, /已收到模型响应/)
  assert.equal(guide.querySelector('p').textContent, '<new direction>')
  assert.equal(f.panel.element.querySelectorAll('.steer-message').length, 1)
  const mapped = mapResourceIds({ inboxId: 'q', currentNodeId: 'n', activeRunId: 'r', idempotencyKey: 'key' }, id => 'scope-' + id)
  assert.deepEqual(mapped, { inboxId: 'scope-q', currentNodeId: 'scope-n', activeRunId: 'scope-r', idempotencyKey: 'key' })
})

test('accepted guidance is never withdrawable, failed delivery stays visible, and unconfirmed exits allow only withdrawal', t => {
  const f = inboxPanel(t)
  const steer = { inboxId: 'chain', delivery: 'steer', runId: 'live', input: 'change course', sequence: 1, revision: 1 }
  f.state.inbox = { inboxes: [f.inbox], messages: [{ ...steer, id: 'a', status: 'pending' },
    { ...steer, id: 'b', status: 'unknown' }, { ...steer, id: 'c', status: 'undelivered' }] }
  f.panel.render()
  assert.equal(f.panel.element.querySelector('[data-inbox-action="withdraw"]'), null)
  assert.deepEqual(f.panel.element.querySelectorAll('.steer-message span').map(item => item.textContent),
    ['本轮引导 · 等待送入本轮', '本轮引导 · 送达情况未知', '本轮引导 · 未送达本轮'])
  delete f.inbox.activeRunId
  f.inbox.paused = 'exit-unconfirmed'
  const selected = { inbox: f.inbox }
  f.state.destination = { mode: 'queue', choices: [selected], selected }
  f.state.inbox = { inboxes: [f.inbox], messages: [{ id: 'q', delivery: 'queue', inboxId: 'chain', sequence: 1,
    revision: 2, status: 'pending', input: 'waiting' }] }
  f.panel.render()
  assert.equal(f.find('.send-button').hidden, true)
  assert.match(f.find('.inbox-hint').textContent, /退出.*核对/)
  assert.deepEqual(f.find('.inbox-row').querySelectorAll('button').map(button => button.dataset.inboxAction), ['withdraw'])
  assert.equal(f.action('parallel').hidden, true)
  f.input.dispatch('keydown', { key: 'Enter' })
  assert.equal(f.calls.some(call => call[0] === 'submit'), false)
})
