import type { ComputerEnvironment, ComputerEnvironments } from '../core/computer/environments.js'
import { environmentLabel, isComputerInventory, readDefaultComputer, writeDefaultComputer } from './project-directory-client.js'

export type SettingsSection = 'environment' | 'computer' | 'general' | 'connections' | 'archive' | 'models' | 'prompts' | 'tools' | 'units'
export interface SettingsViewState { section: SettingsSection; open: boolean; focusDevice: boolean }

/** The current device remains fixed until its owner accepts a guarded page replacement. */
export function setupSettingsNavigation(root: HTMLElement, options: {
  devices: readonly { id: string; name: string }[]
  selectedId?: string
  activeInstanceId?: string
  initialState?: SettingsViewState
  isActive(): boolean
  selectDevice(id: string): boolean
  refreshArchive(): void
  refreshComputers(): void
  refreshTools?(): void
  resetModelsView?(): void
}) {
  const required = <T extends HTMLElement>(selector: string): T => {
    const element = root.querySelector<T>(selector)
    if (!element) throw new Error(`missing element ${selector}`)
    return element
  }
  const lifetime = new AbortController()
  const dialog = required<HTMLDialogElement>('#agent--settings-dialog')
  const content = required<HTMLElement>('#agent--settings-content')
  const device = required<HTMLSelectElement>('#agent--settings-device')
  const computer = required<HTMLSelectElement>('#agent--settings-computer')
  const serviceName = required<HTMLElement>('#agent--settings-service-name')
  const serviceHint = required<HTMLElement>('#agent--service-hint')
  const computerStatus = required<HTMLElement>('#agent--computer-status')
  const shortcuts = [...dialog.querySelectorAll<HTMLButtonElement>('[data-open-settings]')]
  const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('[data-settings-section]')]
  const panels = [...dialog.querySelectorAll<HTMLElement>('[data-settings-panel]')]
  const selected = options.selectedId ?? options.devices[0]?.id ?? ''
  const instance = options.activeInstanceId
  const name = options.devices.find(item => item.id === selected)?.name ?? '未连接'
  function option(value: string, label: string) {
    const item = document.createElement('option')
    item.value = value; item.textContent = label
    return item
  }
  device.replaceChildren(...options.devices.map(item => option(item.id, item.name)))
  if (!options.devices.length) device.append(option('', '未连接'))
  device.value = selected
  device.title = serviceName.title = serviceName.textContent = name
  device.disabled = options.devices.length < 2
  serviceHint.textContent = instance
    ? '切换服务会切换项目列表和服务设置。已打开的会话继续使用原服务。'
    : selected ? '所选服务尚未启动或无法连接。请检查服务连接并启动 Agent。' : '请先添加 Agent 服务连接，再选择工作电脑。'
  let inventory: ComputerEnvironments | undefined
  let temporary = false
  const setComputers = (value?: ComputerEnvironments, error?: string) => {
    if (lifetime.signal.aborted) return
    inventory = value
    let computers: readonly ComputerEnvironment[] = []
    let placeholder = !selected ? '请先连接服务' : !instance ? '服务不可用' : '正在读取…'
    let status = ''
    let current: ComputerEnvironment | undefined
    if (instance && isComputerInventory(inventory)) {
      computers = inventory.environments.filter(item => item.state === 'approved')
      const preferred = readDefaultComputer(instance) ?? inventory.defaultEnvironmentId
      current = computers.find(item => item.environmentId === preferred)
      if (!current) {
        placeholder = '请重新选择'
        status = '原默认工作电脑已不可用，请重新选择。'
      } else if (current.connectionState === 'offline') {
        status = '默认工作电脑已离线。请等待重新连接，或在新建项目时改选其他电脑。'
      }
    } else if (instance && (error || inventory)) {
      placeholder = '读取失败'
      status = error || '无法读取工作电脑，请在「工作电脑与工具」中刷新。'
    }
    const items = computers.map(item => option(item.environmentId, environmentLabel(item) + (item.connectionState === 'offline' ? '（离线）' : '')))
    if (!current) {
      const empty = option('', placeholder)
      empty.disabled = true
      items.unshift(empty)
    }
    computer.replaceChildren(...items)
    computer.value = current?.environmentId ?? ''
    computer.title = current ? environmentLabel(current) : placeholder
    computer.disabled = items.length < 2
    computerStatus.textContent = status + (temporary ? '浏览器无法保存偏好，本次选择仅在当前页面有效。' : '')
    computerStatus.hidden = !computerStatus.textContent
  }
  setComputers()
  const blocked = document.createElement('p')
  blocked.className = 'notice settings-device-status'; blocked.hidden = true
  blocked.setAttribute('role', 'status'); blocked.setAttribute('aria-live', 'polite')
  let disposed = false
  let section: SettingsSection = 'environment'
  const panelFor = (value: SettingsSection) => panels.find(panel => panel.dataset.settingsPanel === value)
  const headingFor = (value: SettingsSection) => panelFor(value)?.querySelector<HTMLElement>('.settings-panel-heading')
  const selectSection = (value: SettingsSection, restoring = false) => {
    if (disposed || !panelFor(value)) return
    if (section === 'models' && value !== 'models') options.resetModelsView?.()
    blocked.hidden = true
    section = value
    for (const button of buttons) {
      if (button.dataset.settingsSection === section) {
        button.setAttribute('aria-current', 'page')
        if (dialog.open) button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      } else button.removeAttribute('aria-current')
    }
    for (const panel of panels) panel.hidden = panel.dataset.settingsPanel !== section
    content.scrollTop = 0
    // A fresh page already requested its initial inventory before restoring the dialog.
    if (section === 'environment' && dialog.open && instance && !restoring) options.refreshComputers()
    if (section === 'tools') options.refreshTools?.()
    if (section === 'archive') options.refreshArchive()
  }
  const showBlocked = () => {
    if (disposed) return
    blocked.textContent = '请先保存或放弃尚未保存的修改，等待进行中的操作完成后再切换 Agent 服务。'
    blocked.hidden = false
    const container = headingFor(section) ?? panelFor(section) ?? content
    container.append(blocked)
  }
  for (const button of buttons) button.addEventListener('click', () => {
    selectSection(button.dataset.settingsSection as SettingsSection)
  }, { signal: lifetime.signal })
  for (const button of shortcuts) {
    button.disabled = button.dataset.openSettings === 'units' && !instance
    button.addEventListener('click', () => {
      selectSection(button.dataset.openSettings as SettingsSection)
      buttons.find(item => item.dataset.settingsSection === section)?.focus()
    }, { signal: lifetime.signal })
  }
  computer.addEventListener('change', () => {
    if (!instance || !isComputerInventory(inventory)) return
    const next = inventory.environments.find(item => item.environmentId === computer.value && item.state === 'approved')
    if (next) temporary = !writeDefaultComputer(instance, next.environmentId)
    setComputers(inventory)
  }, { signal: lifetime.signal })
  dialog.addEventListener('close', () => {
    if (!dialog.open && section === 'models') options.resetModelsView?.()
  }, { signal: lifetime.signal })
  dialog.addEventListener('input', () => { blocked.hidden = true }, { signal: lifetime.signal })
  dialog.addEventListener('click', event => {
    if ((event.target as HTMLElement | null)?.closest?.('.settings-panel button')) blocked.hidden = true
  }, { signal: lifetime.signal })
  device.addEventListener('change', () => {
    const next = device.value
    device.value = selected
    if (disposed || !options.devices.some(item => item.id === next) || next === selected) return
    blocked.hidden = true
    if (!options.selectDevice(next)) showBlocked()
  }, { signal: lifetime.signal })
  const open = (value: SettingsSection = 'environment', restoring = false) => {
    if (disposed || !options.isActive()) return
    if (!dialog.open) {
      if (value === 'models') options.resetModelsView?.()
      dialog.showModal()
    }
    selectSection(value, restoring)
  }
  return {
    selectSection, open, showBlocked, setComputers,
    snapshot(): SettingsViewState { return { section, open: dialog.open, focusDevice: document.activeElement === device } },
    restore() {
      if (disposed || !options.initialState?.open || !options.isActive()) return
      open(options.initialState.section, true)
      if (options.initialState.focusDevice && section === 'environment' && !device.disabled) device.focus()
    },
    dispose() { disposed = true; lifetime.abort() },
  }
}
