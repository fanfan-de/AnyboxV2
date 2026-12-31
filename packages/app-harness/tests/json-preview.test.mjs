import assert from 'node:assert/strict'
import test from 'node:test'
import { renderJsonPreview } from '@anybox/app-harness/web/json-preview'

const document = {
  createElement(tag) {
    return Object.assign(new EventTarget(), {
      tag, children: [], textContent: '',
      append(...items) { for (const item of items) { this.children.push(item); item.parent = this } },
      remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1) },
      setAttribute(name, value) { this[name] = value },
    })
  },
}
const elements = node => [node, ...node.children.flatMap(elements)]
const tokens = (root, name) => elements(root).filter(node => node.className === 'file-json-' + name).map(node => node.textContent)
const visible = node => {
  if (node.className === 'file-json-collapsed' && node.parent.parent.open) return ''
  const children = node.tag === 'details' && !node.open ? node.children.slice(0, 1) : node.children
  return node.textContent + children.map(visible).join('')
}

test('formatted JSON keeps source tokens, duplicate keys and object order, displaying markup as text', () => {
  const source = String.raw`{"2":9007199254740993,"1":-0,"1":2.00E+404,"__proto__":["{\"}\\\u003c",true,null],"<script>":"</script>"}`
  const view = renderJsonPreview(document, '\uFEFF' + source)
  assert.equal(view.tabIndex, 0)
  assert.deepEqual(tokens(view, 'key'), ['"2"', '"1"', '"1"', '"__proto__"', '"<script>"'])
  assert.deepEqual(tokens(view, 'number'), ['9007199254740993', '-0', '2.00E+404'])
  assert.deepEqual(tokens(view, 'literal'), ['true', 'null'])
  assert.deepEqual(tokens(view, 'string'), [String.raw`"{\"}\\\u003c"`, '"</script>"'])
  assert.equal(elements(view).some(node => node.tag === 'script'), false)
  assert.equal(visible(view), source.replaceAll(':', ': '))
  for (const input of ['{}', '[]', 'null', 'false', '"a  b"', '0.0']) assert.equal(visible(renderJsonPreview(document, input)), input)
})

test('JSON branches open natively and materialize their children only once', () => {
  const view = renderJsonPreview(document, '{"a":[{"b":[1,2]},{}],"c":3}')
  const branches = elements(view).filter(node => node.tag === 'details')
  assert.deepEqual(branches.map(node => node.open), [true, true, false])
  assert.equal(visible(view), '{"a": [{ … 1 项 },{}],"c": 3}')
  const branch = branches[2]
  for (const open of [true, false, true]) { branch.open = open; branch.dispatchEvent(new Event('toggle')) }
  assert.equal(visible(view), '{"a": [{"b": [ … 2 项 ]},{}],"c": 3}')
  assert.deepEqual(tokens(view, 'key'), ['"a"', '"b"', '"c"'])
})

test('wide arrays are rendered in batches without skipping or duplicating entries', () => {
  const source = JSON.stringify(Array.from({ length: 405 }, (_, index) => index))
  const view = renderJsonPreview(document, source)
  for (const count of [200, 400]) {
    assert.equal(tokens(view, 'number').length, count)
    elements(view).find(node => node.tag === 'button').dispatchEvent(new Event('click'))
  }
  assert.equal(visible(view), source)
})

test('malformed and over-budget JSON fail before rendering a partial tree', () => {
  for (const input of ['', 'null true', '{"x":}', '[1,]', '/* comment */ 1']) {
    assert.throws(() => renderJsonPreview(null, input), SyntaxError)
  }
  for (const input of ['['.repeat(65) + ']'.repeat(65), '[' + '0,'.repeat(19_999) + '0]', '"' + 'x'.repeat(1_048_576) + '"']) {
    assert.throws(() => renderJsonPreview(null, input), RangeError)
  }
})
