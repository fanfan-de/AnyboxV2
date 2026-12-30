import { createHarnessClient, requestJSON, connectionHeaders } from './harness-client.js'
import type { HarnessClient, HarnessConnection } from './harness-client.js'
import { setupConnections } from './connections-view.js'
import { messageFor } from './client-errors.js'
import { parseHarnessRoute, harnessHash, harnessTargetRoute, harnessLocationRoute, workspaceConnection } from './harness-navigation.js'
import type { HarnessRoute } from './harness-navigation.js'
import type { MountedPage } from './page-lifecycle.js'
import type { AgentMountedPage } from './agent-client.js'
import { settingsServices } from './settings-client.js'
import type { SettingsViewState, LocalServiceInfo } from './settings-client.js'
import type { LocalPairingStatus } from '../client/connections.js'
import type { ProductView } from '@anybox/application-api/contracts'
import { migrateLegacyState } from './legacy-state.js'
import type { ApplicationHttpWebContext, ApplicationActivation } from '@anybox/application-api/web'

export interface HarnessMountedPage extends MountedPage {
  activate(active: boolean, reason: ApplicationActivation): Promise<void>
  settingsState(): SettingsViewState | undefined
}
/** Anybox Harness has one workspace; device configuration belongs to its dialogs. */
export async function mountHarnessPage(root: HTMLElement, options: { context: ApplicationHttpWebContext; templates: ParentNode; isActive(): boolean; connectionsChanged(): void; agentChoices: Map<string, string>; settingsState?: SettingsViewState }): Promise<HarnessMountedPage> {
  const readHash = () => '#/harness/' + (options.context.route.read() || 'workspace')
  const writeHash = (hash: string, replace = false) => options.context.route.navigate(hash.replace(/^#\/harness\//, ''), replace)
  const route = (): HarnessRoute => parseHarnessRoute(readHash()) ?? { inner: '#' }
  root.innerHTML = '<section class="harness-app"><div class="harness-content"></div></section>'
  const content = root.querySelector<HTMLElement>('.harness-content')!
  const lifetime = new AbortController()
  const abort = () => lifetime.abort()
  options.context.signal.addEventListener('abort', abort, { once: true })
  if (options.context.signal.aborted) abort()
  let manager: HarnessClient | undefined, api: HarnessClient | undefined, child: AgentMountedPage | undefined
  let connectionUI: ReturnType<typeof setupConnections> | undefined
  let pendingSettingsState: SettingsViewState | undefined
  let disposed = false, busy = false, rebuilding = false, mountedKey: string | undefined, transitions: Promise<void> = Promise.resolve()
  const remember = () => { try { sessionStorage.setItem('anybox.harness.route.v1', readHash()) } catch { /* Optional position. */ } }
  const disposeWorkspace = async () => {
    const previous = child; child = undefined
    await previous?.dispose(); await api?.dispose(); api = undefined
    await connectionUI?.dispose(); connectionUI = undefined
    content.replaceChildren(); mountedKey = undefined
  }
  try {
    const [connections, local] = await Promise.all([
      requestJSON<readonly HarnessConnection[]>(`${options.context.apiBase}/connections`, undefined, lifetime.signal),
      requestJSON<LocalServiceInfo>(`${options.context.apiBase}/local`, undefined, lifetime.signal),
    ])
    let preference: string | null = null
    try { preference = sessionStorage.getItem('anybox.client.selected') } catch { /* Storage is optional. */ }
    const connection = workspaceConnection(connections, route().hostId, preference)
    const selectedId = connection?.id
    const rememberSelection = (id: string) => {
      try { sessionStorage.setItem('anybox.client.selected', id) } catch { /* The route still holds the selection. */ }
    }
    if (selectedId) rememberSelection(selectedId)
    manager = createHarnessClient(connections, selectedId ?? null)
    const target = async <T>(connection: HarnessConnection, path: string, body?: object, signal = lifetime.signal) => requestJSON<T>(`${options.context.apiBase}/connections/${encodeURIComponent(connection.id)}/v1${path}`, body, signal, connectionHeaders(connection, 'agent'))
    const running = async (connection: HarnessConnection, activate: boolean) => {
      // Read-only discovery must not trap the settings dialog behind an unresponsive device.
      // Explicit activation keeps its original lifetime and is never retried by discovery.
      const signal = activate ? lifetime.signal : AbortSignal.any([lifetime.signal, AbortSignal.timeout(15000)])
      const info = await target<{ capabilities: readonly string[] }>(connection, '/instance', undefined, signal)
      if (!info.capabilities.includes('products.v2')) { await target(connection, '/agents', undefined, signal); return true }
      let state = await target<ProductView>(connection, '/products/agent', undefined, signal)
      if (activate && state.state !== 'running') state = await target<ProductView>(connection, state.state === 'failed' || state.state === 'blocked' ? '/products/agent/retry' : '/products/agent/open', {})
      if (state.state === 'failed') throw Object.assign(new Error(state.error?.code), { status: 503, code: state.error?.code })
      return state.state === 'running'
    }
    const show = (message = '') => {
      const notice = content.querySelector<HTMLElement>('#agent--workspace-notice')
      if (notice) { notice.textContent = message; notice.hidden = !message }
    }
    const enterLocal = async (status: LocalPairingStatus) => {
      if (status.state !== 'ready') throw Object.assign(new Error(), { status: 503, code: status.error?.code ?? 'connection-unavailable' })
      const current = await requestJSON<readonly HarnessConnection[]>(`${options.context.apiBase}/connections`, undefined, lifetime.signal)
      const paired = current.find(item => item.id === status.connectionId && item.instanceId === status.instanceId && item.revision === status.connectionRevision)
      if (!paired) throw Object.assign(new Error(), { status: 409, code: 'connection-changed' })
      if (!await running(paired, true)) throw Object.assign(new Error(), { status: 503, code: 'product-unavailable' })
      if (disposed || lifetime.signal.aborted) return
      rememberSelection(paired.id)
      writeHash(harnessHash(harnessTargetRoute(route(), paired.instanceId)), true)
      content.querySelector<HTMLDialogElement>('#agent--settings-dialog[open]')?.close()
      rebuilding = true
      options.connectionsChanged()
    }
    async function mountWorkspace(activate = false) {
      if (disposed || busy) return
      busy = true
      try {
        let activationError = ''
        if (activate && connection) {
          try { await running(connection, true) } catch (error) { activationError = messageFor(error) }
        }
        const states = await Promise.all(connections.map(async item => {
          try { return await running(item, false) ? 'running' : 'stopped' }
          catch { return 'offline' }
        }))
        const services = settingsServices(connections, states, local)
        const active = connections.filter((_, index) => states[index] === 'running')
        const key = JSON.stringify(states)
        if (mountedKey === key) { if (activationError) show(activationError); return }
        if (child && (!child.canLeave() || !connectionUI?.canLeave())) return
        const settingsState = child?.settingsState() ?? options.settingsState
        await disposeWorkspace()
        if (disposed) return
        content.append((options.templates.querySelector('#agent--agent-product-template') as HTMLTemplateElement).content.cloneNode(true))
        const refreshConnections = (changed?: HarnessConnection, cleared = false) => {
          if (disposed || rebuilding) return
          pendingSettingsState = child?.settingsState()
          rebuilding = true
          // Freeze controls after the leave checks until the old page has really exited.
          // Modal dialogs escape ancestor inertness, so freeze the dialog explicitly too.
          content.inert = true
          content.querySelector<HTMLDialogElement>('#agent--settings-dialog')!.inert = true
          if (cleared) {
            rememberSelection('')
            writeHash(harnessHash({ hostId: '', inner: route().inner }), true)
          } else {
            const keep = changed ?? (route().hostId === undefined ? connection : undefined)
            if (keep) writeHash(harnessHash(harnessTargetRoute(route(), keep.instanceId)), true)
          }
          options.connectionsChanged()
        }
        connectionUI = setupConnections(content, manager!, selectedId, messageFor, () => {
          if (busy || rebuilding) return false
          if (child?.canLeave() === false) { child.showSettingsBlocked(); return false }
          return true
        }, refreshConnections, options.context.apiBase, () => refreshConnections(), services, local.status?.canStart ? enterLocal : undefined)
        api = createHarnessClient(active, selectedId ?? null)
        if (active.some(item => item.instanceId === local.instanceId)) await migrateLegacyState(sessionStorage, local.instanceId!, async (id, project) => {
          const localConnection = active.find(item => item.instanceId === local.instanceId)!
          try { const session = await api!.forConnection(localConnection.id)<{ id: string; projectId: string }>(`/sessions/${encodeURIComponent(id)}`); return session.id === id && (!project || project === session.projectId) } catch { return false }
        })
        const { mountAgentPage } = await import('./agent-client.js')
        child = mountAgentPage(content, api, {
          selectedId, services, settingsState, agentChoices: options.agentChoices, isActive: options.isActive,
          connectionBusy: () => connectionUI!.isBusy(),
          connectionBlocked: () => !connectionUI!.canLeave(),
          localApi: (path, body, signal) => requestJSON(`${options.context.apiBase}${path}`, body, signal),
          selectDevice: id => connectionUI?.selectConnection(id) ?? false,
          route: {
            read: () => route().inner,
            subscribe: listener => options.context.route.subscribe(listener),
            write(inner, push) {
              if (disposed || rebuilding) return
              writeHash(harnessHash(harnessLocationRoute(route(), inner, connection?.instanceId)), !push); remember()
            },
          },
        })
        child.setActive?.(options.isActive()); connectionUI.setActive(options.isActive())
        child.restoreSettings()
        if (connections.length && !active.some(item => item.id === selectedId)) {
          content.querySelector<HTMLElement>('#agent--project-picker-status')!.textContent = connection
            ? '请先在「Agent 服务连接」中启动所选服务，再选择项目目录。'
            : '请选择工作区服务，再添加项目。'
        }
        mountedKey = key
        show(activationError || (connection && !active.some(item => item.id === connection.id) ? '所选服务尚未启动或暂时无法连接，请在「Agent 服务连接」中检查并启动。' : ''))
        remember()
      } finally { busy = false }
    }
    const schedule = (activate: boolean) => { transitions = transitions.then(() => mountWorkspace(activate)).catch(error => { if (!disposed) show(messageFor(error)) }) }
    // A saved local identity is a navigation hint only. Starting a new
    // generation and switching to another device are both explicit choices.
    let choosing = !!local.status?.canStart && (!connections.length ||
      (connections.length === 1 && local.status.ownedConnectionId === connection?.id && !!connection))
    if (choosing) {
      const template = options.templates.querySelector<HTMLTemplateElement>('#agent--service-choice-template')!
      content.append(template.content.cloneNode(true))
      const start = content.querySelector<HTMLButtonElement>('[data-use-local]')!
      const remote = content.querySelector<HTMLButtonElement>('[data-use-remote]')!
      const notice = content.querySelector<HTMLElement>('[data-connection-progress]')!
      const choose = (here: boolean) => {
        if (!choosing || busy || disposed || rebuilding) return
        start.disabled = remote.disabled = true
        busy = true
        notice.textContent = here ? '正在启动本机 Agent…' : '正在打开连接设置…'
        transitions = transitions.then(async () => {
          if (here) {
            const status = await requestJSON<LocalPairingStatus>(`${options.context.apiBase}/local/retry`, {}, lifetime.signal)
            await enterLocal(status)
          } else {
            choosing = busy = false
            await mountWorkspace()
            if (!disposed && options.isActive()) connectionUI?.addConnection()
          }
        }).catch(error => {
          if (!disposed) {
            notice.textContent = messageFor(error)
            if (!choosing) content.replaceChildren(notice)
          }
        }).finally(() => { busy = false; start.disabled = remote.disabled = false })
      }
      start.addEventListener('click', () => choose(true), { signal: lifetime.signal })
      remote.addEventListener('click', () => choose(false), { signal: lifetime.signal })
    } else await mountWorkspace()
    const canonical = harnessHash(route())
    if (readHash() !== canonical) writeHash(canonical, true)
    return {
      settingsState: () => pendingSettingsState ?? child?.settingsState() ?? options.settingsState,
      async activate(active, reason) {
        if (disposed) return
        connectionUI?.setActive(active); child?.setActive?.(active)
        if (!active) for (const dialog of root.querySelectorAll<HTMLDialogElement>('dialog[open]')) dialog.close()
        if (choosing) return
        if (reason === 'open') { schedule(true); await transitions; if (active && !connections.length) child?.openSettings() }
      },
      canLeave: () => !busy && !rebuilding && (child?.canLeave() ?? true) && (connectionUI?.canLeave() ?? true),
      async dispose() {
        disposed = true; remember(); options.context.signal.removeEventListener('abort', abort); lifetime.abort()
        await transitions; await disposeWorkspace(); await manager?.dispose()
      },
    }
  } catch (error) {
    disposed = true; options.context.signal.removeEventListener('abort', abort); lifetime.abort()
    await disposeWorkspace(); await manager?.dispose(); throw error
  }
}
