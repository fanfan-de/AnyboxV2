import assert from 'node:assert/strict'
import test from 'node:test'
import { getProtocolWebModule } from '../packages/app-harness/dist/web/protocols/modules.js'
import { projectNativeExchange, projectProtocolRecords } from '../packages/app-harness/dist/core/protocol-agents/projection.js'

const content = {
  responses: [{ id: 'item-0', type: 'responses.message', phase: 'final_answer', content: [
    { id: 'item-0:part-0', type: 'output_text', text: 'Answer', signature: 'private' }] }],
  'anthropic-messages': [{ id: 'block-0', type: 'anthropic.text', text: 'Answer', signature: 'private' }],
  'chat-completions': [{ id: 'choice-0:content', type: 'chat.content', text: 'Answer', signature: 'private' }],
  'gemini-interactions': [{ id: 'step-0', type: 'gemini.model_output', content: [
    { id: 'step-0:part-0', type: 'text', text: 'Answer', signature: 'private' }] }],
}
const snapshot = protocolId => ({ envelopeVersion: 1, viewSchemaVersion: 2, protocolId,
  sessionId: 's', runId: 'r', viewRevision: 1, status: 'provisional',
  exchanges: [{ id: 'e', blocks: content[protocolId] ?? [] }] })
const returnedStates = { responses: { type: 'responses.state', status: 'completed' },
  'anthropic-messages': { type: 'anthropic.state', stopReason: 'end_turn' },
  'chat-completions': { type: 'chat.state', finishReason: 'stop' },
  'gemini-interactions': { type: 'gemini.state', status: 'completed' } }

// The existing panel tests use a local DOM surface; this smaller surface also
// enforces insertBefore's detached-target rule to catch native child replacement.
function documentFixture() {
  const document = { activeElement: undefined }
  const matches = (node, selector) => {
    const type = /^\[data-native-type="([^"]+)"\]$/.exec(selector)?.[1]
    if (type) return node.dataset.nativeType === type
    return selector.startsWith('.') ? node.className.split(/\s+/).includes(selector.slice(1)) : node.tagName === selector
  }
  const createElement = tagName => {
    let ownText = ''
    const node = {
      ownerDocument: document, tagName, className: '', style: {}, dataset: {}, attributes: {}, children: [], parentElement: undefined,
      hidden: false, inert: false, open: false, scrollTop: 0, listeners: new Map(),
      classList: {
        add(...names) { node.className = [...new Set([...node.className.split(/\s+/), ...names])].filter(Boolean).join(' ') },
        remove(...names) { node.className = node.className.split(/\s+/).filter(name => name && !names.includes(name)).join(' ') },
        contains(name) { return node.className.split(/\s+/).includes(name) },
        toggle(name, force) { const values = new Set(node.className.split(/\s+/).filter(Boolean)); if (force ?? !values.has(name)) values.add(name); else values.delete(name); node.className = [...values].join(' ') },
      },
      setAttribute(name, value) { this.attributes[name] = String(value) },
      getAttribute(name) { return this.attributes[name] ?? null },
      append(...children) { for (const child of children) { child.remove(); child.parentElement = this; this.children.push(child) } },
      insertBefore(child, target) {
        if (target !== null && target?.parentElement !== this) throw new Error('NotFoundError: insertBefore target is detached')
        if (child === target) return
        child.remove(); const index = target === null ? this.children.length : this.children.indexOf(target)
        child.parentElement = this; this.children.splice(index, 0, child)
      },
      replaceChildren(...children) { for (const child of this.children) child.parentElement = undefined; this.children = []; ownText = ''; this.append(...children) },
      remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this); this.parentElement = undefined },
      contains(child) { return child === this || this.children.some(node => node.contains(child)) },
      querySelectorAll(selector) { return this.children.flatMap(child => [...(matches(child, selector) ? [child] : []), ...child.querySelectorAll(selector)]) },
      querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null },
      addEventListener(type, callback, options) { const listeners = this.listeners.get(type) ?? []; listeners.push({ callback, signal: options?.signal }); this.listeners.set(type, listeners) },
      dispatchEvent(event) { for (const listener of this.listeners.get(event.type) ?? []) if (!listener.signal?.aborted) listener.callback({ target: this }) },
      click() { this.dispatchEvent({ type: 'click' }) },
      focus() { document.activeElement = this },
    }
    Object.defineProperties(node, {
      firstChild: { get: () => node.children[0] ?? null },
      childNodes: { get: () => node.children },
      isConnected: { get: () => node === document.body || Boolean(node.parentElement?.isConnected) },
      nextSibling: { get: () => node.parentElement?.children[node.parentElement.children.indexOf(node) + 1] ?? null },
      textContent: { get: () => ownText + node.children.map(child => child.textContent).join(''), set(value) { ownText = String(value); for (const child of node.children) child.parentElement = undefined; node.children = [] } },
    })
    return node
  }
  document.createElement = createElement
  document.createTextNode = text => { const node = createElement('#text'); node.textContent = text; return node }
  document.body = createElement('body')
  return document
}
function withDocument(t) {
  const previous = globalThis.document
  globalThis.document = documentFixture()
  t.after(() => { if (previous === undefined) delete globalThis.document; else globalThis.document = previous })
  return globalThis.document
}
const reasoningBlocks = text => ({
  responses: [{ id: 'item-0', type: 'responses.reasoning', summary: [{ id: 'item-0:summary-0', text }] }],
  'anthropic-messages': [{ id: 'block-0', type: 'anthropic.thinking', text }],
  'chat-completions': [{ id: 'choice-0:reasoning', type: 'chat.reasoning_content', text }],
  'gemini-interactions': [{ id: 'step-0', type: 'gemini.thought', summary: [{ id: 'step-0:summary-0', text }] }],
})

test('four independent Web bindings preserve text and own protocol decoding, reduction and mounts', () => {
  const ids = ['responses', 'chat-completions', 'anthropic-messages', 'gemini-interactions']
  const modules = ids.map(getProtocolWebModule)
  assert.equal(new Set(modules).size, 4)
  for (const module of modules) {
    const input = '  {{input}}\n<script>literal text</script> 中文  '
    assert.equal(module.encodeInput(input), input, 'no browser template expansion or semantic rewrite')
    assert.throws(() => module.encodeInput('   '), /请输入消息/)
    const decoded = module.decode(snapshot(module.protocolId))
    assert.equal(decoded.protocolId, module.protocolId)
    assert.doesNotMatch(JSON.stringify(decoded), /signature|private/)
    const other = snapshot(ids.find(id => id !== module.protocolId))
    assert.equal(module.decode(other), undefined)
    assert.equal(module.reduce(decoded, other), decoded)
    assert.throws(() => module.mount(other), /不兼容/, 'reject foreign mount before creating DOM')
    assert.equal(typeof module.mount, 'function')
    const latest = { ...decoded, viewRevision: 8, exchanges: [] }
    assert.equal(module.reduce(decoded, latest), latest)
    assert.equal(module.reduce(latest, decoded), latest)
    const committed = { ...decoded, status: 'committed' }
    assert.equal(module.reduce(latest, committed), committed)
    assert.equal(module.reduce(committed, latest), committed)
  }
})

test('unknown protocols never select a generic fallback', () => {
  for (const id of ['unknown', '__proto__', 'constructor', '', null, undefined]) {
    assert.equal(getProtocolWebModule(id), undefined)
  }
})

test('a protocol rejects a foreign content type even under its own protocol envelope', () => {
  const ids = Object.keys(content)
  for (const protocolId of ids) {
    const foreign = content[ids.find(id => id !== protocolId)]
    assert.equal(getProtocolWebModule(protocolId).decode({ ...snapshot(protocolId), exchanges: [{ id: 'e', blocks: foreign }] }), undefined)
  }
})

test('dedicated reasoning and hidden content whitelist only their public native semantics', () => {
  const reasoning = {
    responses: [{ id: 'item-0', type: 'responses.reasoning', summary: [{ id: 'item-0:summary-0', text: 'Summary' }], encrypted_content: 'private' }],
    'anthropic-messages': [{ id: 'block-0', type: 'anthropic.thinking', text: 'Thought', signature: 'private' },
      { id: 'block-1', type: 'anthropic.redacted_thinking', data: 'private' }],
    'chat-completions': [{ id: 'choice-0:reasoning', type: 'chat.reasoning_content', text: 'Reasoning', nativeReasoning: 'private' }],
    'gemini-interactions': [{ id: 'step-0', type: 'gemini.thought', summary: [{ id: 'step-0:summary-0', text: 'Summary' }], signature: 'private' }],
  }
  for (const [protocolId, blocks] of Object.entries(reasoning)) {
    const decoded = getProtocolWebModule(protocolId).decode({ ...snapshot(protocolId), exchanges: [{ id: 'e', blocks }] })
    assert.deepEqual(decoded.exchanges[0].blocks.map(block => block.type), blocks.map(block => block.type))
    assert.doesNotMatch(JSON.stringify(decoded), /private|signature|encrypted_content|nativeReasoning|"data"/)
  }
})

test('all four protocols encode image-only input and leave template expansion to the host', () => {
  for (const id of ['responses', 'anthropic-messages', 'gemini-interactions', 'chat-completions']) {
    const module = getProtocolWebModule(id)
    assert.equal(module.imageInput, true)
    assert.equal(module.encodeInput('', 2), '')
    assert.equal(module.encodeInput(' {{input}} ', 1), ' {{input}} ')
  }
})

test('dialogue omits protocol headings and normal completion rows while trajectory details retain both', t => {
  withDocument(t)
  for (const [protocolId, nativeState] of Object.entries(returnedStates)) {
    const initial = snapshot(protocolId)
    const turn = getProtocolWebModule(protocolId).mount(initial, { presentation: 'compact' })
    assert.equal(turn.element.querySelector('.streaming-label'), null, protocolId)
    const exchange = turn.element.querySelector('.native-exchange')
    const committed = { ...initial, status: 'committed', viewRevision: 2, exchanges: [{ ...initial.exchanges[0], nativeState }] }
    turn.update(committed)
    assert.equal(turn.element.querySelector('.streaming-label'), null, protocolId)
    assert.equal(turn.element.querySelector('.native-exchange-state'), null, protocolId)
    assert.match(turn.element.textContent, /Answer/)
    turn.update(committed, { presentation: 'detail' })
    assert.ok(turn.element.querySelector('.streaming-label').textContent)
    assert.equal(turn.element.querySelector('.native-exchange-state').textContent, '模型响应已完成')
    assert.equal(turn.element.querySelector('.native-exchange'), exchange)
    turn.dispose()
  }
})

test('compact Chat keeps diagnostic and truncation notices alongside the answer', t => {
  withDocument(t)
  const initial = snapshot('chat-completions')
  const turn = getProtocolWebModule(initial.protocolId).mount({ ...initial, exchanges: [
    { ...initial.exchanges[0], nativeState: { type: 'chat.state', finishReason: 'stop', diagnostic: true } },
    { id: 'next', blocks: [], nativeState: { type: 'chat.state', finishReason: 'length', partial: true } },
  ] }, { presentation: 'compact' })
  assert.deepEqual(turn.element.querySelectorAll('.native-exchange-state').map(node => node.textContent), ['诊断记录', '部分内容 · 达到输出上限'])
  turn.dispose()
})

test('native reasoning titles, default folds and focus survive active updates and committed replacement', t => {
  const document = withDocument(t)
  const titles = { responses: '推理摘要', 'anthropic-messages': '思考内容', 'chat-completions': '推理内容', 'gemini-interactions': '推理摘要' }
  const activeStates = { responses: { type: 'responses.state', status: 'in_progress' },
    'anthropic-messages': { type: 'anthropic.state' }, 'chat-completions': { type: 'chat.state' },
    'gemini-interactions': { type: 'gemini.state', status: 'in_progress' } }
  for (const protocolId of Object.keys(titles)) {
    const module = getProtocolWebModule(protocolId)
    const initial = { ...snapshot(protocolId), exchanges: [{ id: 'e', blocks: reasoningBlocks('First')[protocolId], nativeState: activeStates[protocolId] }] }
    const mounted = module.mount(initial); document.body.append(mounted.element)
    const block = mounted.element.querySelector('.native-reasoning'), toggle = block.querySelector('.native-reasoning-toggle')
    const body = block.querySelector('.native-reasoning-body')
    assert.ok(toggle.textContent.startsWith(titles[protocolId]), protocolId)
    assert.match(toggle.textContent, /生成中/, 'an active native state is not evidence that the response returned')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(body.hidden, true); assert.equal(body.inert, true)
    toggle.click(); toggle.focus()
    mounted.update({ ...initial, viewRevision: 2, exchanges: [{ id: 'e', blocks: reasoningBlocks('Second')[protocolId], nativeState: activeStates[protocolId] }] })
    assert.equal(mounted.element.querySelector('.native-reasoning'), block)
    assert.equal(block.querySelector('.native-reasoning-toggle'), toggle)
    assert.equal(block.querySelector('.native-reasoning-body'), body)
    assert.equal(body.textContent, 'Second'); assert.equal(body.hidden, false)
    assert.equal(toggle.getAttribute('aria-expanded'), 'true'); assert.equal(document.activeElement, toggle)
    const committed = { ...initial, viewRevision: 3, status: 'committed', exchanges: [{ id: 'e', blocks: reasoningBlocks('Final')[protocolId], nativeState: returnedStates[protocolId] }] }
    mounted.update(committed)
    assert.equal(mounted.element.querySelector('.native-reasoning'), block)
    assert.equal(body.textContent, 'Final'); assert.equal(body.hidden, false); assert.equal(body.inert, false)
    assert.match(toggle.textContent, /已返回|已记录/)
    assert.equal(document.activeElement, toggle)
    const refreshed = module.mount(committed)
    assert.equal(refreshed.element.querySelector('.native-reasoning-body').hidden, true, 'a fresh panel restores the default fold')
    refreshed.dispose(); mounted.dispose()
    toggle.click(); assert.equal(body.hidden, false, 'disposed reasoning listeners cannot toggle')
  }
})

test('expanded reasoning follows the live tail, respects scrolling back and opens saved text at the start', t => {
  const doc = withDocument(t)
  for (const protocolId of Object.keys(returnedStates)) {
    const frame = (viewRevision, done = false) => ({
      ...snapshot(protocolId), viewRevision, status: done ? 'committed' : 'provisional',
      exchanges: [{ id: 'e', blocks: reasoningBlocks('x'.repeat(300 * viewRevision))[protocolId] }],
    })
    const turn = getProtocolWebModule(protocolId).mount(frame(1))
    doc.body.append(turn.element)
    const toggle = turn.element.querySelector('.native-reasoning-toggle')
    const body = turn.element.querySelector('.native-reasoning-body')
    let top = 0
    body.clientHeight = 240
    Object.defineProperties(body, {
      scrollHeight: { get: () => Math.max(body.clientHeight, body.textContent.length) },
      scrollTop: { get: () => top, set: value => { top = Math.min(value, body.scrollHeight - body.clientHeight) } },
    })
    toggle.click()
    assert.equal(body.scrollTop, 60)
    assert.equal(body.tabIndex, 0)
    turn.update(frame(2))
    assert.equal(body.scrollTop, 360)
    body.scrollTop = 100
    body.dispatchEvent({ type: 'scroll' })
    turn.update(frame(3))
    assert.equal(body.scrollTop, 100)
    assert.equal(body.textContent.length, 900, 'streaming continues while reading')
    body.scrollTop = body.scrollHeight - body.clientHeight - 0.5
    body.dispatchEvent({ type: 'scroll' })
    turn.update(frame(4))
    assert.equal(body.scrollTop, 960)
    turn.update(frame(5, true))
    assert.equal(body.scrollTop, 1260, 'the final frame follows, too')
    toggle.click(); toggle.click()
    assert.equal(body.scrollTop, 0)
    assert.equal(body.textContent.length, 1500)
    turn.dispose()
  }
})

test('Gemini hides ended empty or whitespace-only thoughts in both presentations, including signature-only history', t => {
  withDocument(t)
  const module = getProtocolWebModule('gemini-interactions')
  for (const presentation of ['compact', 'detail']) {
    for (const status of ['completed', 'requires_action', 'incomplete', 'budget_exceeded', 'failed', 'cancelled']) {
      for (const summary of [[], [{ id: 'summary', text: ' \n\t ' }]]) {
        const initial = { ...snapshot('gemini-interactions'), exchanges: [{ id: 'e', blocks: [{ id: 'step-0', type: 'gemini.thought', summary }], nativeState: { type: 'gemini.state', status } }] }
        const mounted = module.mount(initial, { presentation })
        const block = mounted.element.querySelector('.native-reasoning')
        assert.equal(block.hidden, true, `${presentation}: ${status}`)
        assert.equal(block.inert, true)
        mounted.dispose()
      }
    }
    for (const nativeState of [undefined, { type: 'gemini.state', diagnostic: true }]) {
      const exchange = projectNativeExchange('gemini-interactions', { steps: [{ type: 'thought', signature: 'private-signature' }] })
      const mounted = module.mount({ ...snapshot('gemini-interactions'), status: 'committed', exchanges: [{ ...exchange, id: 'e', nativeState }] }, { presentation })
      assert.equal(mounted.element.querySelector('.native-reasoning').hidden, true)
      assert.doesNotMatch(mounted.element.textContent, /private-signature/)
      mounted.dispose()
    }
  }
})

test('Gemini retains active empty thoughts and preserves the mount and fold when summary text arrives', t => {
  withDocument(t)
  const module = getProtocolWebModule('gemini-interactions')
  const empty = { id: 'step-0', type: 'gemini.thought', summary: [] }
  const initial = { ...snapshot('gemini-interactions'), exchanges: [{ id: 'e', blocks: [empty], nativeState: { type: 'gemini.state', status: 'in_progress' } }] }
  const mounted = module.mount(initial)
  const block = mounted.element.querySelector('.native-reasoning'), toggle = block.querySelector('.native-reasoning-toggle')
  assert.equal(block.hidden, false)
  assert.equal(block.inert, false)
  toggle.click()
  mounted.update({ ...initial, viewRevision: 2, exchanges: [{ ...initial.exchanges[0], nativeState: { type: 'gemini.state', status: 'requires_action' } }] })
  assert.equal(block.hidden, true, 'a returned tool-request exchange ends even while the Run is provisional')
  const withText = { ...initial, viewRevision: 3, status: 'committed', exchanges: [{ id: 'e', blocks: reasoningBlocks('Summary')[module.protocolId], nativeState: { type: 'gemini.state', status: 'completed' } }] }
  mounted.update(withText)
  assert.equal(mounted.element.querySelector('.native-reasoning'), block)
  assert.equal(block.hidden, false)
  assert.equal(block.inert, false)
  assert.equal(toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(block.querySelector('.native-reasoning-body').hidden, false)
  assert.equal(block.querySelector('.native-reasoning-body').textContent, 'Summary')
  mounted.dispose()
})

test('Responses safely replaces a same-ID text child with refusal while keeping the sibling and parent mounts', t => {
  const document = withDocument(t), module = getProtocolWebModule('responses')
  const initial = { ...snapshot('responses'), exchanges: [{ id: 'e', blocks: [{ id: 'item-0', type: 'responses.message', phase: 'commentary', content: [
    { id: 'part-0', type: 'output_text', text: 'Provisional' }, { id: 'part-1', type: 'output_text', text: 'Kept' }] }] }] }
  const mounted = module.mount(initial); document.body.append(mounted.element)
  const message = mounted.element.querySelector('[data-native-type="responses.message"]')
  const sibling = message.querySelectorAll('[data-native-type="responses.output_text"]')[1]
  mounted.update({ ...initial, status: 'committed', viewRevision: 2, exchanges: [{ id: 'e', blocks: [{ id: 'item-0', type: 'responses.message', phase: 'final_answer', content: [
    { id: 'part-0', type: 'refusal', text: 'Declined' }, { id: 'part-1', type: 'output_text', text: 'Kept' }] }] }] })
  assert.equal(mounted.element.querySelector('[data-native-type="responses.message"]'), message)
  assert.equal(message.querySelector('[data-native-type="responses.output_text"]'), sibling)
  assert.equal(message.querySelector('[data-native-type="responses.refusal"]').textContent, '请求被拒绝：Declined')
  assert.doesNotMatch(message.textContent, /Provisional/)
  assert.match(message.textContent, /最终回答/)
  mounted.dispose()
})

test('Gemini model output owns a separately identified nested native text component', t => {
  withDocument(t)
  const mounted = getProtocolWebModule('gemini-interactions').mount(snapshot('gemini-interactions'))
  const output = mounted.element.querySelector('[data-native-type="gemini.model_output"]')
  const text = output.querySelector('[data-native-type="gemini.text"]')
  assert.equal(text.textContent, 'Answer')
  assert.equal(text.dataset.partId, 'step-0:part-0')
  mounted.dispose()
})

test('block-level sources stay outside the text while positioned citations retain their source-list numbering', t => {
  withDocument(t)
  const module = getProtocolWebModule('responses')
  const body = citations => ({ ...snapshot('responses'), status: 'committed', exchanges: [{ id: 'e', blocks: [
    { id: 'item-0', type: 'responses.message', content: [{ id: 'part-0', type: 'output_text', text: 'Answer', citations }] }] }] })
  const blockSource = { start: 6, end: 6, url: 'https://example.test/block', title: 'Block source' }
  const mounted = module.mount(body([blockSource]))
  assert.equal(mounted.element.querySelectorAll('.markdown-citation').length, 0, 'missing positions cannot create an invented inline marker')
  assert.equal(mounted.element.querySelector('.native-sources').querySelectorAll('li').length, 1)
  mounted.update({ ...body([blockSource, { start: 0, end: 6, url: 'https://example.test/positioned', title: 'Positioned source' }]), viewRevision: 2 })
  const markers = mounted.element.querySelectorAll('.markdown-citation')
  assert.equal(markers.length, 1)
  assert.equal(markers[0].textContent, '[2]', 'inline citation numbers must identify the corresponding source row')
  assert.equal(mounted.element.querySelector('.native-sources').querySelectorAll('li').length, 2)
  mounted.dispose()
})

test('a mismatched Run context cannot attach another Run durable tool result to native requests', t => {
  withDocument(t)
  const requestTypes = { responses: 'responses.function_call', 'anthropic-messages': 'anthropic.tool_use',
    'chat-completions': 'chat.tool_call', 'gemini-interactions': 'gemini.function_call' }
  const fact = { exchangeId: 'e', requestId: 'call', name: 'bash', occurrence: 0, eventIndex: 1, modelEventIndex: 0,
    call: { id: 'call', name: 'bash', state: 'completed', command: 'pwd', exitCode: 0, signal: null, stdout: 'DURABLE-RESULT', stderr: '', truncated: false } }
  for (const [protocolId, type] of Object.entries(requestTypes)) {
    const initial = { ...snapshot(protocolId), exchanges: [{ id: 'e', blocks: [{ id: 'request', type, requestId: 'call', name: 'bash', arguments: '{"command":"pwd"}' }] }] }
    const toolContext = { runId: 'another-run', readiness: 'ready', runStatus: 'completed', facts: [fact] }
    const mounted = getProtocolWebModule(protocolId).mount(initial, { toolContext })
    assert.doesNotMatch(mounted.element.textContent, /DURABLE-RESULT/, 'matching exchange and call IDs alone are insufficient')
    mounted.update({ ...initial, viewRevision: 2 }, { toolContext: { ...toolContext, runId: 'r' } })
    assert.match(mounted.element.textContent, /DURABLE-RESULT/)
    mounted.update({ ...initial, viewRevision: 3 }, { toolContext: { ...toolContext, runId: 'r', readiness: 'failed', facts: [] } })
    assert.match(mounted.element.textContent, /执行记录读取失败/)
    assert.equal(mounted.element.querySelector('.native-tool-observation').hidden, true, 'stale facts are not visible after an unsuccessful read')
    mounted.dispose()
  }
})

const requestTypes = { responses: 'responses.function_call', 'anthropic-messages': 'anthropic.tool_use',
  'chat-completions': 'chat.tool_call', 'gemini-interactions': 'gemini.function_call' }
const toolRequest = (protocolId, id = 'request', requestId = 'call', arguments_ = '{"command":"pwd"}', name = 'bash') =>
  ({ id, type: requestTypes[protocolId], requestId, name, arguments: arguments_ })
const toolSnapshot = (protocolId, blocks, viewRevision = 1, exchanges) => ({ ...snapshot(protocolId), viewRevision,
  exchanges: exchanges ?? [{ id: 'e', blocks }] })
const toolFact = (requestId = 'call', extra = {}, exchangeId = 'e', occurrence = 0) => ({ exchangeId, requestId, name: extra.name ?? 'bash', occurrence,
  eventIndex: 1, modelEventIndex: 0, call: { id: requestId, name: 'bash', state: 'completed', command: 'pwd', exitCode: 0, signal: null, stdout: 'RESULT', stderr: '', truncated: false, ...extra } })
const compactOptions = (facts = [], readiness = 'ready') => ({ presentation: 'compact', toolContext: { runId: 'r', readiness, runStatus: 'running', facts } })

test('Chat hides empty native content between reasoning and tools without losing the text mount during updates', t => {
  const document = withDocument(t), protocolId = 'chat-completions', module = getProtocolWebModule(protocolId)
  const exchange = (id, text) => ({ id, ...projectNativeExchange(protocolId, { choices: [{ index: 0, finish_reason: 'tool_calls',
    message: { role: 'assistant', reasoning_content: 'Inspect the project', content: text,
      tool_calls: [{ id: 'call', type: 'function', function: { name: 'bash', arguments: '{"command":"pwd"}' } }] } }] }) })
  const view = (text, viewRevision) => ({ ...snapshot(protocolId), viewRevision, exchanges: [exchange('e', text), exchange('next', '')] })
  const initial = view('', 1)
  assert.deepEqual(initial.exchanges[0].blocks.map(block => block.type), ['chat.reasoning_content', 'chat.content', 'chat.tool_call'])
  assert.equal(initial.exchanges[0].blocks[1].text, '', 'native empty content remains in the projection')
  const mounted = module.mount(initial, compactOptions([toolFact(), toolFact('call', {}, 'next')]))
  document.body.append(mounted.element)
  mounted.element.querySelector('.native-activity-toggle').click()
  const blocks = mounted.element.querySelectorAll('[data-native-type="chat.content"]'), content = blocks[0]
  const text = content.querySelector('.native-text'), reasoning = mounted.element.querySelector('.native-reasoning')
  const tool = mounted.element.querySelector('.native-function-request')
  assert.equal(blocks.length, 2)
  for (const block of blocks) { assert.equal(block.hidden, true); assert.equal(block.inert, true) }

  const visible = view('Checking the current directory.', 2)
  mounted.update(visible, compactOptions([toolFact(), toolFact('call', {}, 'next')]))
  assert.equal(mounted.element.querySelector('[data-native-type="chat.content"]'), content)
  assert.equal(content.querySelector('.native-text'), text)
  assert.equal(content.hidden, false); assert.equal(content.inert, false)
  assert.equal(content.textContent, 'Checking the current directory.')
  assert.equal(mounted.element.querySelector('.native-reasoning'), reasoning)
  assert.equal(mounted.element.querySelector('.native-function-request'), tool)
  assert.equal(blocks[1].hidden, true, 'another exchange with empty content remains hidden')

  const whitespace = view(' \n\t ', 3)
  mounted.update(whitespace, compactOptions([toolFact(), toolFact('call', {}, 'next')]))
  assert.equal(mounted.element.querySelector('[data-native-type="chat.content"]'), content)
  assert.equal(content.querySelector('.native-text'), text)
  assert.equal(content.hidden, true); assert.equal(content.inert, true)
  assert.equal(whitespace.exchanges[0].blocks[1].text, ' \n\t ', 'display visibility does not rewrite native text')
  assert.equal(mounted.element.querySelector('.native-reasoning'), reasoning)
  assert.equal(mounted.element.querySelector('.native-function-request'), tool)
  mounted.dispose()
})

test('blank message blocks across protocols join adjacent activities and recover in place on the next frame', t => {
  const doc = withDocument(t)
  for (const protocolId of Object.keys(content)) {
    const module = getProtocolWebModule(protocolId), message = content[protocolId][0]
    const view = (text, viewRevision) => {
      const block = 'content' in message ? { ...message, content: message.content.map(part => ({ ...part, text })) } : { ...message, text }
      return { ...snapshot(protocolId), viewRevision, exchanges: [
        { id: 'left', blocks: reasoningBlocks('First')[protocolId] }, { id: 'middle', blocks: [block] },
        { id: 'right', blocks: reasoningBlocks('Last')[protocolId] },
      ] }
    }
    const turn = module.mount(view('  ', 1), compactOptions())
    doc.body.append(turn.element)
    turn.element.querySelector('.native-activity-toggle').click()
    const selector = '[data-native-type="' + message.type + '"]'
    const node = turn.element.querySelector(selector)
    assert.equal(node.hidden, true, protocolId)
    assert.equal(turn.element.querySelector('.native-activity-counts').textContent, '2 段推理')
    turn.update(view('Visible text', 2), compactOptions())
    assert.equal(turn.element.querySelector(selector), node)
    assert.equal(node.hidden, false)
    assert.equal(node.inert, false)
    assert.match(node.textContent, /Visible text/)
    assert.equal(turn.element.querySelector('.native-activity-counts'), null)
    turn.dispose()
  }
})

test('four protocols fold local tools and retain detail controls, raw arguments, focus and scroll during fact updates', t => {
  const document = withDocument(t)
  for (const protocolId of Object.keys(requestTypes)) {
    const module = getProtocolWebModule(protocolId), initial = toolSnapshot(protocolId, [toolRequest(protocolId, 'request', 'call', '{"command":')])
    const mounted = module.mount(initial, compactOptions([], 'loading')); document.body.append(mounted.element)
    const request = mounted.element.querySelector('.native-function-request'), toggle = request.querySelector('.native-tool-summary'), body = request.querySelector('.native-tool-details')
    assert.ok(toggle, protocolId); assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(body.hidden, true); assert.equal(body.inert, true); assert.match(toggle.textContent, /参数生成中/)
    toggle.click(); toggle.focus(); body.scrollTop = 71
    mounted.update(toolSnapshot(protocolId, [toolRequest(protocolId)], 2), compactOptions([toolFact('call', { state: 'running', exitCode: undefined, stdout: undefined })]))
    const commandCopy = body.querySelectorAll('.tool-copy').find(button => button.dataset.copyField === 'command'); assert.ok(commandCopy, protocolId); commandCopy.focus()
    mounted.update({ ...toolSnapshot(protocolId, [toolRequest(protocolId)], 3), status: 'committed' }, compactOptions([toolFact('call', { stdout: 'FIRST\n<script>literal</script>', truncated: true })]))
    assert.equal(request.querySelector('.native-tool-summary'), toggle); assert.equal(request.querySelector('.native-tool-details'), body)
    assert.equal(toggle.getAttribute('aria-expanded'), 'true'); assert.equal(body.hidden, false); assert.equal(body.inert, false)
    assert.equal(body.scrollTop, 71); assert.equal(body.querySelectorAll('.tool-copy').find(button => button.dataset.copyField === 'command'), commandCopy); assert.equal(document.activeElement, commandCopy)
    assert.match(body.textContent, /FIRST/); assert.match(body.textContent, /输出摘要已截断/)
    assert.equal(body.querySelectorAll('script').length, 0, 'operational output stays literal')
    const raw = body.querySelector('.native-tool-raw'); assert.ok(raw); assert.equal(raw.open, false)
    assert.equal(raw.querySelector('.native-tool-arguments').textContent, '{"command":"pwd"}')
    toggle.click(); assert.equal(document.activeElement, toggle, 'folding a focused detail returns focus to its summary')
    assert.equal(body.hidden, true); assert.equal(body.inert, true)
    const fresh = module.mount({ ...initial, status: 'committed' }, compactOptions())
    assert.equal(fresh.element.querySelector('.native-tool-details').hidden, true, 'a new panel resets the default fold')
    fresh.dispose(); mounted.dispose(); toggle.click(); assert.equal(body.hidden, true, 'disposed toggles are inactive')
  }
})

test('local grouping grows from one to three tools without replacing controls or overriding user folds', t => {
  const document = withDocument(t), protocolId = 'responses', module = getProtocolWebModule(protocolId)
  const request = n => toolRequest(protocolId, `request-${n}`, `call-${n}`)
  const mounted = module.mount(toolSnapshot(protocolId, [request(1)]), compactOptions([toolFact('call-1')]))
  document.body.append(mounted.element)
  const first = mounted.element.querySelector('.native-function-request').querySelector('.native-tool-summary'); first.click(); first.focus()
  mounted.update(toolSnapshot(protocolId, [request(1), request(2)], 2), compactOptions([toolFact('call-1'), toolFact('call-2', { state: 'failed', exitCode: 2 })]))
  const group = mounted.element.querySelector('.native-tool-group-toggle'), body = mounted.element.querySelector('.native-tool-group-body')
  assert.equal(group.getAttribute('aria-expanded'), 'true'); assert.equal(body.hidden, false); assert.equal(document.activeElement, first)
  assert.equal(body.querySelector('.native-tool-summary'), first); assert.match(group.textContent, /2 个工具|2 个调用/)
  group.click(); group.focus(); assert.equal(body.hidden, true); assert.equal(body.inert, true)
  mounted.update(toolSnapshot(protocolId, [request(1), request(2), request(3)], 3), compactOptions([toolFact('call-1'), toolFact('call-2', { state: 'failed', exitCode: 2 }), toolFact('call-3', { state: 'running' })]))
  assert.equal(mounted.element.querySelector('.native-tool-group-toggle'), group); assert.equal(body.hidden, true)
  assert.equal(document.activeElement, group); assert.match(group.textContent, /3 个工具|3 个调用/)
  assert.match(group.textContent, /执行中/); assert.match(group.textContent, /需关注/)
  const reason = mounted.element.querySelector('.native-tool-group-reason')
  assert.ok(reason); assert.equal(reason.hidden, false); assert.match(reason.textContent, /退出码：2/)
  mounted.dispose(); group.click(); assert.equal(body.hidden, true)
})

test('tool groups remain within adjacent local blocks and each exchange while reused request IDs keep distinct facts', t => {
  withDocument(t)
  const protocolId = 'responses', requests = [toolRequest(protocolId, 'a'), toolRequest(protocolId, 'b'),
    { id: 'text', type: 'responses.message', content: [{ id: 'part', type: 'output_text', text: 'Between calls' }] }, toolRequest(protocolId, 'c'),
    { id: 'search', type: 'responses.web_search_call', status: 'completed', query: 'query', sources: [] }, toolRequest(protocolId, 'd'), toolRequest(protocolId, 'f'),
    { id: 'limit', type: 'harness.display_limit', text: '投影截断' }, toolRequest(protocolId, 'g')]
  const mounted = getProtocolWebModule(protocolId).mount(toolSnapshot(protocolId, [], 1, [{ id: 'e', blocks: requests },
    { id: 'other', blocks: [toolRequest(protocolId, 'a'), toolRequest(protocolId, 'b')] }]), compactOptions([
    ...[0, 1, 2, 3, 4, 5].map(occurrence => toolFact('call', { stdout: `E-${occurrence}` }, 'e', occurrence)),
    toolFact('call', { stdout: 'OTHER-0' }, 'other', 0), toolFact('call', { stdout: 'OTHER-1' }, 'other', 1),
  ]))
  mounted.element.querySelector('.native-activity-toggle').click()
  assert.equal(mounted.element.querySelectorAll('.native-tool-group-toggle').filter(toggle => !toggle.hidden).length, 3)
  assert.deepEqual(mounted.element.querySelectorAll('.native-tool-group-body').filter(body => body.querySelectorAll('.native-tool-summary').length > 1)
    .map(body => body.querySelectorAll('.native-tool-summary').length), [2, 2, 2])
  assert.equal(mounted.element.querySelectorAll('.tool-output').length, 0, 'collapsed calls do not construct tool output')
  for (const group of mounted.element.querySelectorAll('.native-tool-group-toggle')) if (!group.hidden) group.click()
  for (const item of mounted.element.querySelectorAll('.native-function-request')) item.querySelector('.native-tool-summary').click()
  assert.deepEqual(mounted.element.querySelectorAll('.tool-output').map(output => output.textContent).filter(text => /^(E-|OTHER-)/.test(text)),
    ['E-0', 'E-1', 'E-2', 'E-3', 'E-4', 'E-5', 'OTHER-0', 'OTHER-1'])
  mounted.dispose()
})

test('a closed growing group stays closed and unresolved facts never become execution success', t => {
  withDocument(t)
  const protocolId = 'chat-completions', module = getProtocolWebModule(protocolId), requests = [toolRequest(protocolId, 'a'), toolRequest(protocolId, 'b', 'second')]
  const mounted = module.mount(toolSnapshot(protocolId, requests.slice(0, 1)), compactOptions([], 'loading'))
  mounted.update(toolSnapshot(protocolId, requests, 2), compactOptions([], 'loading'))
  const group = mounted.element.querySelector('.native-tool-group-toggle'), body = mounted.element.querySelector('.native-tool-group-body')
  assert.equal(body.hidden, true); assert.match(group.textContent, /待同步/); assert.doesNotMatch(group.textContent, /已完成|需关注/)
  mounted.update(toolSnapshot(protocolId, requests, 3), compactOptions([], 'failed'))
  assert.equal(body.hidden, true); assert.match(group.textContent, /需关注/); assert.match(mounted.element.querySelector('.native-tool-group-reason').textContent, /执行记录读取失败/)
  mounted.dispose()
})

function activityExchange(protocolId, id, ...moreTools) {
  const nativeState = {
    responses: returnedStates.responses,
    'anthropic-messages': { type: 'anthropic.state', stopReason: 'tool_use' },
    'chat-completions': { type: 'chat.state', finishReason: 'tool_calls' },
    'gemini-interactions': { type: 'gemini.state', status: 'requires_action' },
  }[protocolId]
  const gap = protocolId === 'chat-completions' ? [{ id: 'blank', type: 'chat.content', text: ' \n ' }] : []
  return { id, nativeState, blocks: [...reasoningBlocks('Inspect ' + id)[protocolId], ...gap, toolRequest(protocolId), ...moreTools] }
}

function shown(node) {
  if (!node) return false
  for (let current = node; current; current = current.parentElement) if (current.hidden || current.inert) return false
  return true
}

test('compact activity folds alternating reasoning and tools across exchanges in all four protocols', t => {
  withDocument(t)
  for (const protocolId of Object.keys(requestTypes)) {
    const module = getProtocolWebModule(protocolId)
    const view = toolSnapshot(protocolId, [], 1, ['a', 'b'].map(id => activityExchange(protocolId, id)))
    const turn = module.mount(view, compactOptions([], 'loading'))
    const groups = turn.element.querySelectorAll('.native-activity')
    assert.equal(groups.length, 1, protocolId)
    const toggle = groups[0].querySelector('.native-activity-toggle'), body = groups[0].querySelector('.native-activity-body')
    assert.ok(shown(toggle)); assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(body.hidden, true); assert.equal(body.inert, true)
    assert.match(toggle.textContent, /待同步/); assert.doesNotMatch(toggle.textContent, /已完成/)
    assert.equal(shown(groups[0].querySelector('.native-activity-issue')), false)
    assert.equal(body.childNodes.length, 0)
    toggle.click()
    assert.equal(body.querySelectorAll('.native-reasoning').length, 2)
    assert.deepEqual(body.querySelectorAll('.native-function-request').map(item => item.dataset.exchangeId), ['a', 'b'])
    assert.equal(body.querySelectorAll('.tool-output').length, 0)
    assert.equal(toggle.getAttribute('aria-expanded'), 'true'); assert.ok(shown(body))
    assert.equal(body.querySelector('.native-tool-details').hidden, true, 'opening the activity does not open its tools')
    const detail = module.mount(view, { presentation: 'detail' })
    assert.equal(detail.element.querySelector('.native-activity'), null)
    assert.equal(detail.element.querySelectorAll('.native-tool-details').filter(shown).length, 2)
    detail.dispose(); turn.dispose()
    toggle.click(); assert.equal(body.hidden, false, 'disposed activity controls are inactive')
  }
})

test('compact activity keeps progress visible between live segments and folds it only after a successful final answer', t => {
  withDocument(t)
  const protocolId = 'responses', module = getProtocolWebModule(protocolId)
  const step = id => activityExchange(protocolId, id)
  const progress = { id: 'progress', blocks: [{ id: 'update', type: 'responses.message', phase: 'commentary',
    content: [{ id: 'text', type: 'output_text', text: 'Checking the changes.' }] }] }
  const final = { id: 'answer', blocks: [...reasoningBlocks('Final thought')[protocolId], { ...content[protocolId][0], id: 'reply' }] }
  const exchanges = [step('a'), step('b'), progress, step('c'), step('d'), final]
  const options = compactOptions(['a', 'b', 'c', 'd'].map(id => toolFact('call', {}, id)))
  const turn = module.mount(toolSnapshot(protocolId, [], 1, exchanges), options)
  const [update, answer] = turn.element.querySelectorAll('[data-native-type="responses.message"]')
  assert.equal(turn.element.querySelectorAll('.native-activity').length, 2)
  assert.ok(shown(update)); assert.ok(shown(answer))
  const committed = { ...toolSnapshot(protocolId, [], 2, exchanges), status: 'committed' }
  const failed = module.mount(committed, { ...options, toolContext: { ...options.toolContext, runStatus: 'failed' } })
  assert.ok(shown(failed.element.querySelector('[data-native-type="responses.message"]')), 'failed runs keep the last progress report visible')
  failed.dispose()
  turn.update(committed, { ...options, toolContext: { ...options.toolContext, runStatus: 'completed' } })
  assert.equal(turn.element.querySelectorAll('.native-activity').length, 1)
  const body = turn.element.querySelector('.native-activity-body')
  assert.ok(body.hidden); assert.equal(body.childNodes.length, 0)
  assert.equal(turn.element.querySelectorAll('.native-function-request').length, 0)
  assert.equal(turn.element.querySelector('.native-activity-toggle').textContent, '4 次工具调用 · 5 段推理')
  assert.ok(turn.element.contains(answer) && shown(answer)); assert.equal(body.contains(answer), false)
  turn.element.querySelector('.native-activity-toggle').click()
  const progressText = body.querySelector('[data-native-type="responses.message"]')
  assert.ok(shown(progressText)); assert.match(progressText.textContent, /Checking the changes/)
  const children = body.querySelectorAll('.native-activity-toggle')
  assert.deepEqual(children.map(child => child.textContent), ['2 次工具调用 · 2 段推理', '2 次工具调用 · 3 段推理'])
  assert.equal(body.querySelectorAll('.native-function-request').length, 0)
  children[1].click()
  assert.equal(body.querySelectorAll('.native-function-request').length, 2)
  assert.equal(body.querySelectorAll('.native-reasoning').at(-1).dataset.exchangeId, 'answer')
  turn.dispose()
})

test('compact activity updates the current action in place and respects explicit folds while streaming', t => {
  const doc = withDocument(t), protocolId = 'chat-completions'
  const steps = ['a', 'b'].map(id => activityExchange(protocolId, id))
  const live = { id: 'c', blocks: reasoningBlocks('Next')[protocolId] }
  const facts = steps.map(({ id }) => toolFact('call', {}, id))
  const turn = getProtocolWebModule(protocolId).mount(toolSnapshot(protocolId, [], 1, [...steps, live]), compactOptions(facts))
  doc.body.append(turn.element)
  const toggle = turn.element.querySelector('.native-activity-toggle')
  assert.equal(toggle.querySelector('.native-disclosure-chevron').nextSibling, toggle.querySelector('.native-activity-counts'))
  assert.match(toggle.textContent, /^2 次工具调用 · 3 段推理/)
  assert.match(toggle.textContent, /推理中|正在推理/)
  toggle.click(); toggle.focus()
  const exchanges = [...steps, activityExchange(protocolId, 'c')]
  const running = toolFact('call', { state: 'running', command: 'npm test', exitCode: undefined, stdout: undefined }, 'c')
  turn.update(toolSnapshot(protocolId, [], 2, exchanges), compactOptions([...facts, running]))
  assert.equal(turn.element.querySelector('.native-activity-toggle'), toggle)
  assert.equal(doc.activeElement, toggle); assert.equal(toggle.getAttribute('aria-expanded'), 'true')
  assert.match(toggle.textContent, /Bash/); assert.match(toggle.textContent, /npm test/)
  toggle.click()
  turn.update(toolSnapshot(protocolId, [], 3, exchanges), compactOptions([...facts, toolFact('call', {}, 'c')]))
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(toggle.textContent, '3 次工具调用 · 3 段推理')
  assert.equal(toggle.title, toggle.textContent)
  assert.equal(toggle.querySelector('.native-activity-title').hidden, true)
  assert.equal(toggle.querySelector('.native-tool-preview').hidden, true)
  turn.dispose()
})

test('a long Chat turn merges progress and 25 calls without swallowing the answer or losing the focused issue', t => {
  const doc = withDocument(t), id = 'chat-completions'
  const rounds = Array.from({ length: 25 }, (_, i) => activityExchange(id, 'step-' + i))
  const facts = rounds.map(({ id }, i) => toolFact('call', i === 22 ? { state: 'failed', exitCode: 1 } : {}, id))
  const exchanges = [...rounds.slice(0, 5), { id: 'progress', blocks: [{ id: 'note', type: 'chat.content', text: 'Progress' }] },
    ...rounds.slice(5), { id: 'end', blocks: [...reasoningBlocks('Last')[id], ...content[id]], nativeState: returnedStates[id] }]
  const initial = toolSnapshot(id, [], 1, exchanges), options = compactOptions(facts)
  const turn = getProtocolWebModule(id).mount(initial, options)
  doc.body.append(turn.element)
  const issues = () => turn.element.querySelectorAll('.native-activity-issue').filter(shown)
  assert.equal(issues().length, 1)
  issues()[0].focus()
  const committed = { ...initial, status: 'committed', viewRevision: 2 }
  turn.update(committed, { presentation: 'compact' })
  assert.equal(turn.element.querySelectorAll('.native-activity').length, 2, 'a saved projection alone does not prove success')
  turn.update(committed, options)
  issues()[0].focus()
  turn.update(committed, { ...options, toolContext: { ...options.toolContext, runStatus: 'completed', elapsedMs: 102000 } })
  assert.equal(doc.activeElement, issues()[0])
  const toggle = turn.element.querySelector('.native-activity-toggle')
  assert.match(toggle.textContent, /已用时 1 min 42 s/)
  assert.match(toggle.textContent, /^25 次工具调用 · 26 段推理/)
  assert.equal(turn.element.querySelectorAll('.native-disclosure-toggle').filter(shown).length, 1)
  assert.deepEqual(turn.element.querySelectorAll('.native-text').filter(shown).map(n => n.textContent), ['Answer'])
  issues()[0].click()
  assert.equal(doc.activeElement.parentElement.dataset.exchangeId, 'step-22')
  assert.equal(turn.element.querySelectorAll('.native-tool-details').filter(shown).length, 1)
  turn.dispose()
})

test('compact activity issue opens the first failed tool through a nested group without expanding siblings', t => {
  const doc = withDocument(t), protocolId = 'chat-completions'
  const exchanges = [activityExchange(protocolId, 'a'), activityExchange(protocolId, 'b', toolRequest(protocolId, 'second', 'bad')),
    activityExchange(protocolId, 'c')]
  const turn = getProtocolWebModule(protocolId).mount(toolSnapshot(protocolId, [], 1, exchanges), compactOptions([
    toolFact('call', {}, 'a'), toolFact('call', {}, 'b'),
    toolFact('bad', { state: 'failed', exitCode: 17, stderr: 'first failure' }, 'b'),
    toolFact('call', { state: 'failed', exitCode: 42 }, 'c'),
  ]))
  doc.body.append(turn.element)
  const issue = turn.element.querySelector('.native-activity-issue')
  assert.ok(shown(issue)); assert.match(issue.textContent, /17/)
  assert.equal(turn.element.querySelectorAll('.native-tool-details').length, 0)
  issue.click()
  const details = turn.element.querySelectorAll('.native-tool-details')
  assert.deepEqual(details.map(shown), [false, false, true, false])
  assert.match(details[2].textContent, /first failure/)
  assert.ok(details[2].parentElement.contains(doc.activeElement), 'the affected tool receives focus')
  turn.dispose()
})

test('compact activity preserves an open or focused singleton tool through growth and committed regrouping', t => {
  const doc = withDocument(t), protocolId = 'chat-completions'
  const steps = [{ id: 'a', blocks: [toolRequest(protocolId)] }, activityExchange(protocolId, 'b')]
  const options = compactOptions(steps.map(({ id }) => toolFact('call', {}, id)))
  for (const open of [true, false]) {
    const turn = getProtocolWebModule(protocolId).mount(toolSnapshot(protocolId, [], 1, [steps[0]]), options)
    doc.body.append(turn.element)
    const first = turn.element.querySelector('.native-function-request').querySelector('.native-tool-summary')
    assert.ok(shown(first))
    if (open) first.click()
    else first.focus()
    turn.update(toolSnapshot(protocolId, [], 2, steps), options)
    assert.ok(shown(first) && turn.element.querySelector('.native-activity-body').contains(first))
    assert.equal(first.getAttribute('aria-expanded'), String(open))
    if (!open) assert.equal(doc.activeElement, first)
    first.focus()
    const committed = { ...toolSnapshot(protocolId, [], 3, [...steps, { id: 'answer', blocks: content[protocolId] }]), status: 'committed' }
    turn.update(committed, { ...options, toolContext: { ...options.toolContext, runStatus: 'completed' } })
    assert.ok(shown(first)); assert.equal(doc.activeElement, first)
    assert.equal(first.getAttribute('aria-expanded'), String(open))
    const toggle = turn.element.querySelector('.native-activity-toggle')
    toggle.click()
    assert.equal(turn.element.querySelector('.native-function-request'), null)
    assert.equal(doc.activeElement, toggle)
    toggle.click()
    const restored = turn.element.querySelector('.native-function-request').querySelector('.native-tool-summary')
    assert.ok(shown(restored)); assert.equal(restored.getAttribute('aria-expanded'), String(open))
    turn.dispose()
  }
})

test('compact activity never hides diagnostics, refusals, clipping notices or questions', t => {
  withDocument(t)
  const protocolId = 'chat-completions', step = id => activityExchange(protocolId, id)
  const boundaries = [
    { id: 'diagnostic', blocks: [], nativeState: { type: 'chat.state', diagnostic: true, partial: true } },
    { id: 'refusal', blocks: [{ id: 'refused', type: 'chat.refusal', text: 'Refused' }] },
    { id: 'limit', blocks: [{ id: 'limit', type: 'harness.display_limit', text: 'Clipped' }] },
    { id: 'question', blocks: [toolRequest(protocolId, 'question', 'ask', '{"question":"Continue?"}', 'ask_user')] },
  ]
  const options = compactOptions(['a', 'b', 'c', 'd'].map(id => toolFact('call', {}, id)))
  options.toolContext.runStatus = 'completed'
  for (const boundary of boundaries) {
    const exchanges = [step('a'), step('b'), boundary, step('c'), step('d'), { id: 'answer', blocks: content[protocolId] }]
    const turn = getProtocolWebModule(protocolId).mount({ ...toolSnapshot(protocolId, [], 1, exchanges), status: 'committed' }, options)
    const row = boundary.id === 'diagnostic' ? turn.element.querySelector('.native-exchange-state') :
      turn.element.querySelectorAll('.protocol-block').find(item => item.dataset.exchangeId === boundary.id)
    assert.ok(shown(row) && row.textContent, boundary.id)
    turn.dispose()
  }
})

test('compact tool copy preserves raw text, reports failure and stops after disposal', async t => {
  withDocument(t)
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator'), copied = []
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async value => { copied.push(value) } } } })
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'navigator', previous); else delete globalThis.navigator })
  const protocolId = 'responses', payload = '<script>literal()</script>\nraw output'
  const mounted = getProtocolWebModule(protocolId).mount(toolSnapshot(protocolId, [toolRequest(protocolId)]), compactOptions([toolFact('call', { stdout: payload, truncated: true })]))
  mounted.element.querySelector('.native-function-request').querySelector('.native-tool-summary').click()
  assert.equal(mounted.element.querySelector('.native-tool-details').hidden, false)
  const stdoutCopy = mounted.element.querySelectorAll('.tool-copy').find(button => button.dataset.copyField === 'stdout')
  assert.ok(stdoutCopy); stdoutCopy.click(); await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(copied, [payload]); assert.match(mounted.element.textContent, /输出摘要已截断/)
  globalThis.navigator.clipboard.writeText = async () => { throw new Error('denied') }
  stdoutCopy.click(); await Promise.resolve(); await Promise.resolve(); assert.match(stdoutCopy.textContent, /失败/)
  mounted.dispose(); stdoutCopy.click(); await Promise.resolve(); assert.deepEqual(copied, [payload])
})

test('native search tools fold independently and keep their protocol query, sources and error states', t => {
  const document = withDocument(t)
  const sources = [{ url: 'https://example.test/search', title: 'Search source' }]
  const blocksByProtocol = {
    responses: [{ id: 'search', type: 'responses.web_search_call', query: '<literal query>', action: 'search', status: 'searching', sources: [] }],
    'anthropic-messages': [{ id: 'request', type: 'anthropic.server_tool_use', name: 'web_search', requestId: 'search', arguments: '{"query":"<literal query>"}' },
      { id: 'result', type: 'anthropic.web_search_tool_result', requestId: 'search', status: 'failed', errorCode: 'max_uses_exceeded', sources: [] }],
  }
  for (const [protocolId, blocks] of Object.entries(blocksByProtocol)) {
    const module = getProtocolWebModule(protocolId), mounted = module.mount(toolSnapshot(protocolId, blocks), compactOptions())
    document.body.append(mounted.element)
    assert.equal(mounted.element.querySelectorAll('.native-tool-group-toggle').length, 0, 'server requests/results are not local tools')
    const requests = mounted.element.querySelectorAll('.native-server-tool'), first = requests[0]
    const toggle = first.querySelector('.native-tool-summary'), body = first.querySelector('.native-tool-details')
    assert.equal(body.hidden, true); assert.equal(body.inert, true); assert.match(toggle.textContent, /<literal query>/)
    if (protocolId === 'anthropic-messages') {
      assert.equal(requests.length, 2, 'server request and result remain distinct ordered blocks')
      assert.match(requests[1].querySelector('.native-tool-summary').textContent, /0 个来源.*失败/)
      assert.match(requests[1].querySelector('.native-tool-reason').textContent, /max_uses_exceeded/)
    }
    toggle.click(); toggle.focus()
    const nextBlocks = protocolId === 'responses' ? [{ ...blocks[0], status: 'completed', sources }] : [blocks[0], { ...blocks[1], status: 'completed', errorCode: undefined, sources }]
    mounted.update(toolSnapshot(protocolId, nextBlocks, 2), compactOptions())
    assert.equal(first.querySelector('.native-tool-summary'), toggle); assert.equal(first.querySelector('.native-tool-details'), body)
    assert.equal(body.hidden, false); assert.equal(document.activeElement, toggle)
    const result = mounted.element.querySelectorAll('.native-server-tool').at(-1)
    assert.match(result.querySelector('.native-tool-summary').textContent, /1 个来源/)
    assert.equal(result.querySelector('.native-tool-duration').hidden, true, 'server-tool timing is not invented')
    assert.equal(mounted.element.querySelector('a').textContent, 'Search source')
    assert.equal(mounted.element.querySelectorAll('script').length, 0)
    mounted.dispose(); toggle.click(); assert.equal(body.hidden, false)
  }
})

test('four protocols keep unfactored active requests neutral and transfer focus before hiding request or result controls', t => {
  const document = withDocument(t)
  for (const protocolId of Object.keys(requestTypes)) {
    const module = getProtocolWebModule(protocolId), requests = [toolRequest(protocolId)]
    const mounted = module.mount(toolSnapshot(protocolId, requests), compactOptions([], 'ready')); document.body.append(mounted.element)
    const request = mounted.element.querySelector('.native-function-request'), toggle = request.querySelector('.native-tool-summary')
    const body = request.querySelector('.native-tool-details')
    assert.match(toggle.textContent, /执行事实待同步/); assert.doesNotMatch(toggle.textContent, /执行结果未记录/)
    assert.equal(toggle.dataset.tone, 'neutral'); assert.equal(request.querySelector('.native-tool-reason').hidden, true)
    toggle.click()
    const pendingCopy = body.querySelectorAll('.tool-copy').find(button => button.dataset.copyField === 'request')
    assert.ok(pendingCopy); pendingCopy.focus(); body.scrollTop = 37
    mounted.update(toolSnapshot(protocolId, requests, 2), compactOptions([toolFact('call', { state: 'running', exitCode: undefined, stdout: undefined })]))
    assert.equal(pendingCopy.parentElement.parentElement.hidden, true)
    assert.equal(pendingCopy.parentElement.parentElement.inert, true)
    assert.equal(document.activeElement, body, 'incoming facts cannot strand focus inside the hidden request field')
    assert.equal(body.hidden, false); assert.equal(body.scrollTop, 37)
    const factCopy = body.querySelectorAll('.tool-copy').find(button => button.dataset.copyField === 'command')
    assert.ok(factCopy); factCopy.focus()
    mounted.update(toolSnapshot(protocolId, requests, 3), compactOptions([], 'failed'))
    assert.equal(body.querySelector('.native-tool-observation').hidden, true)
    assert.equal(body.querySelector('.native-tool-observation').inert, true)
    assert.equal(document.activeElement, body, 'an unsuccessful fact read cannot strand focus in the hidden result')
    assert.equal(body.scrollTop, 37); assert.match(toggle.textContent, /执行记录读取失败/)
    mounted.dispose()
  }
})

test('Apply Patch request copies choose patch by tool name when arguments also contain a command', async t => {
  withDocument(t)
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator'), copied = []
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async value => { copied.push(value) } } } })
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'navigator', previous); else delete globalThis.navigator })
  const patchText = '*** Begin Patch\n*** Add File: example.txt\n+literal <text>\n*** End Patch'
  for (const protocolId of Object.keys(requestTypes)) {
    const arguments_ = JSON.stringify({ command: 'never copy this unrelated field', patch: patchText })
    const mounted = getProtocolWebModule(protocolId).mount(toolSnapshot(protocolId, [toolRequest(protocolId, 'request', 'patch', arguments_, 'apply_patch')]), compactOptions([], 'loading'))
    const request = mounted.element.querySelector('.native-function-request'); request.querySelector('.native-tool-summary').click()
    assert.equal(request.querySelector('.native-tool-details').hidden, false)
    assert.equal(request.querySelector('.native-request-input').textContent, patchText)
    const copy = request.querySelectorAll('.tool-copy').find(button => button.dataset.copyField === 'request')
    copy.click(); await Promise.resolve(); await Promise.resolve()
    mounted.dispose()
  }
  assert.deepEqual(copied, Object.keys(requestTypes).map(() => patchText))
})

test('long visible reasoning appends text nodes across clipped frames, validates offsets and releases collapsed content', t => {
  const doc = withDocument(t)
  const protocolId = 'chat-completions'
  const frame = (revision, text, textOffset = 0) => ({ ...snapshot(protocolId), viewRevision: revision, exchanges: [
    { id: 'e', blocks: [{ id: 'thought', type: 'chat.reasoning_content', text, textOffset }] },
  ] })
  const start = '首段' + '文'.repeat(15_998)
  const turn = getProtocolWebModule(protocolId).mount(frame(1, start))
  doc.body.append(turn.element)
  const toggle = turn.element.querySelector('.native-reasoning-toggle')
  const body = turn.element.querySelector('.native-reasoning-body')
  assert.equal(body.childNodes.length, 0)
  toggle.click()
  const firstNode = body.querySelector('.markdown-plain').firstChild
  const more = start.slice(20) + '尾'.repeat(20)
  turn.update(frame(2, more, 20))
  assert.equal(body.querySelector('.markdown-plain').firstChild, firstNode)
  assert.equal(body.textContent, start + '尾'.repeat(20))
  turn.update(frame(3, '更正'.repeat(3500), 100))
  assert.equal(body.textContent, '更正'.repeat(3500))
  turn.update(frame(4, '新'.repeat(8000), 100_000))
  assert.equal(body.textContent, '新'.repeat(8000), 'no guessing across a gap')
  let expected = '新'.repeat(8000)
  for (let index = 1; index < 40; index++) {
    expected += String(index).padStart(4000, '0')
    turn.update(frame(4 + index, expected.slice(-8000), 100_000 + index * 4000))
    assert.ok(expected.endsWith(body.textContent))
    assert.ok(body.textContent.length <= 65_536)
  }
  toggle.click()
  assert.equal(body.childNodes.length, 0)
  turn.update({ ...frame(50, '**最终**'), status: 'committed' })
  assert.equal(body.childNodes.length, 0)
  toggle.click()
  assert.equal(body.querySelector('strong').textContent, '最终')
  turn.dispose()
})

const historyAPI = async (protocolId, payload, more = false) => {
  const { projectHistoryPage, projectHistoryPart } = await import('../packages/app-harness/dist/core/protocol-agents/history.js')
  const record = { id: 'response', seq: 10, kind: 'response', exchangeId: 'e', payload }
  const run = { id: 'r', sessionId: 's', revision: 2, status: 'succeeded', protocolBinding: { protocolId } }
  const view = { ...snapshot(protocolId), status: 'committed', viewRevision: 2, exchanges: projectProtocolRecords(protocolId, [record]) }
  assert.equal(view.exchanges[0].blocks[0].type, 'harness.display_limit')
  const calls = []
  const read = async (id, params, signal) => {
    assert.equal(id, run.id)
    assert.equal(signal.aborted, false)
    calls.push(params.toString())
    if (params.has('activity')) throw new Error('view-unavailable')
    if (params.has('record')) return projectHistoryPart(run, record, Number(params.get('block')), Number(params.get('part')), Number(params.get('offset')))
    if (params.has('before')) return projectHistoryPage(run, [{ ...record, seq: 8, exchangeId: 'older', payload: { choices: [{ message: { content: '早期回复' } }] } }], false)
    return projectHistoryPage(run, [record], more)
  }
  return { calls, read, view }
}
const afterHistory = () => new Promise(resolve => setImmediate(resolve))

test('a clipped answer, its saved prefix and expanded reasoning form one continuous transcript', async t => {
  const doc = withDocument(t), protocolId = 'chat-completions'
  const response = '完整回答' + 'x'.repeat(30_000)
  const thought = '思考'.repeat(32_768) + '最后一段'
  const { read, view, calls } = await historyAPI(protocolId, { choices: [{ message: { reasoning_content: thought, content: response }, finish_reason: 'stop' }] }, true)
  const turn = getProtocolWebModule(protocolId).mount(view, { presentation: 'compact', history: read })
  doc.body.append(turn.element)
  await afterHistory()
  assert.equal(turn.element.querySelectorAll('[data-native-type="chat.content"]').at(-1).textContent, response)
  const body = turn.element.querySelector('.native-reasoning-body')
  assert.equal(body.textContent, '')
  assert.deepEqual(calls, ['history=1', 'history=1&before=10'])
  turn.element.querySelector('.native-reasoning-toggle').click()
  await afterHistory()
  assert.equal(body.textContent, thought)
  assert.match(turn.element.textContent, /早期回复/)
  assert.equal(turn.element.querySelectorAll('[data-native-type="chat.content"]').at(-1).textContent, response)
  assert.ok(turn.element.textContent.indexOf('早期回复') < turn.element.textContent.indexOf('完整回答'))
  assert.doesNotMatch(turn.element.textContent, /查看更早|返回实时|读取完整|查看较新|下一段|上一段/)
  turn.dispose()
})

test('a blank prefix of a deferred message must not hide the continuation', async t => {
  const doc = withDocument(t), text = ' '.repeat(65_536) + 'Visible continuation'
  const samples = {
    'gemini-interactions': { status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text }] }] },
    'anthropic-messages': { stop_reason: 'end_turn', content: [{ type: 'text', text }] },
    responses: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] },
    'chat-completions': { choices: [{ message: { reasoning_content: 'Thought', content: text,
      tool_calls: [{ id: 'after', function: { name: 'bash', arguments: '{}' } }] } }] },
  }
  for (const [id, payload] of Object.entries(samples)) {
    const { read, view } = await historyAPI(id, payload)
    const turn = getProtocolWebModule(id).mount(view, { presentation: 'compact', history: read })
    doc.body.append(turn.element)
    await afterHistory()
    const block = turn.element.querySelector('[data-native-type="' + content[id][0].type + '"]')
    assert.equal(block.hidden, false, id)
    assert.equal(block.inert, false, id)
    assert.match(block.textContent, /Visible continuation/)
    turn.dispose()
  }
})

test('all protocols can expand a long saved thought even when its preview is whitespace', async t => {
  const doc = withDocument(t), text = ' '.repeat(256) + '重要内容'.repeat(6000)
  const samples = {
    'gemini-interactions': { status: 'completed', steps: [{ type: 'thought', summary: [{ text }], signature: 'private' }] },
    'anthropic-messages': { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: text, signature: 'private' }] },
    responses: { status: 'completed', output: [{ type: 'reasoning', summary: [{ text }], encrypted_content: 'private' }] },
    'chat-completions': { choices: [{ message: { reasoning_content: text } }] },
  }
  for (const [id, payload] of Object.entries(samples)) {
    const { read, view, calls } = await historyAPI(id, payload)
    const turn = getProtocolWebModule(id).mount(view, { presentation: 'compact', history: read })
    doc.body.append(turn.element)
    await afterHistory()
    const reasoning = turn.element.querySelector('.native-reasoning')
    assert.equal(reasoning.hidden, false)
    assert.equal(calls.length, 1)
    reasoning.querySelector('.native-reasoning-toggle').click()
    await afterHistory()
    assert.equal(calls.length, 2)
    assert.match(reasoning.textContent, /重要内容/)
    assert.doesNotMatch(reasoning.textContent, /private/)
    turn.dispose()
  }
})

test('history rejects cross-Run pages, allows retry, and discards late responses on disposal', async t => {
  const doc = withDocument(t), protocolId = 'chat-completions'
  const { view, read } = await historyAPI(protocolId, { choices: [{ message: { content: 'x'.repeat(20_000) } }] })
  let signal, resolve, calls = 0
  const turn = getProtocolWebModule(protocolId).mount(view, { presentation: 'compact', history: async (...args) => {
    if (calls++ === 0) {
      const page = await read(...args)
      page.snapshot.runId = 'other'
      page.snapshot.exchanges[0].blocks[0].text = 'wrong-run'
      return page
    }
    signal = args[2]
    return new Promise(done => { resolve = done })
  } })
  doc.body.append(turn.element)
  await afterHistory()
  assert.doesNotMatch(turn.element.textContent, /wrong-run/)
  assert.match(turn.element.textContent, /读取失败/)
  turn.element.querySelector('.native-history').querySelector('button').click()
  assert.equal(signal.aborted, false)
  turn.dispose()
  assert.equal(signal.aborted, true)
  resolve({ snapshot: { ...view, exchanges: [] }, fields: [] })
  await afterHistory()
  assert.equal(doc.body.childNodes.length, 0)
})

function visibility(t) {
  const previous = globalThis.IntersectionObserver, targets = new Map()
  globalThis.IntersectionObserver = class {
    constructor(listener) { this.listener = listener }
    observe(element) { targets.set(element, this) }
    unobserve(element) { targets.delete(element) }
    disconnect() { for (const [element, owner] of targets) if (owner === this) targets.delete(element) }
  }
  t.after(() => { globalThis.IntersectionObserver = previous })
  return {
    targets,
    report(element, isIntersecting, height = 932) {
      assert.ok(targets.has(element), 'page or segment must be observed')
      targets.get(element).listener([{ target: element, isIntersecting, boundingClientRect: { height } }])
    },
  }
}

function clippedRequest() {
  const protocolId = 'chat-completions'
  const exchanges = projectProtocolRecords(protocolId, [{ id: 'request', kind: 'request', exchangeId: 'e',
    payload: { messages: [{ role: 'user', content: 'x'.repeat(17_500) }] } }])
  const view = { ...snapshot(protocolId), status: 'committed', exchanges }
  return { view, empty: { snapshot: { ...view, exchanges: [] }, fields: [] } }
}

for (const observe of [false, true]) test(`a request-only terminal turn keeps its clipping notice and finishes empty history (observer: ${observe})`, async t => {
  const doc = withDocument(t), observer = observe ? visibility(t) : undefined
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { view, empty } = clippedRequest(), queries = []
  const turn = getProtocolWebModule(view.protocolId).mount(view, { presentation: 'compact', history: async (_id, query) => {
    queries.push(query.toString())
    return empty
  } })
  doc.body.append(turn.element)
  const page = turn.element.querySelector('.native-history-page')
  observer?.report(page, true)
  t.mock.timers.tick(200)
  assert.match(turn.element.textContent, /正在加载/)
  const check = () => {
    assert.equal(turn.element.textContent, '当前仅显示部分内容。')
    assert.equal(turn.element.querySelector('.native-notice').hidden, false)
    assert.equal(turn.element.querySelector('button'), null)
    assert.deepEqual(queries, ['history=1'])
  }
  await afterHistory()
  check()
  observer?.report(page, false)
  turn.update({ ...view })
  observer?.report(page, true)
  await afterHistory()
  t.mock.timers.tick(200)
  check()
  turn.dispose()
  if (observer) assert.equal(observer.targets.size, 0)
})

test('a newer committed frame replaces empty history and its saved page cannot disappear on re-entry', async t => {
  const doc = withDocument(t), { report } = visibility(t), { view, empty } = clippedRequest()
  const saved = await historyAPI(view.protocolId, { choices: [{ message: { content: 'Full answer' + 'x'.repeat(20_000) } }] })
  let reads = 0
  const turn = getProtocolWebModule(view.protocolId).mount(view, { presentation: 'compact',
    history: async (...args) => ++reads === 2 ? saved.read(...args) : empty })
  doc.body.append(turn.element)
  const page = turn.element.querySelector('.native-history-page')
  report(page, true)
  await afterHistory()
  assert.equal(turn.element.textContent, '当前仅显示部分内容。')
  turn.update(saved.view)
  report(page, true)
  await afterHistory()
  assert.match(turn.element.textContent, /^Full answer/)
  assert.equal(turn.element.querySelector('.native-notice'), null)
  report(page, false)
  report(page, true)
  await afterHistory()
  assert.match(turn.element.querySelector('.native-history').textContent, /读取失败/)
  assert.equal(reads, 3)
  turn.dispose()
})

test('an empty live first page can be read again for a new call and on settlement', async t => {
  const doc = withDocument(t), { view, empty } = clippedRequest()
  const live = { ...view, status: 'provisional' }
  const next = { ...live, viewRevision: 3, exchanges: [...live.exchanges, { id: 'next', blocks: [{ id: 'reply', type: 'chat.content', text: 'Live' }] }] }
  let calls = 0
  const turn = getProtocolWebModule(view.protocolId).mount(live, { presentation: 'compact', history: async () => {
    calls++
    if (calls < 3) return { ...empty, snapshot: { ...empty.snapshot, status: 'provisional' } }
    return { fields: [], snapshot: { ...snapshot(view.protocolId), status: 'committed' } }
  } })
  doc.body.append(turn.element)
  await afterHistory()
  turn.update({ ...live, viewRevision: 2 })
  assert.equal(calls, 1)
  turn.update(next)
  await afterHistory()
  assert.equal(calls, 2)
  assert.equal(turn.element.textContent, 'Live')
  turn.update({ ...next, status: 'committed' })
  await afterHistory()
  assert.equal(calls, 3)
  assert.equal(turn.element.textContent, 'Answer')
  turn.dispose()
})

test('empty history cannot bypass identity, field, status or pagination checks', async t => {
  const doc = withDocument(t), { view, empty } = clippedRequest()
  const invalid = [
    ...[{ runId: 'other' }, { sessionId: 'other' }, { protocolId: 'responses' }, { status: 'provisional' }]
      .map(patch => ({ ...empty, snapshot: { ...empty.snapshot, ...patch } })),
    { ...empty, fields: [{ at: [0, 0, 0], record: 1, block: 0, part: 0, total: 10 }] },
    { ...empty, referencesOmitted: true },
    { ...empty, older: { before: 0 } }, { ...empty, older: { before: 2 } },
  ]
  let index = 0
  const turn = getProtocolWebModule(view.protocolId).mount(view, { presentation: 'compact', history: async () => invalid[index++] ?? empty })
  doc.body.append(turn.element)
  for (const page of invalid) {
    await afterHistory()
    assert.match(turn.element.textContent, /读取失败/, JSON.stringify(page))
    turn.element.querySelector('button').click()
  }
  await afterHistory()
  assert.equal(turn.element.textContent, '当前仅显示部分内容。')
  turn.dispose()
})

test('a continuation cannot be empty or point towards newer records', async t => {
  const doc = withDocument(t), { view, empty } = clippedRequest()
  const saved = { fields: [], snapshot: { ...snapshot(view.protocolId), status: 'committed' }, older: { before: 3 } }
  for (const invalid of [empty, { ...saved, older: { before: 4 } }]) {
    const queries = []
    const turn = getProtocolWebModule(view.protocolId).mount(view, { presentation: 'compact', history: async (_id, query) => {
      queries.push(query.toString())
      return query.has('before') ? invalid : saved
    } })
    doc.body.append(turn.element)
    await afterHistory()
    assert.deepEqual(queries, ['history=1', 'history=1&before=3'])
    assert.match(turn.element.textContent, /读取失败/)
    assert.equal(turn.element.querySelector('button').textContent, '重新读取')
    assert.equal(turn.element.querySelector('.native-exchange').textContent, 'Answer')
    turn.dispose()
  }
})

test('scrolling fetches adjacent pages once and restores the same text and folds after eviction', async t => {
  const doc = withDocument(t), { targets, report } = visibility(t)
  const { view, read, calls } = await historyAPI('chat-completions', { choices: [{ message: { reasoning_content: '想法', content: '文字'.repeat(12_000) } }] }, true)
  const turn = getProtocolWebModule(view.protocolId).mount(view, { presentation: 'compact', history: read })
  doc.body.append(turn.element)
  const latest = turn.element.querySelector('.native-history-page')
  assert.equal(calls.length, 0)
  report(latest, true)
  await afterHistory()
  const [older] = turn.element.querySelectorAll('.native-history-page')
  const control = latest.querySelector('.native-reasoning-toggle')
  control.click()
  assert.equal(calls.length, 1)
  report(older, true)
  report(older, true)
  await afterHistory()
  assert.equal(calls.length, 2)
  assert.match(turn.element.textContent, /早期回复/)
  assert.equal(latest.querySelector('.native-reasoning-toggle'), control)
  assert.equal(control.getAttribute('aria-expanded'), 'true')
  report(older, false, 234)
  assert.equal(older.style.height, '234px')
  assert.doesNotMatch(turn.element.textContent, /早期回复/)
  report(older, true)
  await afterHistory()
  assert.equal(older.style.height, '')
  assert.match(turn.element.textContent, /早期回复/)
  assert.equal(calls.length, 3)
  report(latest, false)
  report(latest, true)
  await afterHistory()
  assert.equal(latest.querySelector('.native-reasoning-toggle').getAttribute('aria-expanded'), 'true')
  assert.equal(turn.element.querySelectorAll('.native-history-page').length, 2)
  turn.dispose()
  assert.equal(targets.size, 0)
})

test('a cancelled automatic field read does not retry until the user asks', async t => {
  const doc = withDocument(t)
  const { view, read } = await historyAPI('chat-completions', { choices: [{ message: { content: '正'.repeat(80_000) } }] })
  let attempts = 0
  const turn = getProtocolWebModule(view.protocolId).mount(view, { presentation: 'compact', history: async (...args) => {
    if (args[1].has('record')) {
      attempts++
      if (attempts < 3) throw new DOMException('Stale view', 'AbortError')
      throw new Error('unexpected retry')
    }
    return read(...args)
  } })
  doc.body.append(turn.element)
  await afterHistory()
  assert.equal(attempts, 1)
  const button = turn.element.querySelectorAll('button').find(button => button.textContent === '重新读取')
  button.click()
  await afterHistory()
  assert.equal(attempts, 2)
  assert.doesNotMatch(turn.element.textContent, /读取失败/)
  turn.dispose()
})

test('offscreen history releases loaded segments, keeping the reserved height until the page comes back', async t => {
  const doc = withDocument(t)
  const { targets, report } = visibility(t)
  const { view, read, calls } = await historyAPI('chat-completions', { choices: [{ message: { content: '完整正文' + 'x'.repeat(21_000) } }] })
  const turn = getProtocolWebModule(view.protocolId).mount(view, { presentation: 'compact', history: read })
  const page = turn.element.querySelector('.native-history-page')
  doc.body.append(turn.element)
  await afterHistory()
  assert.deepEqual(calls, [])
  report(page, true)
  await afterHistory()
  assert.match(turn.element.textContent, /完整正文/)
  report(page, false)
  assert.equal(page.style.height, '932px')
  assert.doesNotMatch(turn.element.textContent, /完整正文/)
  report(page, true)
  await afterHistory()
  assert.equal(page.style.height, '')
  assert.match(turn.element.textContent, /完整正文/)
  assert.equal(calls.length, 2)
  turn.dispose()
  assert.equal(targets.size, 0)
})

test('an open tool shows saved argument segments instead of silently replacing them with execution parameters', async t => {
  const doc = withDocument(t)
  const args = '{"path":"' + 'x'.repeat(70_000) + 'tail"}'
  const { view, read } = await historyAPI('chat-completions', { choices: [{ message: { tool_calls: [{ id: 'req', function: { name: 'read', arguments: args } }] } }] })
  const toolContext = { runId: 'r', readiness: 'ready', runStatus: 'completed', facts: [{ exchangeId: 'e', requestId: 'req',
    name: 'read', occurrence: 0, call: { id: 'req', name: 'read', state: 'completed', arguments: { path: 'executed' }, result: {} } }] }
  const turn = getProtocolWebModule(view.protocolId).mount(view, { presentation: 'compact', history: read, toolContext })
  doc.body.append(turn.element)
  await afterHistory()
  turn.element.querySelector('.native-function-request').querySelector('.native-tool-summary').click()
  await afterHistory()
  const text = turn.element.querySelector('.native-tool-arguments')
  assert.equal(text.textContent, args)
  assert.doesNotMatch(text.textContent, /executed/)
  assert.match(turn.element.textContent, /仅显示模型原始参数/)
  turn.dispose()
})

test('a live clipped tail stays in order when history catches up and re-anchors after a missed exchange', async t => {
  const doc = withDocument(t)
  const block = (id, text) => ({ id, blocks: [{ type: 'chat.content', id: 'message', text }] })
  const limit = { id: 'display-limit', blocks: [{ id: 'limit', type: 'harness.display_limit', text: 'clipped' }] }
  const frame = (viewRevision, ...ids) => ({ ...snapshot('chat-completions'), viewRevision,
    exchanges: [limit, ...ids.map(id => block(id, 'live-' + id))] })
  const reads = [], options = { presentation: 'compact', history: async (_run, query) => {
    reads.push(query.toString())
    const ids = reads.length === 1 ? ['A'] : ['A', 'B']
    return { fields: [], snapshot: { ...snapshot('chat-completions'), exchanges: ids.map(id => block(id, 'saved-' + id)) } }
  } }
  const turn = getProtocolWebModule('chat-completions').mount(frame(1, 'A'), options)
  doc.body.append(turn.element)
  await afterHistory()
  assert.equal(turn.element.textContent, 'saved-A')
  turn.update(frame(2, 'B'), { ...options, reading: true })
  turn.update(frame(3, 'C'), { ...options, reading: true })
  assert.equal(turn.element.textContent, 'saved-A')
  assert.equal(reads.length, 1)
  turn.follow()
  await afterHistory()
  assert.equal(turn.element.textContent, 'saved-Asaved-Blive-C')
  turn.update(frame(4, 'C'), options)
  turn.update(frame(5, 'C'), options)
  assert.equal(reads.length, 2, 'text revisions within a call do not re-read its saved history')
  turn.dispose()
})

test('a newer saved page cannot duplicate the pinned live exchange and repeated cursors stop at one retry', async t => {
  const doc = withDocument(t), { report } = visibility(t)
  const { view } = await historyAPI('chat-completions', { choices: [{ message: { content: 'tail'.repeat(6000) } }] })
  const a = { id: 'e', blocks: [{ type: 'chat.content', id: 'message', text: 'saved-A' }] }
  const b = { id: 'b', blocks: [{ type: 'chat.content', id: 'message', text: 'saved-B' }] }
  let calls = 0
  const turn = getProtocolWebModule(view.protocolId).mount({ ...view, status: 'provisional' }, {
    presentation: 'compact', history: async () => {
      calls++
      return { fields: [], snapshot: { ...view, exchanges: [a, b] }, older: { before: 3 } }
    },
  })
  doc.body.append(turn.element)
  report(turn.element.querySelector('.native-history-edge'), true)
  await afterHistory()
  assert.equal(turn.element.textContent, 'saved-Asaved-B')
  const older = turn.element.querySelector('.native-history-page')
  report(older, true)
  await afterHistory()
  report(older, true)
  await afterHistory()
  assert.equal(calls, 2)
  assert.match(turn.element.textContent, /读取失败/)
  assert.equal(turn.element.querySelectorAll('.native-exchange').length, 2)
  turn.dispose()
})

test('long saved reasoning loads by visibility, validates surrogate offsets and releases text when folded', async t => {
  const doc = withDocument(t), { targets, report } = visibility(t)
  const thought = '开'.repeat(65_535) + '🌐' + '中'.repeat(65_534) + '结尾'
  const { view, read, calls } = await historyAPI('chat-completions', { choices: [{ message: { reasoning_content: thought } }] })
  const turn = getProtocolWebModule(view.protocolId).mount(view, { presentation: 'compact', history: read })
  doc.body.append(turn.element)
  const page = turn.element.querySelector('.native-history-page')
  report(page, true)
  await afterHistory()
  const toggle = page.querySelector('.native-reasoning-toggle')
  toggle.click()
  const first = page.querySelector('.native-history-segment')
  assert.equal(calls.length, 1)
  report(first, true)
  await afterHistory()
  assert.equal(first.textContent, thought.slice(0, 65_535))
  const second = first.nextSibling
  report(first, false, 9000)
  assert.equal(first.style.height, '9000px')
  assert.equal(first.textContent, '')
  report(second, true)
  await afterHistory()
  assert.match(calls.at(-1), /offset=65535$/)
  assert.ok(second.textContent.startsWith('🌐'))
  assert.equal(calls.length, 3, 'only the requested segments are read')
  report(first, true)
  await afterHistory()
  assert.equal(first.textContent + second.textContent, thought.slice(0, -2))
  assert.equal(page.querySelectorAll('.native-history-segment').length, 3)
  toggle.click()
  assert.equal(targets.size, 1)
  assert.equal(page.querySelector('.native-reasoning-body').textContent, '')
  turn.dispose()
  assert.equal(targets.size, 0)
})

test('compact activity preserves independent folds when an incomplete history page is released and reloaded', async t => {
  const doc = withDocument(t), { report } = visibility(t), { view } = clippedRequest()
  const protocolId = view.protocolId, step = id => activityExchange(protocolId, id)
  const exchanges = [step('a'), step('b'), { id: 'progress', blocks: [{ id: 'text', type: 'chat.content', text: 'Progress' }] },
    step('c'), step('d'), { id: 'answer', blocks: content[protocolId] }]
  const options = compactOptions(['a', 'b', 'c', 'd'].map(id => toolFact('call', {}, id)))
  options.toolContext.runStatus = 'completed'
  const turn = getProtocolWebModule(protocolId).mount(view, { ...options, history: async (_, query) => {
    if (query.has('activity')) throw new Error('view-unavailable')
    return { snapshot: { ...view, exchanges }, fields: [], older: { before: 10 } }
  } })
  doc.body.append(turn.element)
  await afterHistory()
  const page = turn.element.querySelector('.native-history-page')
  report(page, true)
  await afterHistory()
  const toggles = page.querySelectorAll('.native-activity-toggle')
  assert.equal(toggles.length, 2, 'partial history cannot establish a single summary for the whole turn')
  toggles[1].click()
  report(page, false)
  assert.equal(page.childNodes.length, 0)
  report(page, true)
  await afterHistory()
  assert.deepEqual(page.querySelectorAll('.native-activity-toggle').map(toggle => toggle.getAttribute('aria-expanded')), ['false', 'true'])
  assert.equal(page.querySelectorAll('.native-tool-details').filter(shown).length, 0)
  turn.dispose()
})

test('a complete leading preview skips a redundant read, and re-opening an unloaded tool group only opens the group', async t => {
  const doc = withDocument(t), { report } = visibility(t)
  const args = JSON.stringify({ text: 'x'.repeat(7000) })
  const { view, read, calls } = await historyAPI('chat-completions', { choices: [{ message: {
    content: 'FIRST' + 'a'.repeat(69_999), tool_calls: ['one', 'two'].map(id => ({ id, function: { name: 'read', arguments: args } })),
  } }] })
  const turn = getProtocolWebModule(view.protocolId).mount(view, { presentation: 'compact', history: read })
  doc.body.append(turn.element)
  const page = turn.element.querySelector('.native-history-page')
  report(page, true)
  await afterHistory()
  const group = page.querySelector('.native-tool-group-toggle')
  group.click()
  const first = page.querySelector('.native-history-segment')
  report(first, true)
  await afterHistory()
  assert.ok(first.textContent.startsWith('FIRST'))
  assert.equal(calls.length, 1)
  group.focus()
  report(page, false, 710)
  assert.equal(page.querySelector('.native-tool-group-toggle'), group)
  doc.activeElement = doc.body
  turn.element.dispatchEvent({ type: 'focusout' })
  await afterHistory()
  assert.equal(page.childNodes.length, 0)
  report(page, true)
  await afterHistory()
  assert.equal(page.querySelector('.native-tool-group-toggle').getAttribute('aria-expanded'), 'true')
  assert.equal(page.querySelector('.native-function-request').querySelector('.native-tool-summary').getAttribute('aria-expanded'), 'false')
  turn.dispose()
})

async function activityHistoryFixture(t, protocolId, records, range, intercept) {
  const doc = withDocument(t), queries = [], frame = { ...snapshot(protocolId), status: 'committed' }
  const { createActivityHistory } = await import('../packages/app-harness/dist/web/protocols/history.js')
  const { projectHistoryPage } = await import('../packages/app-harness/dist/core/protocol-agents/history.js')
  const run = { id: 'r', sessionId: 's', revision: 1, status: 'completed', protocolBinding: { protocolId } }
  const read = async (_, query, signal) => {
    queries.push(query.toString())
    const before = Number(query.get('before')), end = query.has('end') ? Number(query.get('end')) : undefined
    const available = records.filter(record => record.seq < before || record.seq === before && end !== undefined).reverse()
    const page = projectHistoryPage(run, available.slice(0, 8), available.length > 8, end, end === undefined ? undefined : Number(query.get('sub')))
    return intercept ? intercept(page, signal) : page
  }
  const mount = element => ({
    element,
    render(model, options) {
      element.fields = options.fields
      element.replaceChildren(...model.exchanges.flatMap(exchange => exchange.blocks.map(block => {
        const node = doc.createElement('section')
        node.className = 'protocol-block'
        node.dataset.exchangeId = exchange.id; node.dataset.blockId = block.id
        node.block = block
        return node
      })))
    },
    dispose() { element.replaceChildren() },
  })
  const browser = createActivityHistory(doc.body, frame, range, read, mount, undefined, apply => apply())
  const pages = () => doc.body.querySelectorAll('.native-history-page')
  const blocks = () => doc.body.querySelectorAll('.protocol-block')
  return { browser, pages, blocks, queries, doc }
}

test('activity history clips both ends and preserves deferred field addresses across a split reasoning block', async t => {
  const { report, targets } = visibility(t)
  const summary = Array.from({ length: 130 }, (_, index) => ({ text: String(index).padEnd(300, '.') }))
  const message = { type: 'message', content: [{ type: 'output_text', text: 'outside' }] }
  const records = [{ seq: 1, exchangeId: 'prior', kind: 'response', payload: { output: [message] } },
    { seq: 2, exchangeId: 'step', kind: 'response', payload: { output: [message, { type: 'reasoning', summary }, message] } }]
  const position = { record: 2, exchangeId: 'step', block: 1, blockId: 'item-1', sub: 129 }
  const { pages, blocks, browser, queries } = await activityHistoryFixture(t, 'responses', records, { first: position, last: position })
  report(pages()[0], true)
  await afterHistory()
  report(pages()[0], true)
  await afterHistory()
  assert.deepEqual(queries, ['history=1&before=2&end=1&sub=129', 'history=1&before=2&end=1&sub=1'])
  assert.deepEqual(blocks().map(node => node.block.type), ['responses.reasoning', 'responses.reasoning'])
  assert.deepEqual(blocks().flatMap(node => node.block.summary.map(part => parseInt(part.text))), summary.map((_, index) => index))
  assert.deepEqual(pages()[0].fields.map(field => field.at), [[0, 0, 0], [0, 0, 1]])
  assert.deepEqual(pages().flatMap(page => page.fields.map(field => [field.record, field.block, field.part])),
    summary.map((_, index) => [2, 1, index]))
  browser.dispose()
  assert.equal(targets.size, 0)
})

const indexedTools = Array.from({ length: 32 }, (_, index) => ({
  seq: index + 1, exchangeId: 'e' + (index + 1), kind: 'response', payload: { choices: [{ message: {
    tool_calls: [{ id: 'call-' + index, function: { name: 'bash', arguments: '{}' } }],
  } }] },
}))
const indexedToolAt = record => ({ record, exchangeId: 'e' + record, block: 0, blockId: 'choice-0:tool-0', sub: 0 })
const toolRange = { first: indexedToolAt(3), last: indexedToolAt(30) }

test('an issue jumps directly to a cold page and later paging fills the gap exactly once', async t => {
  const { report, targets } = visibility(t)
  const { browser, blocks, pages, queries } = await activityHistoryFixture(t, 'chat-completions', indexedTools, toolRange)
  let target
  const reveal = () => browser.reveal(indexedToolAt(8), element => { target = element })
  reveal()
  await afterHistory()
  assert.deepEqual(queries, ['history=1&before=8&end=0&sub=0'])
  assert.equal(target.dataset.exchangeId, 'e8')
  const visited = new Set([pages()[0]])
  for (let i = 0; i < 5; i++) {
    const page = pages().find(page => !visited.has(page))
    if (!page) break
    visited.add(page)
    report(page, true)
    await afterHistory()
  }
  assert.deepEqual(blocks().map(node => node.dataset.exchangeId), indexedTools.slice(2, 30).map(record => record.exchangeId))
  const before = queries.length
  report(pages()[0], false)
  target = undefined
  reveal()
  await afterHistory()
  assert.equal(target.dataset.exchangeId, 'e8')
  assert.equal(queries.length, before + 1)
  browser.refresh()
  assert.equal(queries.length, before + 1)
  browser.dispose()
  assert.equal(targets.size, 0)
})

test('closing an activity cancels its pending issue jump and discards the late page', async t => {
  visibility(t)
  let finish, signal, revealed = false
  const { browser, doc } = await activityHistoryFixture(t, 'chat-completions', indexedTools, toolRange, (page, abort) => {
    signal = abort
    return new Promise(resolve => { finish = () => resolve(page) })
  })
  browser.reveal(indexedToolAt(8), () => { revealed = true })
  assert.equal(signal.aborted, false)
  browser.dispose()
  assert.equal(signal.aborted, true)
  finish()
  await afterHistory()
  assert.equal(revealed, false)
  assert.equal(doc.body.childNodes.length, 0)
})

async function activityFixture({ completed = true, scoped = false, count = 9, broken = false, progress = false, interval = 0, failAt = -1 } = {}) {
  const { projectRecordContent } = await import('../packages/app-harness/dist/core/protocol-agents/content-index.js')
  const { projectActivityOverview } = await import('../packages/app-harness/dist/core/protocol-agents/activity-overview.js')
  const { projectHistoryPage } = await import('../packages/app-harness/dist/core/protocol-agents/history.js')
  const { mapResourceIds } = await import('../packages/app-harness/dist/web/harness-client.js')
  const map = data => scoped ? mapResourceIds(data, id => 'h:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa:' + id) : data
  const protocolId = 'chat-completions', facts = [], queries = [], requests = []
  const records = Array.from({ length: count }, (_, n) => {
    const exchangeId = 'ex-' + n
    const tools = Array.from({ length: !interval && n < 4 ? 2 : 1 }, (_, k) => {
      const id = 'call-' + n + '-' + k
      facts.push(toolFact(id, broken && n === 0 && k === 1 || n === failAt ? { state: 'failed', exitCode: 71 } : {}, exchangeId))
      return { id, type: 'function', function: { name: 'bash', arguments: '{"command":"pwd"}' } }
    })
    return { seq: n + 1, exchangeId, kind: 'response', payload: { choices: [{ finish_reason: 'tool_calls',
      message: { content: interval && n && !(n % interval) ? 'Progress-' + n : progress && n === 3 ? 'Intermediate update' : '', reasoning_content: 'Thought-' + n, tool_calls: tools } }] } }
  })
  if (completed) records.push({ seq: count + 1, exchangeId: 'answer', kind: 'response', payload: {
    choices: [{ finish_reason: 'stop', message: { content: 'Final answer' } }] } })
  const run = { id: 'r', sessionId: 's', revision: completed ? 3 : 2, status: completed ? 'completed' : 'running', protocolBinding: { protocolId } }
  const limit = { id: 'display-limit', blocks: [{ id: 'limit', type: 'harness.display_limit', text: 'clipped' }] }
  const view = map({ ...snapshot(protocolId), viewRevision: run.revision, status: completed ? 'committed' : 'provisional',
    exchanges: [limit, ...projectProtocolRecords(protocolId, records.slice(-2))] })
  const indexed = records.map(({ seq, exchangeId, payload }) =>
    ({ seq, exchangeId, result: exchangeId === 'answer', content: projectRecordContent(protocolId, payload, false) }))
  const summary = map(await projectActivityOverview(run, indexed, async seq =>
    ({ records: records.filter(item => item.seq === seq), more: false }), new AbortController().signal))
  const history = async (id, params, signal) => {
    assert.equal(id, view.runId)
    assert.equal(signal.aborted, false)
    if (params.toString() === 'activity=1') {
      requests.push({ id, signal })
      return summary
    }
    queries.push(params.toString())
    if (params.has('activity')) {
      const query = Object.fromEntries([...params].map(([key, value]) => [key, key === 'stages' ? true : Number(value)]))
      return map(await projectActivityOverview(run, indexed, async seq =>
        ({ records: records.filter(item => item.seq === seq), more: false }), signal, query))
    }
    const before = Number(params.get('before') ?? Infinity)
    const pending = records.filter(item => item.seq < before || params.has('end') && item.seq === before).reverse()
    return map(projectHistoryPage(run, pending.slice(0,8), pending.length > 8,
      params.has('end') ? Number(params.get('end')) : undefined, params.has('sub') ? Number(params.get('sub')) : undefined))
  }
  const options = { presentation: 'compact', history, toolContext: { runId: view.runId, readiness: 'ready', facts, runStatus: run.status } }
  return { view, options, queries, requests, summary, module: getProtocolWebModule(protocolId) }
}

test('one indexed activity spans 13 calls and 9 thoughts, including on a scoped connection, and pages only when opened', async t => {
  const doc = withDocument(t)
  for (const scoped of [false, true]) {
    const f = await activityFixture({ scoped })
    const turn = f.module.mount(f.view, f.options)
    doc.body.append(turn.element)
    await afterHistory()
    const toggles = () => turn.element.querySelectorAll('.native-activity-toggle')
    assert.deepEqual(toggles().map(toggle => toggle.textContent), ['13 次工具调用 · 9 段推理'])
    assert.equal(f.requests.length, 1)
    assert.equal(f.queries.length, 0)
    assert.equal(turn.element.querySelector('.native-function-request'), null)
    assert.match(turn.element.textContent, /Final answer/)
    toggles()[0].click()
    await afterHistory()
    assert.equal(f.queries.length, 2)
    assert.equal(toggles().length, 1)
    assert.equal(turn.element.querySelectorAll('.native-function-request').length, 13)
    assert.equal(turn.element.querySelectorAll('.native-reasoning').length, 9)
    assert.doesNotMatch(turn.element.querySelector('.native-activity-body').textContent, /Final answer/)
    assert.doesNotMatch(turn.element.textContent, /读取失败|待同步|执行结果未记录/)
    toggles()[0].click()
    assert.equal(turn.element.querySelector('.native-history-page'), null)
    assert.match(turn.element.textContent, /Final answer/)
    turn.dispose()
  }
})

test('a 1,000-response overview stays collapsed and jumps to a failed tool in a cold page', async t => {
  const doc = withDocument(t), { targets } = visibility(t)
  const f = await activityFixture({ count: 1000, broken: true, scoped: true })
  const turn = f.module.mount(f.view, f.options)
  doc.body.append(turn.element)
  await afterHistory()
  assert.equal(turn.element.querySelector('.native-activity-counts').textContent, '1004 次工具调用 · 1000 段推理')
  assert.equal(f.queries.length, 0)
  assert.equal(turn.element.querySelectorAll('.protocol-block').length, 1)
  const issue = turn.element.querySelector('.native-activity-issue')
  assert.match(issue.textContent, /1 项需关注.*退出码：71/)
  issue.click()
  await afterHistory()
  assert.deepEqual(f.queries, ['history=1&before=1&end=3&sub=0'])
  assert.equal(doc.activeElement.getAttribute('aria-expanded'), 'true')
  assert.match(doc.activeElement.textContent, /非零退出/)
  turn.dispose()
  assert.equal(targets.size, 0)
})

test('the live suffix is counted once, then settlement merges progress and preserves the open selection', async t => {
  const doc = withDocument(t)
  const f = await activityFixture({ completed: false, count: 8, progress: true })
  const live = { ...f.view, exchanges: [...f.view.exchanges, { id: 'ex-8', blocks: reasoningBlocks('thinking')['chat-completions'] }] }
  const turn = f.module.mount(live, f.options)
  doc.body.append(turn.element)
  await afterHistory()
  const toggles = () => turn.element.querySelectorAll('.native-activity-toggle')
  assert.equal(toggles().length, 2)
  assert.match(turn.element.textContent, /Intermediate update/)
  assert.match(toggles()[1].textContent, /6 次工具调用 · 5 段推理.*正在推理/)
  const following = await activityFixture({ completed: false, count: 9, progress: true })
  turn.update({ ...following.view, viewRevision: 20 }, following.options)
  await afterHistory()
  assert.equal(following.requests.length, 0, 'a text delta in the current exchange does not reload the index')
  assert.match(toggles()[1].textContent, /7 次工具调用 · 5 段推理/)
  toggles()[1].click()
  await afterHistory()
  const final = await activityFixture({ progress: true })
  turn.update(final.view, final.options)
  await afterHistory()
  assert.deepEqual(toggles().map(toggle => toggle.textContent),
    ['13 次工具调用 · 9 段推理', '6 次工具调用 · 4 段推理', '7 次工具调用 · 5 段推理'])
  assert.deepEqual(toggles().map(toggle => toggle.getAttribute('aria-expanded')), ['true', 'false', 'true'])
  assert.match(turn.element.querySelector('.native-activity-body').textContent, /Intermediate update/)
  assert.doesNotMatch(turn.element.querySelector('.native-activity-body').textContent, /Final answer/)
  turn.dispose()
})

test('a stale or unavailable activity overview falls back to history and a closed Turn ignores a late result', async t => {
  const doc = withDocument(t)
  for (const invalid of [async () => { throw new Error('view-unavailable') }, async summary => ({ ...summary, revision: 111 })]) {
    const f = await activityFixture()
    const turn = f.module.mount(f.view, { ...f.options, history: (id, query, signal) =>
      query.has('activity') ? invalid(f.summary) : f.options.history(id, query, signal) })
    doc.body.append(turn.element)
    await afterHistory()
    assert.equal(f.queries[0], 'history=1')
    assert.match(turn.element.textContent, /Final answer/)
    turn.dispose()
  }
  let finish, signal
  const f = await activityFixture()
  const turn = f.module.mount(f.view, { ...f.options, history: (_, query, abort) => {
    assert.equal(query.toString(), 'activity=1')
    signal = abort
    return new Promise(resolve => { finish = resolve })
  } })
  doc.body.append(turn.element)
  turn.dispose()
  assert.equal(signal.aborted, true)
  finish(f.summary)
  await afterHistory()
  assert.equal(f.queries.length, 0)
  assert.equal(doc.body.childNodes.length, 0)
})

test('an unchanged indexed prefix keeps its mounted tools, focus and requests across new exchanges', async t => {
  const doc = withDocument(t)
  const f = await activityFixture({ completed: false, progress: true, count: 8 })
  const turn = f.module.mount(f.view, f.options)
  doc.body.append(turn.element)
  await afterHistory()
  const header = turn.element.querySelector('.native-activity-toggle')
  header.click()
  await afterHistory()
  const group = turn.element.querySelector('.native-tool-group-toggle')
  group.click()
  const button = turn.element.querySelector('.native-function-request').querySelector('.native-tool-summary')
  button.click(); button.focus()
  const next = await activityFixture({ completed: false, progress: true, count: 9 })
  turn.update({ ...next.view, viewRevision: 6 }, next.options)
  await afterHistory()
  assert.equal(turn.element.querySelector('.native-activity-toggle'), header)
  assert.equal(button.isConnected, true)
  assert.equal(doc.activeElement, button)
  assert.equal(button.getAttribute('aria-expanded'), 'true')
  assert.equal(next.queries.length, 0)
  header.click(); header.click()
  await afterHistory()
  assert.equal(turn.element.querySelector('.native-tool-group-toggle').getAttribute('aria-expanded'), 'true')
  assert.equal(turn.element.querySelector('.native-function-request').querySelector('.native-tool-summary').getAttribute('aria-expanded'), 'true')
  turn.dispose()
})

test('evicting the live overlap within one long exchange cannot leave stale text on screen', async t => {
  const doc = withDocument(t)
  const f = await activityFixture({ completed: false })
  const live = text => ({ id: 'current', blocks: [{ type: 'chat.content', id: 'message', text }] })
  const turn = f.module.mount({ ...f.view, exchanges: [...f.view.exchanges, live('initial')] }, f.options)
  doc.body.append(turn.element)
  await afterHistory()
  assert.match(turn.element.textContent, /initial/)
  turn.update({ ...f.view, viewRevision: 12, exchanges: [f.view.exchanges[0], live('newest fragment')] }, f.options)
  await afterHistory()
  assert.match(turn.element.textContent, /newest fragment/)
  assert.doesNotMatch(turn.element.textContent, /initial/)
  turn.dispose()
})

test('a settled turn keeps the same stage boundaries with and without clipping in all four protocols', async t => {
  const doc = withDocument(t)
  const { projectRecordContent } = await import('../packages/app-harness/dist/core/protocol-agents/content-index.js')
  const { projectActivityOverview } = await import('../packages/app-harness/dist/core/protocol-agents/activity-overview.js')
  const samples = {
    'chat-completions': (text, id) => ({ choices: [{ finish_reason: id ? 'tool_calls' : 'stop', message: {
      content: text, reasoning_content: 'Think', ...(id ? { tool_calls: [{ id, function: { name: 'bash', arguments: '{}' } }] } : {}),
    } }] }),
    responses: (text, id) => ({ status: 'completed', output: [
      { type: 'reasoning', summary: [{ text: 'Think' }] },
      { type: 'message', phase: id ? 'commentary' : 'final_answer', content: [{ type: 'output_text', text }] },
      ...(id ? [{ type: 'function_call', call_id: id, name: 'bash', arguments: '{}' }] : []),
    ] }),
    'anthropic-messages': (text, id) => ({ stop_reason: id ? 'tool_use' : 'end_turn', content: [
      { type: 'thinking', thinking: 'Think' }, { type: 'text', text }, ...(id ? [{ type: 'tool_use', id, name: 'bash', input: {} }] : []),
    ] }),
    'gemini-interactions': (text, id) => ({ status: id ? 'requires_action' : 'completed', steps: [
      { type: 'thought', summary: [{ text: 'Think' }] }, { type: 'model_output', content: [{ type: 'text', text }] },
      ...(id ? [{ type: 'function_call', id, name: 'bash', arguments: {} }] : []),
    ] }),
  }
  for (const [protocolId, payload] of Object.entries(samples)) {
    const rows = [payload('', 'a'), payload('Progress', 'b'), payload('Answer')].map((payload, i) =>
      ({ seq: i + 1, exchangeId: 'e' + i, kind: 'response', payload }))
    const indexed = rows.map(record => ({ ...record, result: record.seq === 3, content: projectRecordContent(protocolId, record.payload, false) }))
    const run = { id: 'r', sessionId: 's', protocolBinding: { protocolId }, revision: 1, status: 'completed' }
    const exchanges = projectProtocolRecords(protocolId, rows)
    for (const clipped of [false, true]) {
      const queries = []
      const view = { ...snapshot(protocolId), status: 'committed', exchanges: clipped ? [
        { id: 'display-limit', blocks: [{ id: 'clip', type: 'harness.display_limit', text: 'clipped' }] }, exchanges.at(-1),
      ] : exchanges }
      const options = compactOptions([toolFact('a', {}, 'e0'), toolFact('b', {}, 'e1')])
      options.toolContext.runStatus = 'completed'
      const turn = getProtocolWebModule(protocolId).mount(view, { ...options, history: async (_, params, signal) => {
        queries.push(params.toString())
        return projectActivityOverview(run, indexed, async seq => ({ records: [rows[seq - 1]], more: false }), signal,
          params.has('stages') ? { stages: true } : {})
      } })
      doc.body.append(turn.element)
      await afterHistory()
      const toggles = () => turn.element.querySelectorAll('.native-activity-toggle')
      assert.equal(toggles().length, 1, protocolId)
      assert.match(turn.element.textContent, /Answer/)
      assert.doesNotMatch(turn.element.textContent, /Progress/)
      toggles()[0].click()
      await afterHistory()
      assert.deepEqual(toggles().map(button => button.textContent), ['2 次工具调用 · 3 段推理', '1 次工具调用 · 2 段推理', '1 次工具调用 · 1 段推理'], protocolId)
      assert.match(turn.element.textContent, /Progress/)
      assert.doesNotMatch(turn.element.querySelector('.native-activity-body').textContent, /Answer/)
      assert.equal(turn.element.querySelector('.native-function-request'), null)
      assert.equal(turn.element.querySelector('.native-reasoning'), null)
      assert.deepEqual(queries, clipped ? ['activity=1', 'activity=1&stages=1'] : [])
      turn.dispose()
    }
  }
})

test('a scoped stage page can be replaced and restored, and an issue opens only its distant stage', async t => {
  const doc = withDocument(t)
  const f = await activityFixture({ scoped: true, count: 1000, interval: 5, failAt: 998 })
  const turn = f.module.mount(f.view, f.options)
  doc.body.append(turn.element)
  await afterHistory()
  const headers = () => turn.element.querySelectorAll('.native-activity-toggle')
  const nav = () => turn.element.querySelectorAll('.native-stage-page')
  headers()[0].click()
  await afterHistory()
  assert.equal(headers().length, 13)
  assert.deepEqual(f.queries, ['activity=1&stages=1'])
  nav()[0].click()
  await afterHistory()
  assert.match(f.queries.at(-1), /offset=24/)
  assert.match(turn.element.textContent, /Progress-65/)
  assert.equal(turn.element.querySelector('.native-text').textContent, 'Progress-65')
  nav()[0].click()
  await afterHistory()
  assert.match(f.queries.at(-1), /before=24/)
  headers()[2].click()
  await afterHistory()
  assert.equal(turn.element.querySelectorAll('.native-function-request').length, 5)
  headers()[0].click()
  assert.equal(turn.element.querySelector('.native-function-request'), null)
  headers()[0].click()
  await afterHistory()
  assert.deepEqual(headers().filter(b => b.getAttribute('aria-expanded') === 'true'), [headers()[0], headers()[2]])
  headers()[0].click()
  f.queries.length = 0
  turn.element.querySelector('.native-activity-issue').click()
  await afterHistory()
  assert.equal(f.queries[0], 'activity=1&stages=1&call=998')
  assert.ok(f.queries.length <= 3)
  assert.match(doc.activeElement.parentElement.dataset.exchangeId, /:ex-998$/)
  assert.equal(doc.activeElement.getAttribute('aria-expanded'), 'true')
  assert.match(turn.element.textContent, /Final answer/)
  turn.dispose()
})

test('closing an outer stage cancels its directory read and ignores late data, and a bad page retains history access', async t => {
  const doc = withDocument(t), f = await activityFixture({ interval: 5, count: 25 })
  let release, cancelled, requests = 0
  const turn = f.module.mount(f.view, { ...f.options, history: (id, query, signal) => {
    if (!query.has('stages')) return f.options.history(id, query, signal)
    if (++requests > 1) return Promise.resolve({ invalid: true })
    cancelled = signal
    return new Promise(resolve => { release = resolve })
  } })
  doc.body.append(turn.element)
  await afterHistory()
  const outer = turn.element.querySelector('.native-activity-toggle')
  outer.click()
  await afterHistory()
  outer.click()
  assert.ok(cancelled.aborted)
  release(f.summary)
  await afterHistory()
  assert.equal(turn.element.querySelector('.native-activity-body').childNodes.length, 0)
  assert.deepEqual(f.queries, [])
  outer.click()
  await afterHistory()
  assert.match(turn.element.textContent, /阶段摘要暂不可用/)
  assert.match(f.queries[0], /history=1/)
  assert.match(turn.element.textContent, /Final answer/)
  turn.dispose()
})

test('older live stages stay reachable and settlement restores a late open stage outside the first page', async t => {
  const doc = withDocument(t), live = await activityFixture({ completed: false, count: 200, interval: 5 })
  const turn = live.module.mount(live.view, live.options)
  doc.body.append(turn.element)
  await afterHistory()
  const headers = () => turn.element.querySelectorAll('.native-activity-toggle')
  turn.element.querySelector('.native-stage-page').click()
  await afterHistory()
  assert.equal(headers().length, 40)
  assert.equal(turn.element.querySelector('.native-text').textContent, 'Progress-5')
  assert.match(live.queries[0], /activity=1&before=/)
  headers()[37].click()
  headers()[37].focus()
  await afterHistory()
  const done = await activityFixture({ count: 200, interval: 5 })
  turn.update(done.view, done.options)
  await afterHistory()
  assert.match(done.queries[0], /offset=74/)
  assert.equal(headers()[1].getAttribute('aria-expanded'), 'true')
  assert.equal(doc.activeElement, headers()[1])
  assert.match(turn.element.textContent, /Progress-190/)
  assert.match(turn.element.textContent, /Final answer/)
  turn.dispose()
})

test('an unavailable older window switches to history without concealing earlier records', async t => {
  const doc = withDocument(t), f = await activityFixture({ completed: false, interval: 5, count: 200 })
  const turn = f.module.mount(f.view, { ...f.options, history: async (id, query, signal) => {
    if (query.has('activity') && query.has('before')) throw new Error('view-unavailable')
    return f.options.history(id, query, signal)
  } })
  doc.body.append(turn.element)
  await afterHistory()
  turn.element.querySelector('.native-stage-page').click()
  await afterHistory()
  assert.equal(f.queries[0], 'history=1')
  assert.ok(turn.element.querySelector('.native-history-page'))
  turn.dispose()
})
