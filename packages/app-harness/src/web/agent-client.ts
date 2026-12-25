import { splitScopedId } from './harness-client.js'
import type { HarnessClient, HarnessConnection } from './harness-client.js'
import { setupWorkspace } from './workspace-client.js'
import { createModelsCatalog, setupModelsSettings } from './models-client.js'
import { setupPromptSettings } from './prompt-client.js'
import { setupSkillsSettings } from './skills-client.js'
import { setupSessionDefaults } from './session-defaults-client.js'
import { setupToolsSettings } from './tools-client.js'
import { setupLocalComputerSettings, setupUnitsSettings } from './units-client.js'
import { messageFor } from './client-errors.js'
import type { AgentView, Api } from './client-types.js'
import { createPageRequests } from './page-lifecycle.js'
import type { MountedPage } from './page-lifecycle.js'
import { setupSettingsNavigation, setupWorkspaceService } from './settings-client.js'
import type { SettingsSection, SettingsViewState, SettingsService } from './settings-client.js'

export interface AgentMountedPage extends MountedPage {
  openSettings(): void
  settingsState(): SettingsViewState
  restoreSettings(): void
  showSettingsBlocked(): void
}
export function mountAgentPage(root: HTMLElement, api: HarnessClient, options: {
  selectedId?: string; layoutKey?: string; isActive(): boolean; connectionBlocked(): boolean; connectionBusy(): boolean;
  services: readonly SettingsService[]; settingsState?: SettingsViewState; selectDevice(id: string): boolean;
  agentChoices: Map<string, string>;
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

  const selected = options.services.find(item => item.connection?.id === options.selectedId)?.connection
  setupWorkspaceService(required('agent--workspace-service'), options.services, options.selectedId, id => {
    if (options.selectDevice(id)) return true
    if (settingsDialog.open) settings.showBlocked()
    return false
  }, lifetime.signal)
  function openSettings() {
    closeSidebar()
    if (options.connectionBlocked()) settings.open('connections')
    else if (canLeave()) settings.openHome()
  }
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
  let knownAgents: readonly AgentView[] = []
  const workspace = setupWorkspace(api, messageFor, projectId => {
    const instance = projectId && splitScopedId(projectId)?.instanceId
    return instance ? agentForInstance(knownAgents, instance, options.agentChoices) : ''
  }, models, { root, storageKey: options.layoutKey, selectedInstanceId: selected?.instanceId ?? null, route: options.route, isActive: options.isActive })

  // Static form markup is copied before any editor installs listeners or fills in secrets.
  const templates = ['general-settings', 'prompt-settings', 'models-settings', 'tools-settings', 'skills-settings'].map(name => {
    const panel = required('agent--' + name)
    return { panel, template: panel.cloneNode(true) as HTMLElement }
  })
  const localComputer = setupLocalComputerSettings(options.localApi, messageFor, required('agent--local-computer'))
  let editor: ReturnType<typeof mountServiceSettings> | undefined
  const retiring = new Set<Promise<void>>()
  function retireEditor() {
    if (!editor) return
    const exit = editor.dispose()
    retiring.add(exit)
    void exit.then(() => retiring.delete(exit), () => { /* Keep failed cleanup observable at page exit. */ })
    editor = undefined
    for (const { panel, template } of templates) panel.replaceChildren(...[...template.childNodes].map(node => node.cloneNode(true)))
  }
  function canLeave(): boolean {
    const blocked = editor?.blockedSection() ?? (!localComputer.canLeave() ? 'computer' : undefined)
    if (!blocked) return true
    closeSidebar()
    settings.open(blocked)
    return false
  }
  const settings = setupSettingsNavigation(root, {
    services: options.services, selectedId: options.selectedId, initialState: options.settingsState, isActive: options.isActive,
    connectionBusy: options.connectionBusy,
    canManage() {
      if (options.connectionBlocked()) { settings.open('connections'); return false }
      return canLeave()
    },
    manage(connection) {
      retireEditor()
      if (!connection) return
      editor = mountServiceSettings(required, api.forConnection(connection.id), connection, options.agentChoices,
        settings.setComputers, () => workspace.refreshControls())
      editor.receiveAgents(knownAgents)
    },
    openLocalComputer: localComputer.open,
    refreshArchive: () => workspace.refreshArchive(),
    refreshComputers: () => { void editor?.units.refresh() },
    showComputer: id => editor?.units.showComputer(required('agent--workstation-details'), id),
    resetModelsView: () => editor?.models.resetView(),
    refreshTools: () => editor?.tools.refresh(),
    refreshSkills: () => { void editor?.skills.refresh() },
  })
  settingsDialog.addEventListener('close', () => { void editor?.units.close(); void localComputer.close() }, { signal: lifetime.signal })
  const receiveAgents = (agents: readonly AgentView[]) => {
    if (closed) return
    knownAgents = agents
    editor?.receiveAgents(agents)
    workspace.refreshControls()
  }
  const unsubscribeAgents = api.subscribeList('/agents', values => receiveAgents(values as readonly AgentView[]))
  void api<readonly AgentView[]>('/agents').then(receiveAgents).catch(error => {
    if (closed) return
    const notice = required<HTMLElement>('agent--workspace-notice')
    notice.textContent = messageFor(error)
    notice.hidden = false
  })
  return {
    openSettings, settingsState: () => settings.snapshot(), restoreSettings: () => settings.restore(), showSettingsBlocked: () => settings.showBlocked(),
    setActive(active) {
      if (!active) settingsDialog.close()
      workspace.setActive(active)
    },
    canLeave,
    async dispose() {
      closed = true; lifetime.abort(); settings.dispose(); settingsDialog.close(); unsubscribeAgents(); models.dispose()
      await Promise.all([workspace.dispose(), editor?.dispose(), ...retiring, localComputer.dispose()])
      await api.dispose()
    },
  }
}

export function agentForInstance(agents: readonly AgentView[], instanceId: string, choices: ReadonlyMap<string, string>): string {
  const available = agents.filter(agent => splitScopedId(agent.id)?.instanceId === instanceId)
  return available.find(agent => agent.id === choices.get(instanceId))?.id ?? available[0]?.id ?? ''
}

function mountServiceSettings(
  required: <T extends HTMLElement>(id: string) => T, api: Api, connection: HarnessConnection,
  choices: Map<string, string>, setComputers: ReturnType<typeof setupSettingsNavigation>['setComputers'], changed: () => void,
) {
  const { instanceId } = connection
  const lifetime = new AbortController()
  const agentSelect = required<HTMLSelectElement>('agent--agent-select')
  const reads = createPageRequests(api)
  const catalog = createModelsCatalog(reads.api, messageFor)
  const defaults = setupSessionDefaults(api, messageFor, catalog, required('agent--session-defaults'), agentSelect)
  const tools = setupToolsSettings(api, messageFor, required('agent--tools-settings'), agentSelect, JSON.stringify(['agent', instanceId]))
  const models = setupModelsSettings(api, messageFor, catalog, required('agent--models-settings'))
  const prompts = setupPromptSettings(api, messageFor, required('agent--prompt-settings'), JSON.stringify(['agent', instanceId, 'prompts']))
  const skills = setupSkillsSettings(api, messageFor, required('agent--skills-settings'))
  const units = setupUnitsSettings(api, messageFor, required('agent--computer-access'), setComputers, required('agent--tool-catalog'))
  const syncAgent = () => {
    defaults.selectAgent(agentSelect.value)
    tools.selectAgent(agentSelect.value)
  }
  agentSelect.addEventListener('change', () => {
    if (splitScopedId(agentSelect.value)?.instanceId !== instanceId) return
    choices.set(instanceId, agentSelect.value)
    syncAgent(); changed()
  }, { signal: lifetime.signal })
  return {
    units, tools, models, skills,
    receiveAgents(agents: readonly AgentView[]) {
      const own = agents.filter(agent => splitScopedId(agent.id)?.instanceId === instanceId)
      agentSelect.replaceChildren(...own.map(agent => {
        const option = document.createElement('option')
        option.value = agent.id
        option.textContent = splitScopedId(agent.id)!.id
        return option
      }))
      agentSelect.disabled = !own.length
      agentSelect.value = agentForInstance(own, instanceId, choices)
      syncAgent()
    },
    blockedSection(): SettingsSection | undefined {
      if (!defaults.canLeave()) { syncAgent(); return 'general' }
      if (!tools.canLeave()) { syncAgent(); return 'tools' }
      if (!models.canLeave()) return 'models'
      if (!prompts.canLeave()) return 'prompts'
      if (!skills.canLeave()) return 'skills'
      if (!units.canLeave()) return 'workstation'
      return undefined
    },
    async dispose() {
      lifetime.abort(); catalog.dispose()
      await Promise.all([reads.dispose(), models.dispose(), prompts.dispose(), skills.dispose(), defaults.dispose(), tools.dispose(), units.dispose()])
    },
  }
}
