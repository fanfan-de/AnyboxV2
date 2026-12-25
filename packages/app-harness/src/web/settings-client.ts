import type { ComputerEnvironments } from '../core/computer/environments.js'
import { environmentLabel, isComputerInventory, readDefaultComputer, writeDefaultComputer } from './project-directory-client.js'
import type { HarnessConnection } from './harness-client.js'
import type { LocalPairingStatus } from '../client/connections.js'

export type SettingsSection = 'archive' | 'connections' | 'computer' | 'general' | 'models' | 'prompts' | 'skills' | 'tools' | 'workstation' | 'units' | 'unavailable'
export interface SettingsViewState {
  section: SettingsSection
  open: boolean
  connectionId?: string
  instanceId?: string
  focusNavigation: boolean
}
export interface LocalServiceInfo { instanceId: string | null; status?: LocalPairingStatus }
type ServiceState = 'running' | 'stopped' | 'offline'
export interface SettingsService {
  connection?: HarnessConnection
  local: boolean
  name: string
  state: ServiceState | 'unconfigured'
  hint?: string
}
const servicePage = (page: SettingsSection) => !['connections', 'archive', 'computer'].includes(page)
const statusText = { running: '运行中', stopped: '未启动', offline: '无法连接', unconfigured: '未连接' }

/** Saved connections define navigation. Discovery never grants local capabilities. */
export function settingsServices(connections: readonly HarnessConnection[], states: readonly ServiceState[], local: LocalServiceInfo): SettingsService[] {
  const index = connections.findIndex(item => local.instanceId
    ? item.instanceId === local.instanceId : item.id === local.status?.ownedConnectionId)
  const hint = local.status?.state === 'pending' ? '正在连接本机服务。'
    : local.status?.state === 'failed' ? '本机配对失败，请在客户端检查连接。'
    : local.status?.state === 'disabled' ? local.status.canStart === false ? '请在服务所在电脑启动本机服务。' : '请在客户端启动本机服务。'
    : '当前客户端没有可识别的本机服务。可在客户端管理已保存的连接。'
  const services: SettingsService[] = [{
    local: true, name: '本机服务', connection: connections[index],
    state: states[index] ?? 'unconfigured', hint: index < 0 || !local.instanceId ? hint : undefined,
  }]
  for (const [i, connection] of connections.entries()) {
    if (i === index) continue
    const duplicate = connection.name === '本机服务' || connections.some(other => other !== connection && other.name === connection.name)
    const name = duplicate ? connection.name + ' · ' + connection.endpoint : connection.name
    services.push({ local: false, name, connection, state: states[i] ?? 'offline' })
  }
  return services
}

function option(value: string, label: string) {
  const item = document.createElement('option')
  item.value = value; item.textContent = label
  return item
}

export function setupWorkspaceService(select: HTMLSelectElement, services: readonly SettingsService[], selectedId: string | undefined,
  change: (id: string) => boolean, signal: AbortSignal) {
  const items = services.flatMap(item => item.connection ? [option(item.connection.id, item.name)] : [])
  select.hidden = items.length === 0 || (items.length === 1 && !!selectedId)
  if (!selectedId) {
    const prompt = option('', '请选择工作区服务')
    prompt.disabled = true
    items.unshift(prompt)
  }
  select.replaceChildren(...items)
  select.value = selectedId ?? ''
  select.addEventListener('change', () => {
    if (!change(select.value)) select.value = selectedId ?? ''
  }, { signal })
}

/** A single set of category buttons follows the service being managed. */
export function setupSettingsNavigation(root: HTMLElement, options: {
  services: readonly SettingsService[]
  selectedId?: string
  initialState?: SettingsViewState
  isActive(): boolean
  connectionBusy(): boolean
  canManage(): boolean
  manage(connection?: HarnessConnection): void
  openLocalComputer(): void
  refreshArchive(): void
  refreshComputers(): void
  showComputer(id?: string): void
  refreshTools?(): void
  refreshSkills?(): void
  resetModelsView?(): void
}) {
  const required = <T extends HTMLElement>(id: string): T => {
    const element = root.querySelector<T>(`#agent--${id}`)
    if (!element) throw new Error(`missing element ${id}`)
    return element
  }
  const lifetime = new AbortController()
  const listener = { signal: lifetime.signal }
  const dialog = required<HTMLDialogElement>('settings-dialog')
  const menu = required<HTMLButtonElement>('settings-menu')
  const context = required('settings-context')
  const content = required('settings-content')
  const blocked = required('settings-blocked')
  const target = required('settings-target')
  const targetName = required('target-name')
  const targetStatus = required('target-status')
  const pages = required('service-pages')
  const local = required('local-service')
  const remote = required('remote-services')
  const serviceButton = local.querySelector<HTMLButtonElement>('[data-settings-module]')!
  const computer = required<HTMLSelectElement>('settings-computer')
  const makeDefault = required<HTMLButtonElement>('set-default-computer')
  const computerHint = required('computer-hint')
  const computerStatus = required('computer-status')
  const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('[data-settings-section]')]
  const panels = [...dialog.querySelectorAll<HTMLElement>('[data-settings-panel]')]
  const owners = new Map<SettingsService, HTMLButtonElement>()
  const lastPage = new Map<SettingsService, SettingsSection>()
  const home = options.services.find(item => item.local)!
  const start = home.connection ? 'general' : 'connections'
  let section: SettingsSection = start
  let managed: SettingsService | undefined
  let instance: string | undefined
  let inspected: string | undefined
  let inventory: ComputerEnvironments | undefined
  let readError: string | undefined
  let temporary = false

  for (const service of options.services) {
    const button = service.local ? serviceButton : serviceButton.cloneNode(true) as HTMLButtonElement
    button.querySelector('b')!.textContent = service.local ? 'Agent 服务' : service.connection?.name ?? service.name
    if (!service.local && service.connection && service.name !== service.connection.name) {
      const address = document.createElement('small')
      address.textContent = service.connection.endpoint
      button.querySelector('span')!.append(address)
    }
    button.querySelector('small')!.hidden = !options.selectedId || options.selectedId !== service.connection?.id
    button.title = service.name + ' · ' + statusText[service.state]
    if (!service.local) {
      const group = document.createElement('div')
      group.append(button); remote.append(group); remote.hidden = false
    }
    owners.set(service, button)
    button.addEventListener('click', () => selectSection(lastPage.get(service) ?? 'general', service, true), listener)
  }

  function renderComputers() {
    const computers = inventory?.environments.filter(item => item.state === 'approved') ?? []
    const defaultId = instance ? readDefaultComputer(instance) ?? inventory?.defaultEnvironmentId : undefined
    const preferred = computers.find(item => item.environmentId === defaultId)
    const current = computers.find(item => item.environmentId === (inspected ?? defaultId))
    const placeholder = !instance ? '请先连接服务' : readError ? '读取失败' : !inventory ? '正在读取…' : '请选择电脑'
    const items = computers.map(item => {
      const label = [environmentLabel(item)]
      if (item.connectionState === 'offline') label.push('离线')
      if (item === preferred) label.push('默认')
      return option(item.environmentId, label.join(' · '))
    })
    if (!current) {
      const empty = option('', placeholder)
      empty.disabled = true; items.unshift(empty)
    }
    computer.replaceChildren(...items)
    computer.value = current?.environmentId ?? ''
    computer.title = items.find(item => item.value === computer.value)?.textContent ?? placeholder
    computer.disabled = items.length < 2
    if (section !== 'workstation') return

    options.showComputer(current?.environmentId)
    makeDefault.hidden = !current || current === preferred
    if (!preferred) {
      computerHint.textContent = inventory ? '原默认电脑已不可用，请选择工作电脑并设为默认。' : readError ? '' : '正在读取工作电脑…'
    } else if (computers.length === 1 && current === preferred) {
      computerHint.textContent = '新项目默认使用这台电脑。可在下方接入其他电脑。'
    } else {
      computerHint.textContent = `新项目默认使用「${environmentLabel(preferred)}」。更改默认电脑不会影响已有项目和会话。`
    }
    const warnings = []
    if (readError) warnings.push(readError)
    if (inventory && inspected && !current && preferred) warnings.push('正在查看的电脑已不可用，请重新选择。')
    if (current?.connectionState === 'offline') warnings.push('这台电脑已离线，恢复连接后才能使用。')
    if (temporary) warnings.push('浏览器无法保存偏好，本次选择仅在当前页面有效。')
    computerStatus.textContent = warnings.join('')
    computerStatus.hidden = !warnings.length
  }
  const setComputers = (value?: ComputerEnvironments, error?: string) => {
    if (lifetime.signal.aborted) return
    inventory = instance && isComputerInventory(value) ? value : undefined
    readError = error || (value && !inventory ? '无法读取工作电脑，请刷新重试。' : undefined)
    renderComputers()
  }
  setComputers()

  // On narrow screens the menu and the selected page share a single column.
  function focusNavigation(target?: HTMLElement) {
    if (menu.offsetWidth) menu.focus()
    else target?.focus()
  }
  const menuOpen = () => menu.getAttribute('aria-expanded') === 'true'
  function closeMenu() {
    if (!menuOpen()) return
    menu.setAttribute('aria-expanded', 'false')
    menu.focus()
  }
  menu.addEventListener('click', () => {
    if (menuOpen()) closeMenu()
    else {
      menu.setAttribute('aria-expanded', 'true')
      buttons.find(button => button.dataset.settingsSection === section)?.scrollIntoView({ block: 'nearest' })
    }
  }, listener)
  function selectSection(value: SettingsSection, service = managed ?? home, browsing = false) {
    if (lifetime.signal.aborted) return
    if (value !== 'connections' && options.connectionBusy()) {
      selectSection('connections'); showBlocked()
      return
    }
    const inService = servicePage(value)
    const replacing = inService && service !== managed
    if (replacing && !options.canManage()) { showBlocked(); return }
    if (section === 'models' && (value !== section || replacing)) options.resetModelsView?.()
    const leavingComputer = section === 'workstation' && (value !== section || replacing)
    if (leavingComputer) {
      inspected = undefined
      options.showComputer()
    }
    if (replacing) {
      managed = service
      const active = service.state === 'running' ? service.connection : undefined
      instance = active?.instanceId
      temporary = false; inspected = undefined; inventory = undefined; readError = undefined
      options.manage(active)
    }
    if (inService) {
      if (!instance) value = 'unavailable'
      else if (value === 'unavailable') value = 'general'
      lastPage.set(service, value)
      const parent = owners.get(service)!.parentElement!
      if (pages.parentElement !== parent) parent.append(pages)
      required('service-hint').textContent = service.hint ?? (service.state === 'stopped'
        ? '此服务的 Agent 尚未启动，请在客户端启动 Agent。'
        : '暂时无法连接此服务，请在客户端检查连接。')
    }
    section = value
    blocked.hidden = true
    if (!browsing) closeMenu()
    const label = inService ? (service.local ? '这台电脑' : service.name) + ' · Agent 服务'
      : section === 'archive' ? '全部服务' : section === 'computer' ? '本机工具服务' : '客户端'
    context.textContent = label
    target.hidden = !inService
    targetName.textContent = service.local ? '这台电脑' : service.name
    targetName.title = label
    targetStatus.textContent = statusText[service.state]
    targetStatus.dataset.state = service.state
    pages.hidden = !inService
    for (const [item, button] of owners) button.setAttribute('aria-expanded', String(inService && service === item))
    for (const button of buttons) {
      const page = button.dataset.settingsSection as SettingsSection
      if (servicePage(page)) button.hidden = page === 'unavailable' ? !!instance : !instance
      if (page === section) {
        button.setAttribute('aria-current', 'page')
        if (dialog.open) button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      } else button.removeAttribute('aria-current')
    }
    for (const panel of panels) panel.hidden = panel.dataset.settingsPanel !== section
    content.scrollTop = 0
    if (replacing || leavingComputer || section === 'workstation') renderComputers()
    if (section === 'tools') options.refreshTools?.()
    if (section === 'skills') options.refreshSkills?.()
    if (section === 'archive') options.refreshArchive()
    if (section === 'computer') options.openLocalComputer()
  }
  for (const button of buttons) {
    button.addEventListener('click', () => selectSection(button.dataset.settingsSection as SettingsSection), listener)
  }
  required('manage-connections').addEventListener('click', () => {
    selectSection('connections')
    focusNavigation(buttons.find(button => button.dataset.settingsSection === section))
  }, listener)
  required('refresh-computer').addEventListener('click', () => options.refreshComputers(), listener)
  const selectedComputer = () => inventory?.environments.find(item => item.environmentId === computer.value && item.state === 'approved')
  computer.addEventListener('change', () => {
    const target = selectedComputer()
    if (!target) { renderComputers(); return }
    inspected = target.environmentId
    selectSection('workstation')
  }, listener)
  makeDefault.addEventListener('click', () => {
    if (!instance || section !== 'workstation' || makeDefault.hidden) return
    const target = selectedComputer()
    if (!target) return
    temporary = !writeDefaultComputer(instance, target.environmentId)
    renderComputers()
    focusNavigation(computer)
  }, listener)

  const showBlocked = () => {
    if (lifetime.signal.aborted) return
    closeMenu()
    blocked.textContent = section === 'connections'
      ? '请先保存或放弃连接修改，等待进行中的操作完成后再切换 Agent 服务。'
      : '请先保存或放弃修改，等待进行中的操作完成后再切换 Agent 服务。'
    blocked.hidden = false; content.scrollTop = 0
  }
  dialog.addEventListener('close', () => {
    if (!dialog.open && section === 'models') options.resetModelsView?.()
  }, listener)
  dialog.addEventListener('input', () => { blocked.hidden = true }, listener)
  dialog.addEventListener('click', event => {
    if ((event.target as HTMLElement | null)?.closest?.('.settings-panel button')) blocked.hidden = true
  }, listener)
  const open = (value: SettingsSection = start, service = managed ?? home) => {
    if (lifetime.signal.aborted || !options.isActive()) return
    const refresh = !dialog.open && service === managed && !!instance
    if (!dialog.open) {
      lastPage.clear()
      menu.setAttribute('aria-expanded', 'false')
      dialog.showModal()
    }
    selectSection(value, service)
    if (refresh) options.refreshComputers()
  }
  return {
    open, openHome: () => open(start, home), showBlocked, setComputers,
    snapshot(): SettingsViewState {
      const connection = servicePage(section) ? managed?.connection : undefined
      return { section, open: dialog.open, connectionId: connection?.id, instanceId: connection?.instanceId,
        focusNavigation: buttons.includes(document.activeElement as HTMLButtonElement) || [...owners.values()].includes(document.activeElement as HTMLButtonElement) }
    },
    restore() {
      const state = options.initialState
      if (lifetime.signal.aborted || !state?.open || !options.isActive()) return
      const match = !state.connectionId ? home : options.services.find(item =>
        item.connection?.id === state.connectionId && item.connection?.instanceId === state.instanceId)
      open(match ? state.section : 'connections', match ?? home)
      if (state.focusNavigation) focusNavigation(buttons.find(button => button.dataset.settingsSection === section))
    },
    dispose() { lifetime.abort() },
  }
}
