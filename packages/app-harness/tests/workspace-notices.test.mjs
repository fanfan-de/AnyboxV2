import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setupWorkspaceNotices } from '../dist/web/workspace-notices.js'

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const lifetime = new AbortController()
  t.after(() => lifetime.abort())
  const element = (children = {}) => Object.assign(new EventTarget(), {
    textContent: '', querySelector: selector => children[selector],
  })
  const message = element(), dismiss = element(), toast = element(), settingsToast = element()
  const warning = element({ '[role="alert"]': message, button: dismiss })
  warning.hidden = true
  const layer = element({ '.workspace-warning': warning, '.workspace-toast': toast })
  const sidebarToast = element()
  const sidebar = element({ '.sidebar-footer > .workspace-toast': sidebarToast })
  const settings = element({ '.workspace-toast': settingsToast })
  const root = element({ '#agent--workspace-notices': layer, '#agent--workspace-sidebar': sidebar, '#agent--settings-dialog': settings })
  return { ...setupWorkspaceNotices(root, lifetime.signal), lifetime, warning, message, dismiss, toast, sidebar, sidebarToast, settings, settingsToast }
}

test('archive confirmation stays beside settings unless the sidebar is closed or inert when the write finishes', t => {
  const f = fixture(t)
  f.showStatus('已归档', 'sidebar')
  assert.equal(f.sidebarToast.textContent, '已归档')
  assert.equal(f.toast.textContent, '')
  for (const property of ['hidden', 'inert']) {
    f.sidebar[property] = true
    f.showStatus('又一次归档', 'sidebar')
    assert.equal(f.sidebarToast.textContent, '')
    assert.equal(f.toast.textContent, '又一次归档')
    f.sidebar[property] = false
  }
})

test('a new confirmation resets the timeout without replacing or dismissing a warning', t => {
  const f = fixture(t)
  f.showWarning('无法保存布局')
  f.showStatus('已归档')
  t.mock.timers.tick(3000)
  f.showStatus('已恢复')
  t.mock.timers.tick(3999)
  assert.equal(f.toast.textContent, '已恢复')
  t.mock.timers.tick(1)
  assert.equal(f.toast.textContent, '')
  assert.equal(f.warning.hidden, false)
  assert.equal(f.message.textContent, '无法保存布局')
  f.dismiss.dispatchEvent(new Event('click'))
  assert.equal(f.warning.hidden, true)
  assert.equal(f.message.textContent, '')
})

test('restoring in modal settings uses its own live region and leaves no stale confirmation on close', t => {
  const f = fixture(t)
  f.showStatus('已归档')
  f.settings.open = true
  f.showStatus('已恢复')
  assert.equal(f.toast.textContent, '')
  assert.equal(f.settingsToast.textContent, '已恢复')
  f.settings.open = false
  f.settings.dispatchEvent(new Event('close'))
  assert.equal(f.settingsToast.textContent, '')
  f.showStatus('下一条')
  t.mock.timers.tick(4000)
  assert.equal(f.toast.textContent, '')
})

test('deactivation clears confirmations and disposal releases the timer and ignores late results', t => {
  const f = fixture(t)
  f.showStatus('已归档')
  f.clearStatus()
  assert.equal(f.toast.textContent, '')
  f.showStatus('已恢复')
  f.lifetime.abort()
  assert.equal(f.toast.textContent, '')
  f.toast.textContent = '新工作区'
  f.showStatus('迟到的确认')
  f.showWarning('迟到的异常')
  t.mock.timers.tick(5000)
  assert.equal(f.toast.textContent, '新工作区')
  assert.equal(f.warning.hidden, true)
})
