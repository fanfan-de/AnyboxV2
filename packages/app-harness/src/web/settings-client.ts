import type { ComputerEnvironments } from '../core/computer/environments.js'
import { environmentLabel, isComputerInventory, readDefaultComputer, writeDefaultComputer } from './project-directory-client.js'

const scope = {
  archive: undefined,
  connections: 'client', computer: 'client',
  general: 'service', models: 'service', prompts: 'service', skills: 'service', tools: 'service', units: 'service', unavailable: 'service',
  workstation: 'workstation',
} as const
export type SettingsSection = keyof typeof scope
export interface SettingsViewState { section: SettingsSection; open: boolean; focusDevice: boolean }

function option(value: string, label: string) {
  const item = document.createElement('option')
  item.value = value; item.textContent = label
  return item
}

/** The active service belongs to the workspace. Inspecting a computer is local to this dialog. */
export function setupSettingsNavigation(root: HTMLElement, options: {
  devices: readonly { id: string; name: string }[]
  selectedId?: string
  activeInstanceId?: string
  initialState?: SettingsViewState
  isActive(): boolean
  selectDevice(id: string): boolean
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
  const device = required<HTMLSelectElement>('settings-device')
  const computer = required<HTMLSelectElement>('settings-computer')
  const makeDefault = required<HTMLButtonElement>('set-default-computer')
  const computerHint = required('computer-hint')
  const computerStatus = required('computer-status')
  const title = required('workstation-title')
  const modules = [...dialog.querySelectorAll<HTMLButtonElement>('[data-settings-module]')]
  const groups = [...dialog.querySelectorAll<HTMLElement>('[data-settings-group]')]
  const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('[data-settings-section]')]
  const panels = [...dialog.querySelectorAll<HTMLElement>('[data-settings-panel]')]
  const selected = options.selectedId ?? options.devices[0]?.id ?? ''
  const instance = options.activeInstanceId
  const start = instance ? 'general' : 'connections'
  let section: SettingsSection = start
  const lastPage = new Map<string, SettingsSection>()
  let switching = false
  let inspected: string | undefined
  let inventory: ComputerEnvironments | undefined
  let readError: string | undefined
  let temporary = false

  device.replaceChildren(...options.devices.map(item => option(item.id, item.name)))
  if (!options.devices.length) device.append(option('', '未连接'))
  device.value = selected
  device.disabled = options.devices.length < 2
  required('service-hint').textContent = selected
    ? '所选服务尚未启动或无法连接。请检查服务连接并启动 Agent。'
    : '请先在客户端添加 Agent 服务连接。'

  function renderComputers() {
    const computers = inventory?.environments.filter(item => item.state === 'approved') ?? []
    const defaultId = instance ? readDefaultComputer(instance) ?? inventory?.defaultEnvironmentId : undefined
    const preferred = computers.find(item => item.environmentId === defaultId)
    const current = computers.find(item => item.environmentId === (inspected ?? defaultId))
    const placeholder = !instance ? '请先连接服务' : readError ? '读取失败' : !inventory ? '正在读取…' : '请选择电脑'
    const items = computers.map(item => option(item.environmentId, environmentLabel(item) + (item.connectionState === 'offline' ? ' · 离线' : '')))
    if (!current) {
      const empty = option('', placeholder)
      empty.disabled = true; items.unshift(empty)
    }
    computer.replaceChildren(...items)
    computer.value = current?.environmentId ?? ''
    computer.title = current ? environmentLabel(current) : placeholder
    computer.disabled = items.length < 2
    if (section !== 'workstation') return

    options.showComputer(current?.environmentId)
    title.textContent = current ? environmentLabel(current) : '工作电脑'
    makeDefault.hidden = !current || current === preferred
    computerHint.textContent = preferred
      ? (current === preferred ? '这台电脑是新建项目的默认工作电脑。' : `新建项目默认使用「${environmentLabel(preferred)}」。`) + '已有项目和会话保持原工作区。'
      : inventory ? '原默认电脑已不可用，请选择工作电脑并设为默认。' : readError ? '' : '正在读取工作电脑…'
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
  const selectSection = (value: SettingsSection, browsing = false) => {
    if (lifetime.signal.aborted || !(value in scope)) return
    if (!instance && (scope[value] === 'service' || value === 'workstation')) value = 'unavailable'
    else if (instance && value === 'unavailable') value = 'general'
    if (section === 'models' && value !== section) options.resetModelsView?.()
    const leavingComputer = section === 'workstation' && value !== section
    blocked.hidden = true
    section = value
    const owner = scope[section]
    if (owner) lastPage.set(owner, section)
    if (!browsing) closeMenu()
    context.textContent = owner === 'service' ? options.devices.find(item => item.id === selected)?.name ?? '未连接'
      : owner === 'client' ? '客户端' : owner === 'workstation' ? '工作电脑' : '全部服务'
    for (const button of modules) button.setAttribute('aria-expanded', String(button.dataset.settingsModule === owner))
    for (const group of groups) group.hidden = group.dataset.settingsGroup !== owner
    for (const button of buttons) {
      if (button.dataset.settingsSection === section) {
        button.setAttribute('aria-current', 'page')
        if (dialog.open) button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      } else button.removeAttribute('aria-current')
    }
    for (const panel of panels) panel.hidden = panel.dataset.settingsPanel !== section
    content.scrollTop = 0
    if (leavingComputer) {
      inspected = undefined
      options.showComputer()
    }
    if (leavingComputer || section === 'workstation') renderComputers()
    if (section === 'tools') options.refreshTools?.()
    if (section === 'skills') options.refreshSkills?.()
    if (section === 'archive') options.refreshArchive()
  }
  for (const button of modules) {
    const module = button.dataset.settingsModule!
    button.disabled = module === 'workstation' && !instance
    button.addEventListener('click', () => {
      if (scope[section] === module) return
      const first = module === 'client' ? 'connections' : module === 'service' ? 'general' : 'workstation'
      selectSection(lastPage.get(module) ?? first, true)
    }, listener)
  }
  for (const button of buttons) {
    const page = button.dataset.settingsSection as SettingsSection
    if (scope[page] === 'service') button.hidden = page === 'unavailable' ? !!instance : !instance
    button.addEventListener('click', () => selectSection(page), listener)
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
    focusNavigation(modules.find(button => button.dataset.settingsModule === 'workstation'))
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
  device.addEventListener('change', () => {
    const next = device.value
    device.value = selected
    if (!options.devices.some(item => item.id === next) || next === selected) return
    // Capture the new module only for an accepted workspace rebuild. Guards may reveal a different form.
    switching = true
    try { if (!options.selectDevice(next)) showBlocked() }
    finally { switching = false }
  }, listener)
  const open = (value: SettingsSection = start, restoring = false) => {
    if (lifetime.signal.aborted || !options.isActive()) return
    if (!dialog.open) {
      lastPage.clear()
      menu.setAttribute('aria-expanded', 'false')
      if (value === 'models') options.resetModelsView?.()
      dialog.showModal()
      if (instance && !restoring) options.refreshComputers()
    }
    selectSection(value)
  }
  return {
    selectSection, open, showBlocked, setComputers,
    snapshot(): SettingsViewState {
      const target = switching && scope[section] !== 'service' ? 'general' : section
      return { section: target, open: dialog.open, focusDevice: document.activeElement === device }
    },
    restore() {
      if (lifetime.signal.aborted || !options.initialState?.open || !options.isActive()) return
      open(options.initialState.section, true)
      if (options.initialState.focusDevice && !device.disabled) focusNavigation(device)
    },
    dispose() { lifetime.abort() },
  }
}
