import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPdfPreview } from '@anybox/app-harness/web/pdf-preview'
import { WorkerMessageHandler } from '@anybox/app-harness/web/vendor/pdf.worker'

// Run both real browser bundles over a MessageChannel, with no native PDF or canvas plugin.
delete globalThis.pdfjsWorker
globalThis.DOMMatrix = class {}
const source = () => new TextEncoder().encode(`%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] >> endobj
4 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >> endobj
5 0 obj << /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [6 0 R] >> endobj
6 0 obj << /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> >> endobj
7 0 obj << /Length 40 >> stream
BT /F1 12 Tf 72 145 Td <4E2D6587> Tj ET
endstream
endobj
trailer << /Root 1 0 R /Size 8 >>
%%EOF`)

function fixture(t, bytes = source(), protocol = 'https:') {
  const state = { workers: [], terminated: 0, cancels: 0, disconnected: false, text: '' }
  globalThis.Worker = function (url, options) {
    state.workers.push({ url, options })
    const { port1, port2 } = new MessageChannel()
    WorkerMessageHandler.initializeFromPort(port1)
    const send = port2.postMessage.bind(port2)
    port2.postMessage = (message, transfer) => {
      if (message.action === 'GetPage' && state.noPage) return state.noPage.resolve()
      if (message.action === 'Terminate' && state.hold) return state.hold.resolve(() => send(message, transfer))
      send(message, transfer)
    }
    port2.terminate = () => {
      port1.close(); port2.close(); state.terminated++
      if (state.cleanupError) throw state.cleanupError
    }
    port2.start()
    return port2
  }
  globalThis.window = {
    requestAnimationFrame(callback) {
      if (state.pause) { state.pause.resolve(); return 1 }
      return setImmediate(callback)
    },
    cancelAnimationFrame(id) { if (id === 1) state.cancels++; else clearImmediate(id) },
  }
  globalThis.ResizeObserver = function (callback) {
    state.resize = callback
    return { observe() {}, disconnect() { state.disconnected = true } }
  }
  const document = globalThis.document = {
    location: { protocol }, defaultView: { devicePixelRatio: 2 },
    createElement(tag) {
      return Object.assign(new EventTarget(), {
        tag, ownerDocument: document, children: [], style: {}, clientWidth: 424, offsetWidth: 424, scrollTop: 0, scrollLeft: 0,
        append(...items) { for (const item of items) { item.parent = this; this.children.push(item) } },
        setAttribute(name, value) { this[name] = value },
        remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1) },
        click() { if (!this.disabled) this.dispatchEvent(new Event('click')) },
        getContext() {
          return { canvas: this, fillRect() {}, save() {}, restore() {}, transform() {}, setLineDash() {}, beginPath() {},
            translate() {}, scale() {}, measureText() { return { width: 12 } }, fillText(text) { state.text += text },
            getTransform() { return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } } }
        },
      })
    },
  }
  const container = document.createElement('div'), view = createPdfPreview(container, bytes)
  const [tools, status, viewport] = container.children, [canvas] = viewport.children
  const [previous, page, count, next, minus, scale, plus, fit] = tools.children
  t.after(async () => {
    state.hold = undefined
    if (!state.cleanupError) await view.dispose()
    for (const key of ['Worker', 'ResizeObserver', 'window', 'document']) delete globalThis[key]
  })
  return { view, container, tools, status, viewport, canvas, previous, page, count, next, minus, scale, plus, fit, state,
    shown: () => t.waitFor(() => assert.equal(canvas.hidden, false), { timeout: 5000 }) }
}

test('PDF.js uses the fixed worker and renders only the selected page, fitting, zooming and cancelling stale paints', async t => {
  const f = fixture(t)
  await f.shown()
  assert.deepEqual(f.state.workers, [{ url: new URL('../dist/web/vendor/pdf.worker.js', import.meta.url).href, options: { type: 'module' } }])
  assert.equal(f.previous.disabled, true); assert.equal(f.page.value, '1'); assert.equal(f.count.textContent, '/ 2')
  assert.equal(f.canvas.style.width, '400px'); assert.equal(f.canvas.width, 800); assert.equal(f.scale.textContent, '100%')
  f.viewport.scrollTop = 200; f.plus.click(); await f.shown()
  assert.equal(f.scale.textContent, '125%'); assert.equal(f.viewport.scrollTop, 250)
  f.viewport.offsetWidth = f.viewport.clientWidth = 524; f.state.resize()
  assert.equal(f.canvas.hidden, false, 'manual zoom survives panel resize')
  f.fit.click(); await f.shown(); assert.equal(Math.round(parseFloat(f.canvas.style.width)), 500)
  f.viewport.offsetWidth = f.viewport.clientWidth = 424; f.state.resize(); await f.shown()
  assert.equal(f.canvas.style.width, '400px')
  f.state.pause = Promise.withResolvers()
  f.minus.click(); await f.state.pause.promise
  f.state.pause = undefined; f.next.click(); await f.shown()
  assert.equal(f.state.cancels, 1); assert.equal(f.page.value, '2'); assert.equal(f.next.disabled, true)
  assert.equal(f.viewport.scrollTop, 0)
  assert.equal(f.state.text, '中文', 'the reader resolves the packaged UniGB and Adobe GB1 CMaps')
  f.fit.click(); await f.shown(); assert.equal(f.canvas.style.height, '300px')
  f.page.valueAsNumber = 0; f.page.dispatchEvent(new Event('change')); await f.shown()
  assert.equal(f.page.value, '1'); assert.equal(f.canvas['aria-label'], 'PDF 第 1 页')
  f.state.hold = Promise.withResolvers()
  const exit = f.view.dispose()
  assert.equal(exit, f.view.dispose()); assert.equal(f.state.disconnected, true); assert.equal(f.container.children.length, 0)
  const release = await f.state.hold.promise
  assert.equal(f.state.terminated, 0)
  release(); await exit
  assert.equal(f.state.terminated, 1); assert.equal(f.canvas.width, 0); assert.equal(f.canvas.height, 0)
})

test('malformed PDFs close their worker and expose no document data in errors', async t => {
  const f = fixture(t, new TextEncoder().encode('private contents'))
  await t.waitFor(() => assert.equal(f.state.terminated, 1), { timeout: 5000 })
  assert.equal(f.tools.hidden, true)
  assert.equal(f.status.textContent, '无法打开 PDF，请检查文件是否完整。')
  await f.view.dispose(); assert.equal(f.state.terminated, 1)
})

test('closing before module load prevents a worker from starting', async t => {
  const f = fixture(t)
  await f.view.dispose()
  assert.deepEqual(f.state.workers, [])
})

test('worker shutdown releases a page wait even when the worker never sent a page reply', async t => {
  const f = fixture(t)
  f.state.noPage = Promise.withResolvers()
  await f.state.noPage.promise
  await f.view.dispose()
  assert.equal(f.state.terminated, 1)
  assert.equal(f.canvas.hidden, true)
})

test('PDF disposal reports worker shutdown failure, including during rendering', async t => {
  const f = fixture(t)
  f.state.pause = Promise.withResolvers(); await f.state.pause.promise
  f.state.cleanupError = new Error('worker close failed')
  await assert.rejects(f.view.dispose(), /worker close failed/)
  assert.equal(f.state.cancels, 1); assert.equal(f.state.terminated, 1)
})

test('Electron owns a single trusted worker URL until destruction, including when the document fails to open', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => new Response('module', { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } }))
  const create = t.mock.method(URL, 'createObjectURL', () => 'blob:fixed-module')
  const revoke = t.mock.method(URL, 'revokeObjectURL', () => {})
  const f = fixture(t, source(), 'anybox-app:')
  await f.shown()
  const [url, init] = request.mock.calls[0].arguments
  assert.equal(request.mock.callCount(), 1)
  assert.equal(url.href, new URL('../dist/web/vendor/pdf.worker.js', import.meta.url).href)
  assert.equal(init.redirect, 'error'); assert.equal(await create.mock.calls[0].arguments[0].text(), 'module')
  assert.equal(f.state.workers[0].url, 'blob:fixed-module')
  const { GlobalWorkerOptions } = await import('@anybox/app-harness/web/vendor/pdf')
  assert.notEqual(GlobalWorkerOptions.workerSrc, 'blob:fixed-module')
  f.state.hold = Promise.withResolvers()
  const exit = f.view.dispose(), release = await f.state.hold.promise
  assert.equal(revoke.mock.callCount(), 0)
  release(); await exit
  assert.equal(revoke.mock.callCount(), 1); assert.deepEqual(revoke.mock.calls[0].arguments, ['blob:fixed-module'])
  const invalid = fixture(t, new Uint8Array(), 'anybox-app:')
  await t.waitFor(() => assert.equal(revoke.mock.callCount(), 2), { timeout: 5000 })
  await invalid.view.dispose()
  assert.equal(revoke.mock.callCount(), 2)
})

test('closing an Electron reader aborts and joins the worker fetch even when the transport responds late', async t => {
  const started = Promise.withResolvers(), response = Promise.withResolvers()
  t.mock.method(globalThis, 'fetch', (_, { signal }) => { started.resolve(signal); return response.promise })
  const create = t.mock.method(URL, 'createObjectURL')
  const f = fixture(t, source(), 'anybox-app:'), signal = await started.promise
  let done = false
  const exit = f.view.dispose().then(() => { done = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(signal.aborted, true); assert.equal(done, false)
  response.resolve(new Response('module', { headers: { 'Content-Type': 'text/javascript' } }))
  await exit
  assert.equal(create.mock.callCount(), 0); assert.deepEqual(f.state.workers, [])
})

test('Electron rejects a non-script worker response before constructing a blob or worker', async t => {
  const response = new Response('<html>', { headers: { 'Content-Type': 'text/html' } })
  t.mock.method(globalThis, 'fetch', async () => response)
  const create = t.mock.method(URL, 'createObjectURL')
  const f = fixture(t, source(), 'anybox-app:')
  await t.waitFor(() => assert.match(f.status.textContent, /无法打开 PDF/), { timeout: 5000 })
  assert.equal(response.bodyUsed, true)
  assert.equal(create.mock.callCount(), 0); assert.deepEqual(f.state.workers, [])
})
