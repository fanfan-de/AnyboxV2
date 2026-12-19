import { splitScopedId } from './harness-client.js'
import type { HarnessClient } from './harness-client.js'
import { setupWorkspace } from './workspace-client.js'
import { createModelsCatalog, setupModelsSettings } from './models-client.js'
import { setupPromptSettings } from './prompt-client.js'
import { setupSkillsSettings } from './skills-client.js'
import { setupSessionDefaults } from './session-defaults-client.js'
import { setupToolsSettings } from './tools-client.js'
import { setupLocalComputerSettings, setupUnitsSettings } from './units-client.js'
import { messageFor } from './client-errors.js'
import type { AgentView, Api } from './client-types.js'
import type { MountedPage } from './page-lifecycle.js'
import { setupSettingsNavigation } from './settings-client.js'
import type { SettingsSection, SettingsViewState } from './settings-client.js'

export interface AgentMountedPage extends MountedPage {
  openSettings(): void
  settingsState(): SettingsViewState
  restoreSettings(): void
  showSettingsBlocked(): void
}
export function mountAgentPage(root: HTMLElement, api: HarnessClient, options: {
  selectedId?: string; selectedInstanceId?: string; layoutKey?: string; isActive(): boolean;
  devices: readonly { id: string; name: string }[]; settingsState?: SettingsViewState; selectDevice(id: string): boolean;
  localApi: Api;
  route: { read(): string; write(hash: string, push: boolean): void; subscribe(listener: () => void): () => void };
}): AgentMountedPage {
  let closed = false
  const lifetime = new AbortController()
function required<T extends HTMLElement>(id: string): T {
  const found = root.querySelector<T>(`#${id}`)
  if (!found) throw new Error(`missing element ${id}`)
  return found as T
}
const agentSelect = required<HTMLSelectElement>('agent--agent-select')
const settingsDialog = required<HTMLDialogElement>('agent--settings-dialog')
const openSettingsButton = required<HTMLButtonElement>('agent--open-settings')
const closeSettingsButton = required<HTMLButtonElement>('agent--close-settings')
const sidebar = required<HTMLElement>('agent--workspace-sidebar')
const sidebarToggle = required<HTMLButtonElement>('agent--toggle-sidebar')
function closeSidebar(): void { workspace.closeSidebar() }
sidebar.addEventListener('click', event => {
  const action = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('.session-open, [data-create-project-session], #agent--add-project') : null
  // Release a drawer's focus trap before the project selector opens its modal.
  if (action?.id === 'agent--add-project' && !action.disabled) { closeSidebar(); return }
  // Creating a project session disables its button synchronously; inspect it before its handler runs.
  if (action && !action.disabled) queueMicrotask(closeSidebar)
}, { capture: true, signal: lifetime.signal })

const selected = options.selectedId === undefined ? api.connections[0] : api.connections.find(item => item.id === options.selectedId)
function openSettings() { closeSidebar(); settings.open() }
openSettingsButton.addEventListener('click', openSettings, { signal: lifetime.signal })
closeSettingsButton.addEventListener('click', () => { settingsDialog.close() })
settingsDialog.addEventListener('close', () => {
  const focus = document.activeElement
  const needsFallback = focus === document.body || focus === openSettingsButton || settingsDialog.contains(focus)
  if (!closed && needsFallback && options.isActive?.() !== false && !root.querySelector('dialog[open]') && !openSettingsButton.getClientRects().length) sidebarToggle.focus()
})

const models = createModelsCatalog(api, messageFor)
void models.refresh()
settingsDialog.addEventListener('close', () => { void models.refresh() })
const hostApi = selected ? api.forConnection(selected.id) : undefined
const hostModels = hostApi ? createModelsCatalog(hostApi, messageFor) : undefined
const sessionDefaults = hostApi && hostModels ? setupSessionDefaults(hostApi, messageFor, hostModels, required('agent--session-defaults'), agentSelect) : undefined
const toolsSettings = hostApi && selected ? setupToolsSettings(hostApi, messageFor, required('agent--tools-settings'), agentSelect, JSON.stringify(['agent', selected.instanceId])) : undefined
const modelsSettings = hostApi && hostModels && selected ? setupModelsSettings(hostApi, messageFor, hostModels, required('agent--models-settings')) : undefined
const promptSettings = hostApi && selected ? setupPromptSettings(hostApi, messageFor, required('agent--prompt-settings'), JSON.stringify(['agent', selected.instanceId, 'prompts'])) : undefined
const skillsSettings = hostApi && setupSkillsSettings(hostApi, messageFor, required('agent--skills-settings'))
function revealSettings(section: SettingsSection): void {
  closeSidebar(); settings.open(section)
}
function canLeave(): boolean {
  if (sessionDefaults && !sessionDefaults.canLeave()) { revealSettings('general'); return false }
  if (toolsSettings && !toolsSettings.canLeave()) { revealSettings('tools'); return false }
  if (modelsSettings && !modelsSettings.canLeave()) { revealSettings('models'); return false }
  if (promptSettings && !promptSettings.canLeave()) { revealSettings('prompts'); return false }
  if (skillsSettings && !skillsSettings.canLeave()) { revealSettings('skills'); return false }
  if (!localComputer.canLeave()) { revealSettings('computer'); return false }
  if (!unitsSettings.canLeave()) { revealSettings('units'); return false }
  return true
}
let knownAgents: readonly AgentView[] = []
const workspace = setupWorkspace(api, messageFor, projectId => {
  const instance = projectId && splitScopedId(projectId)?.instanceId
  const candidates = knownAgents.filter(agent => splitScopedId(agent.id)?.instanceId === instance)
  return candidates.find(agent => splitScopedId(agent.id)?.id === splitScopedId(agentSelect.value)?.id)?.id ?? candidates[0]?.id ?? ''
}, models, { root, storageKey: options.layoutKey, selectedInstanceId: options.selectedInstanceId ?? selected?.instanceId, route: options.route, isActive: options.isActive })
const settings = setupSettingsNavigation(root, {
  devices: options.devices, selectedId: options.selectedId, activeInstanceId: selected?.instanceId,
  initialState: options.settingsState, isActive: options.isActive, selectDevice: options.selectDevice,
  refreshArchive: () => workspace.refreshArchive(),
  refreshComputers: () => { void unitsSettings.refresh() },
  showComputer: id => unitsSettings.showComputer(required('agent--workstation-details'), id),
  resetModelsView: () => modelsSettings?.resetView(),
  refreshTools: () => toolsSettings?.refresh(),
  refreshSkills: () => { void skillsSettings?.refresh() },
})
const unitsSettings = setupUnitsSettings(hostApi, messageFor, required('agent--units-settings'), settings.setComputers)
const localComputer = setupLocalComputerSettings(options.localApi, messageFor, required('agent--local-computer'))
settingsDialog.addEventListener('close', () => { void unitsSettings.close(); void localComputer.close() }, { signal: lifetime.signal })
const receiveAgents = (agents: readonly AgentView[]) => {
  if (closed) return
  knownAgents = agents
  const previous = agentSelect.value
  const own = agents.filter(agent => splitScopedId(agent.id)?.instanceId === selected?.instanceId)
  agentSelect.replaceChildren(...own.map(agent => {
    const option = document.createElement('option')
    option.value = agent.id
    option.textContent = `${agent.harnessName ?? ''} · ${splitScopedId(agent.id)?.id ?? agent.id}`
    return option
  }))
  if (own.some(agent => agent.id === previous)) agentSelect.value = previous
  agentSelect.disabled = own.length === 0
  sessionDefaults?.selectAgent(agentSelect.value)
  toolsSettings?.selectAgent(agentSelect.value)
  workspace.refreshControls()
}
const unsubscribeAgents = api.subscribeList('/agents', values => receiveAgents(values as readonly AgentView[]))
void api<readonly AgentView[]>('/agents').then(receiveAgents).catch(error => {
  if (closed) return
  const notice = required<HTMLElement>('agent--workspace-notice')
  notice.textContent = messageFor(error)
  notice.hidden = false
})
agentSelect.addEventListener('change', () => { sessionDefaults?.selectAgent(agentSelect.value); toolsSettings?.selectAgent(agentSelect.value); workspace.refreshControls() }, { signal: lifetime.signal })
return {
  openSettings, settingsState: () => settings.snapshot(), restoreSettings: () => settings.restore(), showSettingsBlocked: () => settings.showBlocked(),
  setActive(active) {
    if (!active) settingsDialog.close()
    workspace.setActive(active)
  },
  canLeave,
  async dispose() {
    closed = true; lifetime.abort(); settings.dispose(); settingsDialog.close(); unsubscribeAgents(); const workspaceExit = workspace.dispose(); models.dispose(); hostModels?.dispose()
    await Promise.all([workspaceExit, modelsSettings?.dispose(), promptSettings?.dispose(), skillsSettings?.dispose(), sessionDefaults?.dispose(), toolsSettings?.dispose(), unitsSettings.dispose(), localComputer.dispose()])
    await api.dispose()
  },
}
}
