interface Entry {
  readonly key?: string
  readonly token: string
  readonly children?: readonly Entry[]
}

function readJson(source: string): Entry {
  if (source.length > 1_048_576) throw new RangeError('JSON display limit')
  const text = source.replace(/^\uFEFF/, '')
  // Validate with the native parser, but display original tokens. Turning a JS object back
  // into JSON would reorder keys, merge duplicates and round numbers outside JS precision.
  JSON.parse(text)
  const tokens = text.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]]|[^\s,:{}[\]"]+/g)
  const next = () => tokens.next().value![0]
  let count = 0
  const read = (token: string, depth: number, key?: string): Entry => {
    if (++count > 20_000) throw new RangeError('JSON value limit')
    if (token !== '{' && token !== '[') return { key, token }
    if (depth >= 64) throw new RangeError('JSON nesting limit')
    const object = token === '{', close = object ? '}' : ']', children: Entry[] = []
    for (let item = next(); item !== close; item = next()) {
      children.push(object ? read(next(), depth + 1, item) : read(item, depth + 1))
    }
    return children.length ? { key, token, children } : { key, token: token + close }
  }
  return read(next(), 0)
}

/** Folding never changes the source. Mount deeper branches on first expansion and page wide ones. */
export function renderJsonPreview(document: Document, source: string): HTMLElement {
  const root = readJson(source)
  const span = (text: string, kind?: string) => {
    const element = document.createElement('span')
    if (kind) element.className = `file-json-${kind}`
    element.textContent = text
    return element
  }
  const render = ({ key, token, children }: Entry, depth: number, comma: string): HTMLElement => {
    const line = document.createElement(children ? 'summary' : 'div')
    if (key) line.append(span(key, 'key'), span(': '))
    if (!children) {
      const kind = token.startsWith('"') ? 'string' : /^[-0-9]/.test(token) ? 'number' : /^[tfn]/.test(token) ? 'literal' : undefined
      line.append(span(token, kind))
      if (comma) line.append(span(comma))
      return line
    }
    const details = document.createElement('details'), body = document.createElement('div'), end = document.createElement('div')
    body.className = 'file-json-children'
    end.textContent = (token === '{' ? '}' : ']') + comma
    line.append(span(token), span(` … ${children.length} 项 ${end.textContent}`, 'collapsed'))
    details.append(line, body, end)
    let shown = 0
    const appendBatch = () => {
      const limit = Math.min(children.length, shown + 200)
      for (; shown < limit; shown++) body.append(render(children[shown], depth + 1, shown + 1 < children.length ? ',' : ''))
      if (shown < children.length) {
        const more = document.createElement('button')
        more.type = 'button'; more.textContent = `继续显示（剩余 ${children.length - shown} 项）`
        more.addEventListener('click', () => { more.remove(); appendBatch() })
        body.append(more)
      }
    }
    details.open = depth === 0 || depth === 1 && children.length <= 20
    if (details.open) appendBatch()
    else details.addEventListener('toggle', appendBatch, { once: true })
    return details
  }
  const preview = document.createElement('div')
  preview.className = 'file-json-preview'; preview.tabIndex = 0
  preview.setAttribute('aria-label', '格式化 JSON')
  preview.append(render(root, 0, ''))
  return preview
}
