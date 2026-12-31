import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist'

const pixels = 16 * 1024 * 1024, pointScale = 96 / 72
const minZoom = 0.1, maxZoom = 5

// PDF.js constructs this factory. Only bundled data can be addressed, even by a
// document containing a malicious CMap or font name.
function localPdfData() {
  return { async fetch({ filename }: { filename: string }) {
    const { resources } = await import('./vendor/pdf.resources.js')
    if (!Object.hasOwn(resources, filename)) throw new Error('Unknown PDF resource')
    return Uint8Array.from(atob(resources[filename]), character => character.charCodeAt(0))
  } }
}

/** Own a single PDF.js loading task, its dedicated worker and one reusable canvas. */
export function createPdfPreview(container: HTMLElement, bytes: Uint8Array) {
  const document = container.ownerDocument, lifetime = new AbortController(), options = { signal: lifetime.signal }
  const tools = document.createElement('div'); tools.className = 'file-media-tools'
  const viewport = document.createElement('div'); viewport.className = 'file-media-viewport'; viewport.tabIndex = 0
  viewport.setAttribute('aria-label', 'PDF 预览')
  const status = document.createElement('p'); status.className = 'file-media-status'; status.setAttribute('role', 'status')
  const canvas = document.createElement('canvas'); canvas.className = 'file-pdf-page'; canvas.hidden = true
  viewport.append(canvas); container.append(tools, status, viewport)
  const button = (label: string, title: string, action: () => void) => {
    const element = document.createElement('button'); element.type = 'button'; element.textContent = label
    element.title = title; element.setAttribute('aria-label', title); element.addEventListener('click', action, options)
    return element
  }
  let load: PDFDocumentLoadingTask | undefined, pdf: PDFDocumentProxy | undefined, render: RenderTask | undefined
  let endPageWait: (() => void) | undefined
  let closing: Promise<void> | undefined, exit: Promise<void> | undefined, painting = Promise.resolve()
  let number = 1, generation = 0, zoom: number | undefined, actualZoom = 1
  let left = 0, top = 0
  const previous = button('‹', '上一页', () => go(number - 1)), next = button('›', '下一页', () => go(number + 1))
  const page = document.createElement('input'); page.type = 'number'; page.min = '1'; page.setAttribute('aria-label', 'PDF 页码')
  const count = document.createElement('span'), scale = document.createElement('span')
  const minus = button('−', '缩小', () => changeZoom(1 / 1.25)), plus = button('+', '放大', () => changeZoom(1.25))
  const fit = button('适应宽度', '适应宽度', () => { zoom = undefined; paint() })
  tools.append(previous, page, count, next, minus, scale, plus, fit)
  tools.hidden = true; status.textContent = '正在打开 PDF…'
  function go(value: number) {
    const target = pdf && Number.isSafeInteger(value) ? Math.min(pdf.numPages, Math.max(1, value)) : number
    page.value = String(target)
    if (target === number) return
    number = target; left = top = viewport.scrollTop = viewport.scrollLeft = 0; paint()
  }
  function changeZoom(factor: number) {
    zoom = Math.max(minZoom, Math.min(maxZoom, (zoom ?? actualZoom) * factor)); paint()
  }
  function cancelPaint() {
    const active = render; render = undefined; active?.cancel()
  }
  page.addEventListener('change', () => go(page.valueAsNumber), options)
  page.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); go(page.valueAsNumber) }
  }, options)
  function paint() {
    const current = pdf, turn = ++generation
    if (!current) return
    cancelPaint()
    // Hiding the old canvas collapses its scroll area. Retain the reading
    // position in page coordinates across zoom and fit-width changes.
    if (!canvas.hidden) { left = viewport.scrollLeft / actualZoom; top = viewport.scrollTop / actualZoom }
    page.value = String(number); previous.disabled = number <= 1; next.disabled = number >= current.numPages
    fit.setAttribute('aria-pressed', String(zoom === undefined))
    canvas.hidden = true; status.hidden = false; status.textContent = '正在渲染第 ' + number + ' 页…'
    // Cancellation can settle asynchronously. Never start a second render on the
    // same canvas until the previous render has relinquished it.
    painting = painting.then(async () => {
      if (turn !== generation) return
      // Destroying PDF.js can close the message port without replying to GetPage.
      // In that case the loading task's actual shutdown ends our wait for the page.
      const stopped = new Promise<null>(resolve => { endPageWait = () => resolve(null) })
      const selected = await Promise.race([current.getPage(number), stopped]).finally(() => { endPageWait = undefined })
      if (!selected) return
      try {
        if (turn !== generation) return
        const natural = selected.getViewport({ scale: pointScale })
        const width = Math.max(1, viewport.clientWidth - 24)
        actualZoom = zoom ?? Math.min(maxZoom, width / natural.width)
        const view = selected.getViewport({ scale: actualZoom * pointScale })
        if (!(view.width > 0 && view.height > 0 && Math.max(view.width, view.height) <= 65536)) throw new Error('Invalid PDF dimensions')
        const ratio = Math.min(document.defaultView?.devicePixelRatio || 1, 8192 / Math.max(view.width, view.height),
          Math.sqrt(pixels / (view.width * view.height)))
        canvas.width = Math.max(1, Math.floor(view.width * ratio)); canvas.height = Math.max(1, Math.floor(view.height * ratio))
        canvas.style.width = view.width + 'px'; canvas.style.height = view.height + 'px'
        canvas.setAttribute('aria-label', 'PDF 第 ' + number + ' 页')
        scale.textContent = Math.round(actualZoom * 100) + '%'
        minus.disabled = actualZoom <= minZoom; plus.disabled = actualZoom >= maxZoom
        render = selected.render({ canvas, viewport: view, transform: [ratio, 0, 0, ratio, 0, 0] })
        await render.promise
        if (turn === generation) {
          canvas.hidden = false; status.hidden = true
          viewport.scrollLeft = left * actualZoom; viewport.scrollTop = top * actualZoom
        }
      } finally { render = undefined; selected.cleanup() }
    }).catch(() => {
      if (turn === generation) status.textContent = '无法渲染此页，请尝试其他页或缩小显示。'
    })
  }
  // The scroll bar can appear or disappear while the canvas is hidden. React to
  // changes in the panel's outer width, independent of the page being painted.
  let observedWidth = viewport.offsetWidth
  const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
    const width = viewport.offsetWidth
    if (width !== observedWidth && zoom === undefined && pdf) paint()
    observedWidth = width
  })
  observer?.observe(viewport)
  let workerBlob: string | undefined
  const closeDocument = () => closing ??= (async () => {
    try { await load?.destroy() }
    finally { endPageWait?.(); if (workerBlob) URL.revokeObjectURL(workerBlob) }
  })()
  const start = import('./vendor/pdf.js').then(async ({ getDocument, GlobalWorkerOptions }) => {
    if (lifetime.signal.aborted) return
    const worker = new URL('./vendor/pdf.worker.js', import.meta.url)
    if (document.location.protocol === 'anybox-app:') {
      // Electron cannot bind a direct Worker request to the trusted page. Fetch
      // only our fixed module through that page's normal, authenticated transport.
      const response = await fetch(worker, { signal: lifetime.signal, redirect: 'error' })
      if (!response.ok || response.headers.get('content-type')?.split(';')[0].trim() !== 'text/javascript') {
        await response.body?.cancel()
        throw new Error('PDF worker unavailable')
      }
      const script = await response.blob()
      lifetime.signal.throwIfAborted()
      workerBlob = URL.createObjectURL(script)
    }
    const previousSource = GlobalWorkerOptions.workerSrc
    try {
      // PDF.js constructs the dedicated Worker synchronously in getDocument.
      GlobalWorkerOptions.workerSrc = workerBlob ?? worker.href
      load = getDocument({ data: bytes, ownerDocument: document, useWorkerFetch: false, BinaryDataFactory: localPdfData,
        enableXfa: false, useWasm: false, disableWorkerRendering: true, maxImageSize: pixels, canvasMaxAreaInBytes: pixels * 4, verbosity: 0 })
    } finally { GlobalWorkerOptions.workerSrc = previousSource }
    void load.promise.then(result => {
      if (lifetime.signal.aborted) return
      pdf = result; page.max = String(result.numPages); count.textContent = '/ ' + result.numPages
      tools.hidden = false; paint()
    }).catch(failed)
  }).catch(failed)
  function failed(error: unknown) {
    if (lifetime.signal.aborted) return
    status.textContent = error instanceof Error && error.name === 'PasswordException'
      ? '无法预览受密码保护的 PDF。' : '无法打开 PDF，请检查文件是否完整。'
    void closeDocument().catch(() => { /* dispose joins and reports the same failure. */ })
  }
  return {
    dispose() {
      if (exit) return exit
      lifetime.abort(); generation++; observer?.disconnect(); cancelPaint(); pdf = undefined
      tools.remove(); viewport.remove(); status.remove()
      return exit = (async () => {
        await start
        const [closed] = await Promise.allSettled([closeDocument(), painting])
        canvas.width = canvas.height = 0
        if (closed.status === 'rejected') throw closed.reason
      })()
    },
  }
}
