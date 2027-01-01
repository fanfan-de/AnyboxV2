// Imported before the real desktop entry in an isolated smoke process.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app, dialog } from 'electron'

const profile = process.env.ANYBOX_DESKTOP_USER_DATA
assert.equal(profile, join(process.cwd(), 'desktop'))
app.enableSandbox()
app.setPath('sessionData', profile)
app.dock?.hide()
dialog.showErrorBox = title => { console.error(title); app.exit(1) }
app.once('browser-window-created', (_event, window) => {
  window.show = window.focus = () => {}
  window.webContents.setBackgroundThrottling(false)
  exercise(window.webContents).then(() => app.quit(), error => { console.error(error.message); app.quit() })
})

async function exercise(page) {
  const loaded = () => once(page, 'did-finish-load', { signal: AbortSignal.timeout(60_000) })
  const visible = async (selector, click = false) => {
    const end = Date.now() + 75_000
    do {
      if (await page.executeJavaScript(`(() => {
        const node = document.querySelector(${JSON.stringify(selector)})
        if (!node?.checkVisibility() || node.disabled) return false
        if (${click}) node.click()
        return true
      })()`)) return
      await delay(100)
    } while (Date.now() < end)
    const status = await page.executeJavaScript('document.querySelector("[data-connection-progress]")?.textContent || ""')
    throw new Error('Missing ' + selector + ' ' + status)
  }
  const read = path => page.executeJavaScript(`fetch('/api/client/v1/apps/agent/' + ${JSON.stringify(path)}).then(r => r.json())`)
  await loaded()
  assert.equal(await page.executeJavaScript('location.origin'), 'anybox-app://app')
  assert.equal(await page.executeJavaScript('typeof window.require'), 'undefined')
  const products = () => page.executeJavaScript("fetch('/api/client/v1/products').then(r => r.json())")
  assert.deepEqual(await products(), [])
  await visible('#application-manager[open] .package-install-toggle', true)
  await visible('.package-source-option:has(input[accept=".anybox-app"]) button')
  // Use the real hidden file input and upload route. No archive bytes enter test JavaScript in the renderer.
  page.debugger.attach()
  try {
    const { root } = await page.debugger.sendCommand('DOM.getDocument')
    const { nodeId } = await page.debugger.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[accept=".anybox-app"]' })
    await page.debugger.sendCommand('DOM.setFileInputFiles', { nodeId, files: [join(process.cwd(), 'harness.anybox-app')] })
  } finally { page.debugger.detach() }
  await visible('.package-controls button.primary', true)
  await visible('.package-pending-banner button')
  const applied = loaded()
  await visible('.package-pending-banner button', true)
  await applied
  await visible('#application-list [data-app-id="agent"] .application-state[data-state="disabled"]')
  assert.deepEqual((await products()).map(item => [item.definition.id, item.state, item.desiredEnabled]), [['agent', 'disabled', false]])
  process.stdout.write('archive-installed\n')
  await visible('#application-list [data-app-id="agent"] .application-open', true)
  await visible('[data-use-local]')
  await visible('[data-use-remote]', true)
  await visible('#agent--settings-dialog[open] input[name="endpoint"]')
  assert.deepEqual(await read('connections'), [])
  assert.equal((await read('local')).status.state, 'disabled')
  process.stdout.write('remote-form-ready\n')
  const reload = loaded()
  page.reload()
  await reload
  await visible('[data-use-local]', true)
  await visible('#agent--add-project')
  const { status } = await read('local')
  assert.equal(status.state, 'ready')
  const connections = await read('connections')
  assert.equal(connections.length, 1)
  assert.equal(connections[0].id, status.connectionId)
  assert.equal((await read('connections/' + status.connectionId + '/v1/products/agent')).state, 'running')
  assert.doesNotMatch(JSON.stringify([connections, status]), /[a-f0-9-]{36}\.[a-zA-Z0-9_-]{43}/)
  assert.equal(await page.executeJavaScript('!!document.querySelector("#agent--settings-dialog[open]")'), false)
  process.stdout.write('local-workspace-ready\n')

  const home = await realpath(process.cwd())
  assert.equal(await realpath(process.env.HOME), home)
  assert.match(basename(home), /^anybox-installed-/)
  const child = join(home, 'picker-test')
  await mkdir(child)
  const picker = 'dialog.project-directory-dialog[open]'
  const row = `${picker} [data-list] .project-directory-entry[data-directory-path=${JSON.stringify(child)}]`
  const location = path => visible(`${picker} [data-breadcrumbs] [aria-current="location"][data-directory-path=${JSON.stringify(path)}]`)
  await visible('#agent--add-project', true)
  await visible(row, true)
  await visible(row + '[aria-pressed="true"]')
  await location(home)
  await page.executeJavaScript(`document.querySelector(${JSON.stringify(row)}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
  await location(child)
  // Match a mouse click. The history button loses focus when it disables itself.
  await page.executeJavaScript(`(() => {
    const back = document.querySelector(${JSON.stringify(picker + ' [data-back]')})
    back.focus()
    back.click()
  })()`)
  await location(home)
  await page.executeJavaScript(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true }))`)
  assert.equal(await page.executeJavaScript('document.activeElement.matches("[data-path]")'), true)
  await page.executeJavaScript(`document.querySelector(${JSON.stringify(picker)}).dispatchEvent(new Event('cancel', { cancelable: true }))`)
  await page.executeJavaScript(`(() => {
    const button = document.querySelector(${JSON.stringify(row)})
    button.focus()
    button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })()`)
  await location(child)
  await visible(picker + ' [data-back]', true)
  await location(home)
  await visible(picker + ' [data-forward]', true)
  await location(child)
  await visible(picker + ' [data-cancel]', true)
  assert.equal(await page.executeJavaScript(`!!document.querySelector(${JSON.stringify(picker)})`), false)
  assert.deepEqual(await read('connections/' + status.connectionId + '/v1/projects'), [])
  process.stdout.write('directory-chooser-ready\n')

  assert.equal((await read('computer/status')).state, 'stopped')
  const start = await page.executeJavaScript(`fetch('/api/client/v1/apps/agent/computer/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
  }).then(r => r.json())`)
  assert.equal(start.state, 'running', start.error?.code)
  assert.equal((await read('computer/status')).state, 'running')
  process.stdout.write('independent-worker-ready\n')
}
