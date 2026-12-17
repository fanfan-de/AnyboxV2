import assert from 'node:assert/strict'
import { test } from 'node:test'
import { estimateTextTokens, maxTranscriptParts, packTurns, planTranscript, renderTurns, summaryInput, summaryInstruction, toolResultKeepBytes,
  toolResultLimitBytes, truncateMiddle } from '../dist/core/compaction/transcript.js'

const user = text => ({ role: 'user', parts: [{ type: 'text', text }] })
const assistant = (...parts) => ({ role: 'assistant', parts })
const text = value => ({ type: 'text', text: value })
const call = (id, name, args) => ({ type: 'tool-call', id, name, arguments: args })
const result = (id, name, output, isError) => ({ role: 'tool', id, name, output, ...(isError === undefined ? {} : { isError }) })

test('a transcript keeps user and assistant text verbatim, names tool calls and marks images', () => {
  const image = { type: 'image', resource: { id: 'asset', sha256: 'digest', byteLength: 2048, mimeType: 'image/png' } }
  const turns = renderTurns([
    { role: 'user', parts: [text('  Keep  my   spacing\n'), image] },
    assistant(text('Working on it.'), call('call-1', 'bash', { command: 'ls -la' })),
    result('call-1', 'bash', 'file-a\nfile-b'),
    assistant({ type: 'provider-tool', protocolId: 'responses', name: 'web_search', id: 'search-1', phase: 'call', data: { action: { type: 'search', query: 'anybox' } } },
      text('Done.')),
    user('Next question'),
    assistant(call('call-2', 'read', { path: 'a.txt' })), result('call-2', 'read', 'missing', true),
  ])
  assert.deepEqual(turns, [[
    '[User]\n  Keep  my   spacing\n\n[Image attachment: image/png, 2048 bytes; not included in this transcript]',
    '[Assistant]\nWorking on it.\n[Tool call bash id=call-1]\n{"command":"ls -la"}',
    '[Tool result bash id=call-1]\nfile-a\nfile-b',
    '[Assistant]\n[Hosted tool web_search call id=search-1]\n{"action":{"type":"search","query":"anybox"}}\nDone.',
  ], [
    '[User]\nNext question',
    '[Assistant]\n[Tool call read id=call-2]\n{"path":"a.txt"}',
    '[Tool result read id=call-2 error]\nmissing',
  ]])
  // History that begins without a user message still forms one turn.
  assert.deepEqual(renderTurns([assistant(text('orphan'))]), [['[Assistant]\norphan']])
  assert.deepEqual(renderTurns([]), [])
})

test('an over-long tool result keeps its head and tail on character boundaries and states the removed bytes', () => {
  assert.equal(truncateMiddle('short'), 'short')
  const exact = 'x'.repeat(toolResultLimitBytes)
  assert.equal(truncateMiddle(exact), exact)
  const long = `HEAD${'a'.repeat(20_000)}TAIL`
  const cut = truncateMiddle(long)
  assert.ok(cut.startsWith('HEAD') && cut.endsWith('TAIL'))
  assert.match(cut, new RegExp(`\\n\\[\\.\\.\\. ${Buffer.byteLength(long) - 2 * toolResultKeepBytes} bytes omitted \\.\\.\\.\\]\\n`))
  assert.ok(Buffer.byteLength(cut) < toolResultLimitBytes + 64)
  // Three-byte characters never split: both kept halves decode without replacement characters.
  const wide = '文'.repeat(8_000), wideCut = truncateMiddle(wide)
  assert.equal(wideCut.includes('�'), false)
  const [head, , tail] = wideCut.split('\n')
  assert.ok(/^文+$/u.test(head) && /^文+$/u.test(tail))
  assert.ok(Buffer.byteLength(head) <= toolResultKeepBytes && Buffer.byteLength(tail) <= toolResultKeepBytes)
  const rendered = renderTurns([user('q'), assistant(call('c', 'bash', {})), result('c', 'bash', long)])
  assert.ok(Buffer.byteLength(rendered[0][2]) < toolResultLimitBytes + 128)
})

test('packing keeps whole turns together and divides only a turn that cannot fit by itself', () => {
  const block = (name, tokens) => `${name}:${'x'.repeat(tokens * 3 - name.length - 1)}`
  const sizes = parts => parts.map(part => part.map(value => value.split(':')[0]))
  const turns = [[block('a1', 30), block('a2', 30)], [block('b1', 50)], [block('c1', 20), block('c2', 20)], [block('d1', 10)]]
  assert.deepEqual(sizes(packTurns(turns, 1_000)), [['a1', 'a2', 'b1', 'c1', 'c2', 'd1']])
  assert.deepEqual(sizes(packTurns(turns, 120)), [['a1', 'a2', 'b1'], ['c1', 'c2', 'd1']])
  assert.deepEqual(sizes(packTurns(turns, 70)), [['a1', 'a2'], ['b1'], ['c1', 'c2', 'd1']])
  // A turn larger than a part is divided between its events, and an event larger than a part inside itself.
  const tight = packTurns(turns, 45)
  assert.deepEqual(sizes(tight).slice(0, 2), [['a1'], ['a2']])
  assert.deepEqual(sizes(tight).slice(-2), [['c1', 'c2'], ['d1']])
  assert.ok(tight.length > 5, 'the 50-token event was divided')
  assert.ok(tight.every(part => part.reduce((sum, value) => sum + estimateTextTokens(value) + 1, 0) <= 45))
  const oversized = packTurns([[block('huge', 400)]], 100)
  assert.ok(oversized.length >= 4)
  assert.ok(oversized.every(part => part.reduce((sum, value) => sum + estimateTextTokens(value) + 1, 0) <= 100))
  assert.ok(oversized[0][0].endsWith('[... continues ...]') && oversized.at(-1)[0].startsWith('[... continued ...]'))
  assert.equal(oversized.flat().join('').replaceAll('\n[... continues ...]', '').replaceAll('[... continued ...]\n', ''), block('huge', 400))
  const wide = packTurns([[`[User]\n${'文'.repeat(2_000)}`]], 300)
  assert.equal(wide.flat().join('').includes('�'), false)
  assert.deepEqual(packTurns([], 100), [])
})

test('a transcript is sent whole when the limit is unknown or it fits 60% of the window, and folded otherwise', () => {
  const events = Array.from({ length: 6 }, (_value, index) => [user(`question ${index} ${'q'.repeat(1_500)}`), assistant(text(`answer ${index}`))]).flat()
  const whole = planTranscript(events, undefined, undefined)
  assert.equal(whole.parts.length, 1)
  assert.equal(whole.parts[0].length, 12)
  assert.ok(whole.tokens > 3_000 && whole.tokens < 3_300)
  assert.equal(planTranscript(events, undefined, 200_000).parts.length, 1)
  assert.equal(planTranscript(events, 'Earlier summary', undefined).tokens, whole.tokens + estimateTextTokens('Earlier summary'))

  const folded = planTranscript(events, 'Earlier summary', 4_000)
  assert.ok(folded.parts.length > 1 && folded.parts.length <= maxTranscriptParts)
  assert.equal(folded.tokens, whole.tokens + estimateTextTokens('Earlier summary'))
  assert.deepEqual(folded.parts.flat(), whole.parts[0], 'folding changes grouping only')
  const budget = Math.floor(4_000 * 0.6)
  for (const part of folded.parts) {
    assert.ok(part[0].startsWith('[User]'), 'parts begin at a turn boundary')
    assert.ok(estimateTextTokens(summaryInstruction) + estimateTextTokens(part.join('\n\n')) + 600 <= budget)
  }
  assert.deepEqual(planTranscript([], undefined, 4_000), { parts: [], tokens: 0 })
})

test('each summary call carries what is already summarized and labels a folded part', () => {
  assert.equal(summaryInput(['[User]\nhello', '[Assistant]\nhi'], undefined, 1, 1),
    '<transcript>\n[User]\nhello\n\n[Assistant]\nhi\n</transcript>\n\nWrite the summary now.')
  const first = summaryInput(['[User]\nfirst'], 'Earlier', 1, 3)
  assert.ok(first.startsWith('<earlier-summary>\nEarlier\n</earlier-summary>\n\n<transcript part="1" of="3">\n[User]\nfirst\n</transcript>'))
  assert.match(first, /one part of a longer conversation/)
  assert.ok(summaryInput(['[User]\nlast'], 'So far', 3, 3).endsWith('</transcript>\n\nWrite the summary now.'))
  assert.match(summaryInstruction, /language the user writes in/)
  assert.match(summaryInstruction, /Do not call tools/)
})
