// Loaded before the unmodified staged desktop entry in a disposable, isolated Electron test process.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app, dialog } from 'electron'

const profile = process.env.ANYBOX_DESKTOP_USER_DATA
assert.equal(profile, join(process.cwd(), 'electron'))
app.enableSandbox()
app.setPath('sessionData', profile)
app.dock?.hide()
dialog.showErrorBox = title => { console.error(title); app.exit(1) }
app.once('browser-window-created', (_event, window) => {
  // Keep the real protocol bridge, sandbox, role supervision and lifecycle handlers.
  window.show = window.focus = () => {}
  window.webContents.setBackgroundThrottling(false)
  exercise(window).then(() => app.quit(), error => { console.error(error.message); app.quit() })
})

async function exercise(window) {
  const page = window.webContents
  await once(page, 'did-finish-load', { signal: AbortSignal.timeout(45_000) })
  assert.equal(await page.executeJavaScript('location.origin'), 'anybox-app://app')
  const products = () => page.executeJavaScript(`fetch('/api/client/v1/products').then(r => r.json()).then(
    apps => apps.map(app => [app.definition.id, app.state, app.desiredEnabled]))`)
  assert.deepEqual(await products(), [])
  async function waitFor(selector, text, click = false) {
    const deadline = Date.now() + 90_000
    do {
      const matched = await page.executeJavaScript(`(() => {
        const button = document.querySelector(${JSON.stringify(selector)})
        if (!button?.checkVisibility() || button.disabled || button.textContent.trim() !== ${JSON.stringify(text)}) return false
        if (${click}) {
          button.scrollIntoView({ block: 'center' })
          button.click()
        }
        return true
      })()`)
      if (matched) return
      await delay(100)
    } while (Date.now() < deadline)
    throw new Error('Timed out waiting for ' + selector + ' ' + text)
  }
  const english = await page.executeJavaScript('document.documentElement.lang === "en"')
  await waitFor('#application-manager[open] .package-install-toggle', english ? 'Install app' : '安装应用', true)
  await waitFor('.package-catalog-app strong', 'Personal Agent')
  await waitFor('.package-catalog-app button', english ? 'Install' : '安装', true)
  await waitFor('.package-pending-banner button', english ? 'Apply changes' : '应用更改', true)
  await once(page, 'did-finish-load', { signal: AbortSignal.timeout(90_000) })
  await waitFor('#application-list [data-app-id="personal-agent"]:has(.application-state[data-state="disabled"]) h3', 'Personal Agent')
  assert.deepEqual(await products(), [['personal-agent', 'disabled', false]])
  assert.equal(window.isVisible(), false)
  process.stdout.write('catalog-ui-completed\n')
}
