import { requestJSON } from './harness-client.js'
import { createPageRequests } from './page-lifecycle.js'
import type { HarnessConnection, HarnessClient } from './harness-client.js'
import type { ProductView } from '@anybox/application-api/contracts'
import type { Api } from './client-types.js'
import type { LocalPairingStatus } from '../client/connections.js'
import type { SettingsService } from './settings-client.js'

const icons = {
  server: '<rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6.5h.1m0 11h.1M12 6.5h5m-5 11h5"/>',
  check: '<path d="M20 11a8 8 0 0 0-14-4L3 10m0-5v5h5m-4 3a8 8 0 0 0 14 4l3-3m0 5v-5h-5"/>',
  key: '<path d="M10 14a6 6 0 1 1 2 2l-2 2H7v3H3v-4l6-6"/><circle cx="16" cy="8" r="1"/>',
  edit: '<path d="m15 5 4 4M4 16l12.5-12.5a2.8 2.8 0 0 1 4 4L8 20l-5 1Z"/>',
  remove: '<path d="M3 6h18M9 6V3h6v3M5 6l1 13q0 2 2 2h8q2 0 2-2l1-13m-9 4v7m4-7v7"/>',
  start: '<path d="M6 4v16l14-8Z"/>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
}
function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  return node
}
function icon(name: keyof typeof icons) {
  const node = element('span', 'connection-icon')
  node.innerHTML = `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${icons[name]}</svg>`
  return node
}
function button(label: string, className: string, handler: () => void, symbol?: keyof typeof icons) {
  const node = element('button', className)
  node.type = 'button'
  if (symbol) node.append(icon(symbol))
  node.append(label)
  node.addEventListener('click', handler)
  return node
}

export function setupConnections(root: HTMLElement, api: HarnessClient, selectedId: string | undefined, messageFor: (error: unknown) => string, canLeave: () => boolean, changed: (connection?: HarnessConnection, cleared?: boolean) => void, apiBase: string, targetChanged: () => void, services: readonly SettingsService[], enterLocal?: (status: LocalPairingStatus) => Promise<void>) {
  const lifetime = new AbortController()
  const owned = createPageRequests((path, body, signal) => requestJSON(path, body, signal))
  const targets: ReturnType<typeof createPageRequests>[] = []
  const control = owned.api
  const requestConnection = (id: string): boolean => {
    const connection = api.connections.find(item => item.id === id)
    if (lifetime.signal.aborted || !connection) return false
    if (id === selectedId) return true
    if (!canLeave()) return false
    if (!canLeaveConnection()) { open(); return false }
    try { sessionStorage.setItem('anybox.client.selected', connection.id) } catch { /* Optional selection. */ }
    changed(connection)
    return true
  }
  const settingsDialog = root.querySelector<HTMLDialogElement>('#agent--settings-dialog')!
  const panel = root.querySelector<HTMLElement>('#agent--connections-settings')!
  panel.innerHTML = `<header class="settings-panel-heading">
    <div class="settings-title-row"><h3 id="agent--connections-title">Agent 服务连接</h3>
      <button type="button" data-new><svg class="icon" aria-hidden="true"><use href="#agent--icon-plus"/></svg>添加连接</button>
    </div>
    <p data-description></p></header>
    <section data-local class="settings-card" hidden><p data-local-status role="status"></p><button type="button" class="secondary-button" data-local-retry>重试本机连接</button></section>
    <p data-status class="notice" role="status" hidden></p>
    <div data-list></div>
    <form data-form class="settings-card">
      <h4 data-heading>添加连接</h4>
      <label>连接名称<input name="name" required maxlength="200" autocomplete="off" placeholder="例如，开发服务器"></label>
      <label>服务地址<input name="endpoint" required type="url" placeholder="https://harness.example.com" autocomplete="off" spellcheck="false"></label>
      <label>访问令牌<input name="token" type="password" autocomplete="new-password" required placeholder="粘贴访问令牌" aria-describedby="agent--connection-hint"></label>
      <p data-hint id="agent--connection-hint" class="settings-hint"></p>
      <div class="settings-actions"><button type="button" class="secondary-button" data-cancel>取消</button><button type="submit">验证并保存</button></div>
    </form>`
  const list = panel.querySelector<HTMLElement>('[data-list]')!, notice = panel.querySelector<HTMLElement>('[data-status]')!
  const form = panel.querySelector<HTMLFormElement>('[data-form]')!
  const description = panel.querySelector<HTMLElement>('[data-description]')!
  const add = panel.querySelector<HTMLButtonElement>('[data-new]')!, cancel = panel.querySelector<HTMLButtonElement>('[data-cancel]')!
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement
  let editing: HarnessConnection | undefined, busy = false, suspended = false
  const canLeaveConnection = () => !busy && !field('token').value && field('name').value === (editing?.name ?? '') && field('endpoint').value === (editing?.endpoint ?? '')
  const status = (message: string) => { notice.textContent = message; notice.hidden = !message }
  const action = async (work: () => Promise<void>) => {
    if (busy || lifetime.signal.aborted) return
    busy = true; status('')
    const controls = [...panel.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button:enabled, input:enabled')]
    controls.forEach(node => { node.disabled = true })
    try { await work() } catch (error) { status(messageFor(error)) }
    finally { busy = false; controls.forEach(node => { node.disabled = false }) }
  }
  const canRebuild = () => {
    if (!canLeave()) return false
    if (canLeaveConnection()) return true
    status(api.connections.length ? '请先保存或取消连接修改。' : '请先保存或清空连接表单。')
    return false
  }
  let closeDetails: (() => void) | undefined
  let returnTo = add
  const displayEditor = (visible: boolean) => {
    list.hidden = add.hidden = visible
    form.hidden = !visible
    description.textContent = visible
      ? '保存后可在设置侧栏管理这个服务。'
      : '在这里管理连接和访问令牌。需要切换工作区服务时，请使用项目侧栏。'
  }
  const showEditor = (trigger: HTMLButtonElement, connection?: HarnessConnection) => {
    if (busy) return
    closeDetails?.(); status('')
    editing = connection; returnTo = trigger
    field('name').value = connection?.name ?? ''
    field('endpoint').value = connection?.endpoint ?? ''
    field('token').value = ''
    field('token').required = !connection
    panel.querySelector('[data-heading]')!.textContent = connection ? '编辑连接' : '添加连接'
    panel.querySelector('[data-hint]')!.textContent = connection
      ? '地址不变时可留空并使用原令牌。更换地址请重新输入令牌。'
      : '使用服务初始化时生成的令牌，或由已连接的设备发行新令牌。'
    displayEditor(true)
    if (api.connections.length) field('name').focus()
  }
  add.addEventListener('click', () => showEditor(add))
  cancel.addEventListener('click', () => {
    editing = undefined; form.reset(); status('')
    if (!api.connections.length) { field('name').focus(); return }
    displayEditor(false)
    returnTo.focus()
  })
  if (!api.connections.length) { cancel.textContent = '清空'; showEditor(add) }
  else displayEditor(false)
  const localCard = panel.querySelector<HTMLElement>('[data-local]')!, localNotice = panel.querySelector<HTMLElement>('[data-local-status]')!, localRetry = panel.querySelector<HTMLButtonElement>('[data-local-retry]')!
  let localTimer: ReturnType<typeof setTimeout> | undefined
  let localEnabled = false, refreshingLocal = false
  const pollLocal = (delay: number) => {
    clearTimeout(localTimer); localTimer = undefined
    if (localEnabled && !suspended && !lifetime.signal.aborted) localTimer = setTimeout(() => { void refreshLocal() }, delay)
  }
  const renderLocal = (value?: LocalPairingStatus) => {
    if (lifetime.signal.aborted) return
    localEnabled = !!value?.enabled
    localCard.hidden = !value?.enabled || value.state === 'ready'
    localRetry.hidden = value?.state !== 'failed' && (value?.state !== 'disabled' || value.canStart === false)
    localRetry.textContent = value?.state === 'disabled' ? '启动本机服务' : '重试本机连接'
    localNotice.textContent = value?.state === 'disabled' ? '本机服务尚未启动，远端连接可正常使用。' : value?.state === 'pending' ? '正在连接本机服务…' : value?.state === 'failed' ? `本机连接未能完成：${messageFor(Object.assign(new Error(), { status: 503, code: value.error?.code ?? 'connection-unavailable' }))}` : ''
    if (value?.state === 'ready' && value.connectionId && !api.connections.some(connection => connection.id === value.connectionId && connection.revision === value.connectionRevision) && !busy && canLeave() && canLeaveConnection()) changed()
    // Reading status never restarts or pairs a worker. A ready revision can change after
    // an explicit native restart; keep observing until unsaved UI work permits rebuilding.
    pollLocal(value?.state === 'pending' ? 500 : 5000)
  }
  const refreshLocal = async () => {
    clearTimeout(localTimer); localTimer = undefined
    if (refreshingLocal || lifetime.signal.aborted) return
    refreshingLocal = true
    try { renderLocal((await control<{ status?: LocalPairingStatus }>(`${apiBase}/local`)).status) }
    catch { pollLocal(5000) /* Connection rows remain usable when the local worker is unavailable. */ }
    finally { refreshingLocal = false }
  }
  localRetry.addEventListener('click', () => {
    if (localRetry.hidden || !canRebuild()) return
    void action(async () => {
      clearTimeout(localTimer); localTimer = undefined
      renderLocal({ enabled: true, state: 'pending', instanceId: null, connectionId: null })
      const value = await control<LocalPairingStatus>(`${apiBase}/local/retry`, {})
      renderLocal(value)
      if (value.state === 'ready') {
        if (enterLocal) await enterLocal(value)
        else changed()
      }
    })
  }, { signal: lifetime.signal })
  void refreshLocal()
  for (const connection of api.connections) {
    const row = element('section', 'settings-card connection-row')
    row.setAttribute('aria-label', connection.name)
    const summary = element('div', 'connection-summary')
    const identity = element('div', 'connection-identity')
    const title = element('div', 'connection-title')
    title.append(element('strong', '', connection.name))
    const inUse = connection.id === selectedId
    if (inUse) title.append(element('span', 'connection-current', '工作区使用中'))
    identity.append(title, element('code', 'connection-address', connection.endpoint))
    const result = element('span', 'connection-state')
    result.setAttribute('role', 'status')
    const errorHint = element('p', 'connection-error')
    const actions = element('div', 'connection-actions')
    const target = createPageRequests(api.forConnection(connection.id)); targets.push(target)
    let targetState: ProductView['state'] | undefined
    const setRunning = (running: boolean) => {
      if (!canRebuild()) return
      const retry = targetState === 'failed' || targetState === 'blocked'
      const command = running ? (retry ? 'retry' : 'open') : 'stop'
      void action(async () => {
        const state = await target.api<ProductView>(`/products/agent/${command}`, {})
        if (state.state !== (running ? 'running' : 'disabled')) {
          throw Object.assign(new Error(), { status: 503, code: state.error?.code ?? 'service-unavailable' })
        }
        targetChanged()
      })
    }
    const start = button('启动 Agent', 'secondary-button', () => setRunning(true), 'start')
    const stop = button('停止 Agent', 'secondary-button', () => setRunning(false), 'stop')
    const labels = { disabled: '尚未启动', applying: '正在启动', running: '运行中', blocked: '等待依赖', failed: '启动失败', checking: '检查中', connected: '已连接', error: '检查失败' }
    const showState = (state: keyof typeof labels, hint = '') => {
      result.dataset.state = state
      result.textContent = labels[state]
      errorHint.hidden = !hint
      errorHint.textContent = hint
      start.hidden = !['disabled', 'blocked', 'failed'].includes(state)
      stop.hidden = !['running', 'blocked', 'failed'].includes(state)
    }
    // The row's automatic read may already be newer than the mounted workspace.
    const mountedState = services.find(item => item.connection?.id === connection.id)?.state
    let checkRevision = 0
    const refreshTarget = async (explicit = false) => {
      const revision = ++checkRevision
      let observed: SettingsService['state'] = 'offline'
      showState('checking')
      try {
        if (explicit) await control(`${apiBase}/connections/${connection.id}/check`, {})
        const instance = await target.api<{ capabilities: readonly string[] }>('/instance')
        const agent = instance.capabilities.includes('products.v2') ? await target.api<ProductView>('/products/agent') : undefined
        if (explicit && !agent) await target.api('/agents')
        if (revision !== checkRevision || lifetime.signal.aborted) return
        targetState = agent?.state
        observed = !agent || agent.state === 'running' ? 'running' : agent.state === 'failed' ? 'offline' : 'stopped'
        showState(targetState ?? 'connected')
      } catch (error) {
        if (revision !== checkRevision || lifetime.signal.aborted) return
        showState('error', messageFor(error))
      }
      if (explicit && mountedState !== observed) targetChanged()
    }
    const check = button('检查连接', 'connection-action', () => {
      if (canRebuild()) void action(() => refreshTarget(true))
    }, 'check')
    const edit = button('编辑', 'connection-action', () => showEditor(edit, connection), 'edit')
    const details = element('div', 'connection-details')
    details.hidden = true
    const toggle = (trigger: HTMLButtonElement) => {
      const collapse = trigger.getAttribute('aria-expanded') === 'true'
      closeDetails?.(); status('')
      if (collapse) return false
      trigger.setAttribute('aria-expanded', 'true')
      details.hidden = false
      closeDetails = () => {
        trigger.setAttribute('aria-expanded', 'false')
        details.hidden = true; details.replaceChildren()
        closeDetails = undefined
      }
      return true
    }
    const tokens = button('访问令牌', 'connection-action', () => {
      if (toggle(tokens)) void action(() => showTokens(details, target.api, action))
    }, 'key')
    const remove = button('移除连接', 'connection-action connection-remove', () => {
      if (!toggle(remove)) return
      const back = button('取消', 'secondary-button', () => { closeDetails?.(); remove.focus() })
      const confirm = button('确认移除', 'connection-confirm', () => {
        if (!canRebuild()) return
        void action(async () => {
          await control(`${apiBase}/connections/${connection.id}/delete`, { expectedRevision: connection.revision })
          if (inUse) changed(undefined, true)
          else changed()
        })
      })
      const buttons = element('div', 'settings-actions')
      buttons.append(back, confirm)
      details.append(element('h4', '', `移除「${connection.name}」？`), element('p', '', '将从这台电脑移除连接和保存的凭据，服务上的项目和会话会保留。'))
      if (inUse) details.append(element('p', '', '工作区正在使用这个服务。移除后需要重新选择工作区服务。'))
      details.append(buttons)
      back.focus()
    }, 'remove')
    tokens.setAttribute('aria-expanded', 'false')
    remove.setAttribute('aria-expanded', 'false')
    const controls = element('div', 'connection-controls')
    controls.append(result, start, stop)
    summary.append(icon('server'), identity, controls)
    actions.append(check, tokens, edit, remove)
    row.append(summary, errorHint, actions, details)
    list.append(row)
    void refreshTarget()
  }
  form.addEventListener('submit', event => {
    event.preventDefault(); if (busy || form.hidden || !form.reportValidity() || !canLeave()) return
    const token = field('token').value; field('token').value = ''
    void action(async () => {
      await control(`${apiBase}/connections`, { name: field('name').value, endpoint: field('endpoint').value, ...(token ? { token } : {}), ...(editing ? { id: editing.id, expectedRevision: editing.revision } : {}) })
      changed()
    })
  })
  const clearSecrets = () => { field('token').value = ''; closeDetails?.() }
  settingsDialog.addEventListener('close', clearSecrets, { signal: lifetime.signal })
  const open = () => {
    suspended = false
    if (!settingsDialog.open) root.querySelector<HTMLButtonElement>('#agent--open-settings')!.click()
    root.querySelector<HTMLButtonElement>('[data-settings-section="connections"]')!.click()
  }
  return {
    open, addConnection() { open(); showEditor(add); field('name').focus() }, selectConnection: requestConnection, canLeave: canLeaveConnection, isBusy: () => busy,
    setActive(active: boolean) {
      suspended = !active; clearTimeout(localTimer); localTimer = undefined
      if (active) void refreshLocal()
      else clearSecrets()
    },
    async dispose() {
      lifetime.abort(); clearTimeout(localTimer); clearSecrets()
      await Promise.all([owned.dispose(), ...targets.map(target => target.dispose())])
      panel.replaceChildren()
    },
  }
}

async function showTokens(section: HTMLElement, api: Api, action: (work: () => Promise<void>) => Promise<void>) {
  // Closing the disclosure detaches this content, including any late one-time response.
  const list = element('div', 'connection-token-list')
  const once = element('p', 'token-once')
  once.setAttribute('role', 'status')
  const render = async () => {
    const values = await api<readonly { id: string; name: string; createdAt: string; revokedAt: string | null }[]>('/access/tokens')
    list.replaceChildren(...values.map(value => {
      const row = element('div', 'connection-token')
      const label = element('span', '', value.name)
      const date = element('small', '', value.revokedAt ? '已撤销' : new Date(value.createdAt).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }))
      const revoke = button('撤销', 'connection-action connection-remove', () => void action(async () => {
        await api(`/access/tokens/${value.id}/revoke`, {})
        date.textContent = '已撤销'; revoke.hidden = true
      }))
      revoke.hidden = !!value.revokedAt
      row.append(label, date, revoke)
      return row
    }))
  }
  const label = element('label', '', '新设备名称'), name = element('input', '')
  name.value = '新设备'; name.placeholder = '输入设备名称'; name.maxLength = 200; name.required = true
  label.append(name)
  const issue = button('发行设备令牌', 'secondary-button', () => {
    if (!name.reportValidity()) return
    void action(async () => {
      const result = await api<{ token: string }>('/access/tokens', { name: name.value })
      if (!once.isConnected) return
      once.replaceChildren('令牌仅显示一次，请复制到新设备。', element('code', '', result.token))
      await render()
    })
  })
  const create = element('div', 'connection-issue')
  create.append(label, issue)
  section.append(element('h4', '', '设备访问令牌'), list, create, once)
  await render()
}
