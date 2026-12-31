/** An image stays in the browser's image decoder, including SVG. Never navigate to its source. */
export function createImagePreview(container: HTMLElement, path: string, url: string) {
  const document = container.ownerDocument, lifetime = new AbortController(), options = { signal: lifetime.signal }
  const tools = document.createElement('div'); tools.className = 'file-media-tools'
  const viewport = document.createElement('div'); viewport.className = 'file-media-viewport file-image-viewport'
  viewport.tabIndex = 0; viewport.setAttribute('aria-label', '图片预览')
  const image = document.createElement('img')
  image.alt = path; image.draggable = false; image.decoding = 'async'; image.referrerPolicy = 'no-referrer'
  const status = document.createElement('p'); status.className = 'file-media-status'; status.setAttribute('role', 'status')
  status.textContent = '正在解码图片…'
  const button = (text: string, title: string) => {
    const node = document.createElement('button')
    node.type = 'button'; node.textContent = text; node.title = title; node.setAttribute('aria-label', title)
    tools.append(node); return node
  }
  const smaller = button('−', '缩小图片'), actual = button('100%', '查看原始大小'), larger = button('+', '放大图片')
  const fit = button('适应窗口', '适应窗口')
  actual.className = 'file-image-scale'
  const size = document.createElement('span'); tools.append(size)
  viewport.append(image); container.append(tools, status, viewport)
  tools.hidden = viewport.hidden = true
  let fitting = true, scale = 1
  const layout = () => {
    const { clientWidth: width, clientHeight: height } = viewport
    if (viewport.hidden || !width || !height) return
    if (fitting) scale = Math.min(width / image.naturalWidth, height / image.naturalHeight)
    image.style.width = Math.max(1, Math.floor(image.naturalWidth * scale)) + 'px'
    image.style.height = Math.max(1, Math.floor(image.naturalHeight * scale)) + 'px'
    fit.setAttribute('aria-pressed', String(fitting))
    actual.textContent = `${Math.round(scale * 100)}%`
    smaller.disabled = scale <= 0.05
    larger.disabled = scale >= 16
  }
  const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => { if (fitting) layout() })
  const zoom = (value: number) => {
    const x = Math.min(image.naturalWidth / 2, viewport.clientWidth / 2 / scale) + viewport.scrollLeft / scale
    const y = Math.min(image.naturalHeight / 2, viewport.clientHeight / 2 / scale) + viewport.scrollTop / scale
    fitting = false; scale = Math.min(16, Math.max(0.05, value)); layout()
    viewport.scrollLeft = x * scale - viewport.clientWidth / 2
    viewport.scrollTop = y * scale - viewport.clientHeight / 2
  }
  fit.addEventListener('click', () => { fitting = true; layout() }, options)
  smaller.addEventListener('click', () => zoom(scale / 1.25), options)
  larger.addEventListener('click', () => zoom(scale * 1.25), options)
  actual.addEventListener('click', () => zoom(1), options)
  image.src = url
  const decoded = image.decode().then(() => {
    if (lifetime.signal.aborted) return
    if (!image.naturalWidth || !image.naturalHeight) throw new Error('empty image')
    size.textContent = `${image.naturalWidth} × ${image.naturalHeight}`
    status.hidden = true; tools.hidden = viewport.hidden = false
    layout(); observer?.observe(viewport)
  }).catch(() => {
    if (!lifetime.signal.aborted) status.textContent = '无法解码图片，请检查文件内容或图片格式。'
  })
  return {
    dispose() {
      lifetime.abort(); observer?.disconnect()
      image.removeAttribute('src')
      return decoded
    },
  }
}
