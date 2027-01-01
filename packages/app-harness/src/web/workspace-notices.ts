/** Transient confirmations must never replace or time out a workspace warning. */
export function setupWorkspaceNotices(root: HTMLElement, signal: AbortSignal) {
  const layer = root.querySelector<HTMLElement>('#agent--workspace-notices')!
  const warning = layer.querySelector<HTMLElement>('.workspace-warning')!
  const message = warning.querySelector<HTMLElement>('[role="alert"]')!
  const toast = layer.querySelector<HTMLElement>('.workspace-toast')!
  const sidebar = root.querySelector<HTMLElement>('#agent--workspace-sidebar')!
  const sidebarToast = sidebar.querySelector<HTMLElement>('.sidebar-footer > .workspace-toast')!
  const settings = root.querySelector<HTMLDialogElement>('#agent--settings-dialog')!
  const settingsToast = settings.querySelector<HTMLElement>('.workspace-toast')!
  let current: HTMLElement | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function showWarning(text: string) {
    if (signal.aborted) return
    message.textContent = text
    warning.hidden = !text
  }
  function clearStatus() {
    clearTimeout(timer)
    timer = undefined
    if (current) current.textContent = ''
    current = undefined
  }
  function showStatus(text: string, source: 'workspace' | 'sidebar' = 'workspace') {
    if (signal.aborted) return
    clearStatus()
    // A modal dialog makes the rest of the workspace inert, including its live regions.
    current = settings.open ? settingsToast
      : source === 'sidebar' && !sidebar.hidden && !sidebar.inert ? sidebarToast : toast
    current.textContent = text
    timer = setTimeout(clearStatus, 4000)
  }
  warning.querySelector('button')!.addEventListener('click', () => showWarning(''), { signal })
  settings.addEventListener('close', () => { if (current === settingsToast) clearStatus() }, { signal })
  signal.addEventListener('abort', clearStatus, { once: true })
  return { showWarning, showStatus, clearStatus }
}
