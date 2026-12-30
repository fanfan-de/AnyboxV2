import type { EnvironmentInventoryTarget } from '@anybox/execution-environments/management'
import type { Api } from './client-types.js'
import type { UnitAttachment, UnitScope } from '../core/unit/domain.js'
import type { ComputerEnvironment, ComputerEnvironments } from '../core/computer/environments.js'
import { renderComputerDetails, renderEnvironmentDevice, renderEnvironmentTarget } from './environment-inventory-view.js'
import { createPageRequests } from './page-lifecycle.js'
import { formatToolIdList, invalidToolIdList, parseToolIdList } from './vendor/environment-settings.js'
import type { LocalComputerWorkerStatus } from '../core/computer/worker-port.js'

/** Computer attachments and tool inventory of the Agent service being edited. */
export interface UnitsSettingsView {
  canLeave(): boolean
  refresh(): Promise<void>
  showComputer(panel: HTMLElement, environmentId?: string): void
  issue(input: { readonly projects: readonly string[]; readonly tools: readonly string[] }): Promise<string>
  revoke(attachmentId: string): Promise<void>
  readonly snapshot: () => { readonly attachments: readonly UnitAttachment[]; readonly notice: string; readonly code: string }
  close(): Promise<void>
  dispose(): Promise<void>
}
/** Newline- or comma-separated absolute paths; empty means every project. */
export function parseGrantList(value: string): readonly string[] {
  return Object.freeze([...new Set(value.split(/[\n,]/).map(item => item.trim()).filter(Boolean))])
}
export function computerScope(projects: readonly string[], tools: readonly string[]): UnitScope {
  return { kind: 'computer', projects: projects.length ? projects : 'all', tools: tools.length ? tools : 'all' }
}
/** A worker attachment as the device's own worker reports it, with the dial-out connection state. */
export interface LocalAttachmentView {
  readonly attachmentId: string; readonly harnessUrl: string; readonly instanceId: string; readonly state: 'approved' | 'revoked'
  readonly ceiling: Extract<UnitScope, { kind: 'computer' }>; readonly connection: 'connected' | 'connecting' | 'offline' | 'instance-mismatch' | 'revoked'; readonly lastError: string | null
}
const connectionLabels: Record<LocalAttachmentView['connection'], string> = { connected: '已连接', connecting: '正在连接', offline: '离线', 'instance-mismatch': '对方实例已改变', revoked: '已撤销' }
export function describeLocalAttachment(attachment: LocalAttachmentView): string {
  return `${attachment.harnessUrl} · ${connectionLabels[attachment.connection]}${attachment.lastError ? `（${attachment.lastError}）` : ''} · 目录 ${attachment.ceiling.projects === 'all' ? '不限' : attachment.ceiling.projects.join('、')} · 工具 ${attachment.ceiling.tools === 'all' ? '不限' : attachment.ceiling.tools.join('、')}`
}
export interface LocalAttachmentsView {
  canLeave(): boolean
  clearCodeAndWait(): Promise<void>
  hasDraft(): boolean
  refresh(): Promise<void>
  start(): Promise<void>
  stopIfIdle(): Promise<void>
  attach(input: { readonly harnessUrl: string; readonly code: string; readonly projects: readonly string[]; readonly tools: readonly string[] }): Promise<LocalAttachmentView>
  permissions(attachmentId: string, input: { readonly projects: 'all' | readonly string[]; readonly tools: 'all' | readonly string[] }): Promise<void>
  revoke(attachmentId: string): Promise<void>
  readonly snapshot: () => { readonly attachments: readonly LocalAttachmentView[]; readonly notice: string }
  dispose(): Promise<void>
}
/** Local client management, independent of every saved harness server connection. */
export function setupLocalAttachments(source: Api, messageFor: (error: unknown) => string, section: HTMLElement, deviceName: string): LocalAttachmentsView {
  const requests = createPageRequests(source), api = requests.api
  let attachments: readonly LocalAttachmentView[] = [], notice = '', disposed = false, busy = false, running = false, supported = true, unavailable = false, restartRequired = false
  let bootId: string | undefined
  let disposal: Promise<void> | undefined
  let operation: Promise<unknown> | undefined
  section.replaceChildren()
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag)
    if (text !== undefined) node.textContent = text
    if (className) node.className = className
    return node
  }
  const title = el('h5', `${deviceName} · Computer worker`)
  const workerStatus = el('span', '正在读取状态…', 'execution-environment-status')
  const startButton = el('button', '启动 Computer worker', 'secondary-button'), refreshButton = el('button', '刷新状态', 'secondary-button')
  const stopButton = el('button', '空闲时停止', 'secondary-button')
  stopButton.title = '停止本机 Computer 并断开与其他设备的连接。有任务时会拒绝停止。'
  stopButton.type = 'button'; stopButton.hidden = true
  workerStatus.setAttribute('role', 'status'); startButton.type = refreshButton.type = 'button'; startButton.disabled = true
  const header = el('div', undefined, 'execution-environment-toolbar')
  const workerHeading = el('div', undefined, 'execution-environment-row-heading'); workerHeading.append(title, workerStatus)
  const list = el('div', undefined, 'units-list'), status = el('p', undefined, 'notice'); status.hidden = true
  const connection = el('details', undefined, 'execution-environment-disclosure'); connection.hidden = true
  const form = el('form', undefined, 'execution-environment-form')
  const urlLabel = el('label', '目标 Agent 服务地址（HTTPS）'), urlInput = el('input'); urlInput.type = 'url'; urlInput.required = true; urlLabel.append(urlInput)
  const codeLabel = el('label', '附着码'), codeInput = el('input'); codeInput.type = 'password'; codeInput.required = true; codeInput.autocomplete = 'off'; codeLabel.append(codeInput)
  const projectsLabel = el('label', '允许对方使用的项目目录（每行一个绝对路径，留空表示不限）'), projectsInput = el('textarea'); projectsInput.rows = 3; projectsLabel.append(projectsInput)
  const toolsLabel = el('label', '允许对方使用的工具契约 ID（逗号分隔，含逗号的 ID 用英文双引号括起，留空表示不限）'), toolsInput = el('input'); toolsInput.type = 'text'; toolsLabel.append(toolsInput)
  const attachButton = el('button', '附着', 'primary-button'); attachButton.type = 'submit'
  const cancelAttachment = el('button', '取消', 'secondary-button'); cancelAttachment.type = 'button'
  const attachmentActions = el('div', undefined, 'settings-actions'); attachmentActions.append(cancelAttachment, attachButton)
  form.append(el('p', '在目标 Agent 服务的「工作电脑」中展开「接入另一台电脑」，生成附着码后，在这里填写服务地址和附着码。', 'settings-hint'), urlLabel, codeLabel, projectsLabel, toolsLabel, attachmentActions)
  connection.append(el('summary', '连接到其他 Agent 服务'), form)
  const controls = el('div', undefined, 'settings-actions'); controls.append(startButton, stopButton, refreshButton)
  header.append(workerHeading, controls)
  section.append(header, status, connection, list)
  const setNotice = (message: string) => { notice = message; status.textContent = message; status.hidden = !message }
  const hasAttachmentDraft = () => !!(urlInput.value || codeInput.value || projectsInput.value || toolsInput.value)
  const resetAttachment = () => {
    urlInput.value = codeInput.value = projectsInput.value = toolsInput.value = ''
    connection.open = false; connection.hidden = !running || restartRequired
  }
  let permissionEditor: { changed(): boolean; close(): void } | undefined
  let statusRead: AbortController | undefined
  const protectPermissions = () => {
    if (!permissionEditor?.changed()) return false
    setNotice('请先保存或取消权限修改。')
    return true
  }
  const render = () => {
    if (disposed || permissionEditor?.changed()) return
    permissionEditor = undefined
    list.hidden = !running && !attachments.length
    list.replaceChildren(...attachments.map(attachment => {
      const row = el('section', undefined, 'settings-card unit-row'); row.dataset.attachmentId = attachment.attachmentId
      const heading = el('div', undefined, 'execution-environment-row-heading')
      const badge = el('span', connectionLabels[attachment.connection], 'execution-environment-status'); badge.dataset.state = attachment.connection
      heading.append(el('strong', attachment.harnessUrl), badge)
      const details = el('details', undefined, 'execution-environment-disclosure')
      details.append(el('summary', '身份与权限'), el('p', attachment.attachmentId), el('p', describeLocalAttachment(attachment)))
      row.append(heading, details)
      if (attachment.state === 'approved') {
        const edit = el('button', '配置权限', 'secondary-button'); edit.type = 'button'
        edit.addEventListener('click', () => {
          if (busy || protectPermissions()) return
          permissionEditor?.close()
          const editor = el('form', undefined, 'execution-environment-form'), projectLabel = el('label', '项目目录（每行一个，留空表示不允许）'), projects = el('textarea')
          projects.rows = 3; projects.value = attachment.ceiling.projects === 'all' ? '' : attachment.ceiling.projects.join('\n'); projectLabel.append(projects)
          const allProjectsLabel = el('label', '不限项目目录', 'computer-grant-toggle'), allProjects = el('input'); allProjects.type = 'checkbox'; allProjects.checked = attachment.ceiling.projects === 'all'; allProjectsLabel.append(allProjects)
          const toolLabel = el('label', '工具契约 ID（逗号分隔，含逗号的 ID 用英文双引号括起，留空表示不允许）'), tools = el('input')
          tools.value = attachment.ceiling.tools === 'all' ? '' : formatToolIdList(attachment.ceiling.tools); toolLabel.append(tools)
          const allToolsLabel = el('label', '不限工具', 'computer-grant-toggle'), allTools = el('input'); allTools.type = 'checkbox'; allTools.checked = attachment.ceiling.tools === 'all'; allToolsLabel.append(allTools)
          const originalProjects = projects.value, originalTools = tools.value
          permissionEditor = {
            changed: () => projects.value !== originalProjects || tools.value !== originalTools
              || allProjects.checked !== (attachment.ceiling.projects === 'all') || allTools.checked !== (attachment.ceiling.tools === 'all'),
            close: () => row.replaceChildren(heading, details, actions),
          }
          projects.disabled = allProjects.checked; tools.disabled = allTools.checked
          allProjects.addEventListener('change', () => { projects.disabled = allProjects.checked }); allTools.addEventListener('change', () => { tools.disabled = allTools.checked })
          const save = el('button', '保存权限并停止当前执行', 'primary-button'); save.type = 'submit'
          const cancel = el('button', '取消', 'secondary-button'); cancel.type = 'button'
          cancel.addEventListener('click', () => {
            if (busy) return
            permissionEditor = undefined; setNotice(''); render()
          })
          editor.append(allProjectsLabel, projectLabel, allToolsLabel, toolLabel, el('p', '保存后会取消并等待该附着的当前工具执行退出。新请求使用新的权限上限。', 'settings-hint'), save, cancel)
          editor.addEventListener('submit', event => {
            event.preventDefault()
            const allowed = allTools.checked ? 'all' : parseToolIdList(tools.value)
            if (!allowed) return setNotice(invalidToolIdList)
            if (busy) return
            editor.inert = true
            void view.permissions(attachment.attachmentId, { projects: allProjects.checked ? 'all' : parseGrantList(projects.value), tools: allowed })
              .catch(() => { editor.inert = false })
          })
          row.replaceChildren(el('strong', attachment.harnessUrl), editor)
        })
        const revoke = el('button', '撤销附着', 'secondary-button'); revoke.type = 'button'
        revoke.addEventListener('click', () => { if (!protectPermissions()) void view.revoke(attachment.attachmentId).catch(() => {}) })
        const actions = el('div', undefined, 'settings-actions'); actions.append(edit, revoke); row.append(actions)
      }
      return row
    }))
    if (running && !attachments.length) list.append(el('p', '尚未连接到其他 Agent 服务。', 'settings-hint'))
  }
  const guarded = async <T>(work: () => Promise<T>): Promise<T> => {
    if (busy) throw Object.assign(new Error('busy'), { status: 409, code: 'product-busy' })
    if (disposed) throw new Error('view-disposed')
    busy = true; form.inert = true; attachButton.disabled = startButton.disabled = stopButton.disabled = refreshButton.disabled = true
    try {
      const task = work()
      operation = task
      return await task
    } catch (error) { setNotice(messageFor(error)); throw error }
    finally {
      busy = false; operation = undefined; form.inert = false
      attachButton.disabled = !running || restartRequired; startButton.disabled = running || !supported || unavailable; stopButton.disabled = !bootId; refreshButton.disabled = false
    }
  }
  const view: LocalAttachmentsView = {
    canLeave() {
      if (hasAttachmentDraft()) connection.open = true
      return !busy && !requests.writing && !view.hasDraft()
    },
    async clearCodeAndWait() {
      codeInput.value = ''
      if (operation) await Promise.allSettled([operation])
    },
    hasDraft: () => hasAttachmentDraft() || !!permissionEditor?.changed(),
    async refresh() {
      if (disposed) return
      statusRead?.abort()
      statusRead = new AbortController()
      const { signal } = statusRead
      try {
        const value = await api<Omit<LocalComputerWorkerStatus, 'attachments'> & { attachments: readonly LocalAttachmentView[] }>('/computer/status', undefined, signal)
        if (disposed || signal.aborted) return
        restartRequired = value.state === 'restart-required'
        running = value.state === 'running' || restartRequired; supported = value.supported; unavailable = value.state === 'unavailable'; attachments = value.attachments
        workerStatus.textContent = restartRequired ? '需要重启' : !supported ? '当前平台不支持' : running ? '运行中' : unavailable ? '无法连接' : '尚未启动'
        workerStatus.dataset.state = value.state
        workerStatus.title = value.workerId ?? ''
        bootId = running ? value.bootId : undefined
        stopButton.hidden = !bootId; stopButton.disabled = busy || !bootId
        startButton.hidden = running; startButton.disabled = busy || !supported || value.state === 'unavailable'
        if (!running || restartRequired) codeInput.value = ''
        connection.hidden = (!running || restartRequired) && !hasAttachmentDraft()
        if (connection.hidden) connection.open = false
        attachButton.disabled = !running || restartRequired || busy
        setNotice(restartRequired ? 'Computer worker 的版本或运行条件已变化，已暂停新工具调用。请在任务退出后停止并重新启动 worker。'
          : unavailable ? '无法连接本机 worker，请检查进程状态后刷新。' : '')
      }
      catch (error) {
        if (disposed || signal.aborted) return
        setNotice(messageFor(error))
      }
      render()
    },
    start: () => guarded(async () => { await api('/computer/start', {}); await view.refresh() }),
    stopIfIdle: () => guarded(async () => {
      if (!bootId) return
      if (view.hasDraft()) {
        setNotice('请先保存或取消正在编辑的附着和权限。')
        return
      }
      await api('/computer/stop', { expectedBootId: bootId })
      await view.refresh()
    }),
    attach: input => guarded(async () => {
      codeInput.value = ''
      const attached = await api<LocalAttachmentView>('/computer/attachments', { harnessUrl: input.harnessUrl, code: input.code, ceiling: computerScope(input.projects, input.tools) })
      resetAttachment()
      await view.refresh()
      return attached
    }),
    permissions: (attachmentId, input) => guarded(async () => {
      await api(`/computer/attachments/${encodeURIComponent(attachmentId)}/permissions`, { ceiling: { kind: 'computer', ...input } })
      permissionEditor = undefined
      await view.refresh()
    }),
    revoke: attachmentId => guarded(async () => { await api(`/computer/attachments/${encodeURIComponent(attachmentId)}/revoke`, {}); await view.refresh() }),
    snapshot: () => ({ attachments, notice }),
    dispose() {
      if (disposal) return disposal
      disposed = true; codeInput.value = ''; section.replaceChildren()
      return disposal = requests.dispose()
    },
  }
  startButton.addEventListener('click', () => { void view.start().catch(() => {}) })
  stopButton.addEventListener('click', () => { void view.stopIfIdle().catch(() => {}) })
  refreshButton.addEventListener('click', () => { if (!busy && !protectPermissions()) void view.refresh() })
  cancelAttachment.addEventListener('click', () => { if (!busy) { resetAttachment(); setNotice('') } })
  connection.addEventListener('toggle', () => { if (!connection.open) codeInput.value = '' })
  form.addEventListener('submit', event => {
    event.preventDefault()
    if (busy || protectPermissions()) return
    const code = codeInput.value.trim()
    codeInput.value = ''
    const tools = parseToolIdList(toolsInput.value)
    if (!tools) return setNotice(invalidToolIdList)
    void view.attach({ harnessUrl: urlInput.value.trim(), code, projects: parseGrantList(projectsInput.value), tools }).catch(() => {})
  })
  void view.refresh()
  return view
}

/** The local worker panel opens on demand and its submitted writes survive closing the settings dialog. */
export function setupLocalComputerSettings(source: Api, messageFor: (error: unknown) => string, section: HTMLElement) {
  let view: LocalAttachmentsView | undefined, exit: Promise<void> | undefined
  let requested = false, disposed = false
  const open = () => {
    if (disposed) return
    requested = true
    if (!view && !exit) view = setupLocalAttachments(source, messageFor, section, '本机')
  }
  const close = () => {
    requested = false
    if (!view) return exit ?? Promise.resolve()
    const settled = view.clearCodeAndWait()
    if (!disposed && view.hasDraft()) return settled
    const previous = view; view = undefined
    return exit = previous.dispose().finally(() => {
      exit = undefined
      if (requested) open()
    })
  }
  return {
    open, close, canLeave: () => !exit && (view?.canLeave() ?? true),
    dispose() { disposed = true; return close() },
  }
}

export function setupUnitsSettings(source: Api, messageFor: (error: unknown) => string, panel: HTMLElement,
  onComputers: ((value: ComputerEnvironments | undefined, error?: string) => void) | undefined, catalogRoot: HTMLElement): UnitsSettingsView {
  const requests = createPageRequests(source), api = requests.api
  let attachments: readonly UnitAttachment[] = [], environments: readonly ComputerEnvironment[] = [], notice = '', code = '', disposed = false, busy = false
  let devicesRead: AbortController | undefined, catalogRead: AbortController | undefined
  let issueEpoch = 0
  let inspected: { panel: HTMLElement; environmentId: string } | undefined
  let detailStatus = ''
  let disposal: Promise<void> | undefined
  panel.replaceChildren(); catalogRoot.replaceChildren()
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag)
    if (text !== undefined) node.textContent = text
    if (className) node.className = className
    return node
  }
  const computerSection = el('section', undefined, 'execution-environment-section')
  const catalogButton = el('button', '刷新', 'secondary-button'); catalogButton.type = 'button'
  catalogButton.setAttribute('aria-label', '刷新工具来源')
  computerSection.append(el('h4', '电脑接入'))
  const list = el('div', undefined, 'units-list'), status = el('p', undefined, 'notice'); status.hidden = true
  const issueDetails = el('details', undefined, 'execution-environment-disclosure')
  const form = el('form', undefined, 'execution-environment-form')
  const projectsLabel = el('label', '允许的项目目录（每行一个绝对路径，留空表示不限）'), projectsInput = el('textarea'); projectsInput.rows = 3; projectsLabel.append(projectsInput)
  const toolsLabel = el('label', '允许的工具契约 ID（逗号分隔，含逗号的 ID 用英文双引号括起，留空表示不限）'), toolsInput = el('input'); toolsInput.type = 'text'; toolsLabel.append(toolsInput)
  const issueButton = el('button', '生成附着码', 'primary-button'); issueButton.type = 'submit'
  const once = el('p', undefined, 'token-once'); once.hidden = true
  const cancelIssue = el('button', '取消', 'secondary-button'); cancelIssue.type = 'button'
  const issueActions = el('div', undefined, 'settings-actions'); issueActions.append(cancelIssue, issueButton)
  form.append(el('p', '在另一台电脑的「这台电脑」→「本机工具服务」中展开「连接到其他 Agent 服务」，填入当前 Agent 服务的地址和附着码。', 'settings-hint'), projectsLabel, toolsLabel, issueActions)
  issueDetails.append(el('summary', '接入另一台电脑'), form, once)
  computerSection.append(status, list, issueDetails)
  panel.append(computerSection)
  const catalog = el('div', undefined, 'units-list')
  const catalogSection = el('section', undefined, 'execution-environment-section')
  const catalogHeading = el('div', undefined, 'execution-environment-toolbar')
  catalogHeading.append(el('p', '在「Agent 工具」中更改授权和使用偏好。', 'settings-hint'), catalogButton)
  catalogSection.append(catalogHeading, catalog)
  catalogRoot.append(catalogSection)
  const clearIssuedCode = () => { issueEpoch++; code = ''; once.textContent = ''; once.hidden = true }
  // Keep the submitted scope visible. Clearing the inputs would silently broaden a second code to “all”.
  let issuedProjects = '', issuedTools = ''
  const hasDraft = () => projectsInput.value !== issuedProjects || toolsInput.value !== issuedTools
  const setNotice = (message: string) => { notice = message; status.textContent = message; status.hidden = !message }
  const renderInspected = () => {
    if (!inspected) return
    const { panel, environmentId } = inspected
    const computer = environments.find(item => item.environmentId === environmentId)
    const attachment = attachments.find(item => item.attachmentId === environmentId)
    if (detailStatus) panel.replaceChildren(el('p', detailStatus))
    else if (computer?.state !== 'approved' || (attachment && (attachment.state !== 'approved' || attachment.unitId !== computer.unitId))) {
      panel.replaceChildren(el('p', '这台工作电脑已不可用，请重新选择。'))
    } else panel.replaceChildren(renderComputerDetails(computer, attachment, 'selected'))
  }
  const renderDevices = () => {
    const expandedDevices = new Set(Array.from(list.children)
      .filter((row): row is HTMLDetailsElement => (row as HTMLDetailsElement).open)
      .map(row => row.dataset.attachmentId))
    list.replaceChildren(...environments.map(environment => {
      const attachment = attachments.find(value => value.attachmentId === environment.environmentId)
      const row = renderEnvironmentDevice(environment, attachment, () => { void view.revoke(environment.environmentId).catch(() => {}) })
      row.open = expandedDevices.has(environment.environmentId)
      return row
    }))
    if (!environments.length && !notice) list.append(el('p', '尚无工作电脑。'))
  }
  const renderCatalog = (targets: readonly EnvironmentInventoryTarget[], catalogNotice: string) => {
    const expandedTargets = new Set(Array.from(catalog.children)
      .filter((row): row is HTMLDetailsElement => (row as HTMLDetailsElement).open)
      .map(row => row.dataset.targetKey))
    const sources = targets.map(target => {
      const row = renderEnvironmentTarget(target)
      row.dataset.targetKey = JSON.stringify([target.environmentId, target.targetId])
      row.open = expandedTargets.has(row.dataset.targetKey)
      return row
    })
    catalog.replaceChildren(...sources)
    if (catalogNotice) catalog.append(el('p', catalogNotice))
    else if (!targets.length) catalog.append(el('p', '尚无可授权的工具目标。'))
  }
  const guarded = async <T>(work: () => Promise<T>): Promise<T> => {
    if (disposed) throw new Error('view-disposed')
    if (busy) throw Object.assign(new Error('busy'), { status: 409, code: 'product-busy' })
    busy = true; form.inert = true
    try { return await work() } catch (error) { setNotice(messageFor(error)); throw error }
    finally { busy = false; form.inert = false }
  }
  const refreshComputers = async () => {
    if (disposed) return
    devicesRead?.abort()
    devicesRead = new AbortController()
    const { signal } = devicesRead
    detailStatus = '正在读取工作电脑…'
    renderInspected()
    // Selection needs the inventory, the details also need grants, and neither needs the tools catalog.
    const grants = Promise.allSettled([
      api<readonly UnitAttachment[]>('/units/attachments', undefined, signal).then(entries => entries.filter(value => value.unitKind === 'computer')),
    ])
    const [computers] = await Promise.allSettled([api<ComputerEnvironments>('/computer-environments', undefined, signal)])
    if (disposed || signal.aborted) return
    const inventory = computers.status === 'fulfilled' && Array.isArray(computers.value?.environments) ? computers.value : undefined
    const error = inventory ? undefined : computers.status === 'rejected' ? messageFor(computers.reason) : '无法读取工作电脑列表，请重试。'
    if (error) { detailStatus = error; renderInspected() }
    onComputers?.(inventory, error)
    const [units] = await grants
    if (disposed || signal.aborted) return
    attachments = units.status === 'fulfilled' ? units.value : []
    environments = inventory?.environments ?? []
    detailStatus = error ?? ''
    setNotice(error ?? (units.status === 'rejected' ? messageFor(units.reason) : ''))
    renderInspected()
    renderDevices()
  }
  const refreshCatalog = async () => {
    if (disposed) return
    catalogRead?.abort()
    catalogRead = new AbortController()
    const { signal } = catalogRead
    const [sources] = await Promise.allSettled([api<readonly EnvironmentInventoryTarget[]>('/tool-environments', undefined, signal)])
    if (disposed || signal.aborted) return
    if (sources.status === 'fulfilled') renderCatalog(sources.value, '')
    else renderCatalog([], messageFor(sources.reason))
  }
  const view: UnitsSettingsView = {
    canLeave() {
      if (hasDraft()) issueDetails.open = true
      return !busy && !requests.writing && !hasDraft()
    },
    showComputer(panel, environmentId) {
      if (disposed) return
      if (inspected && inspected.panel !== panel) inspected.panel.replaceChildren()
      inspected = environmentId ? { panel, environmentId } : undefined
      if (inspected) renderInspected()
      else panel.replaceChildren()
    },
    async refresh() { await Promise.all([refreshComputers(), refreshCatalog()]) },
    issue: input => guarded(async () => {
      clearIssuedCode()
      const epoch = issueEpoch
      issueDetails.open = true
      const issued = await api<{ attachment: UnitAttachment; code: string }>('/units/attach-codes', { unitKind: 'computer', scope: computerScope(input.projects, input.tools) })
      issuedProjects = projectsInput.value; issuedTools = toolsInput.value
      if (!disposed && epoch === issueEpoch && issueDetails.open) {
        code = issued.code
        once.textContent = `附着码 ${issued.code}，仅显示一次。`; once.hidden = false
      }
      await refreshComputers()
      return issued.code
    }),
    revoke: attachmentId => guarded(async () => {
      await api(`/units/attachments/${encodeURIComponent(attachmentId)}/revoke`, {})
      void refreshCatalog()
      await refreshComputers()
    }),
    snapshot: () => ({ attachments, notice, code }),
    async close() { issueDetails.open = hasDraft(); clearIssuedCode() },
    dispose() {
      if (disposal) return disposal
      disposed = true; clearIssuedCode(); panel.replaceChildren(); catalogRoot.replaceChildren(); inspected?.panel.replaceChildren(); inspected = undefined
      return disposal = requests.dispose()
    },
  }
  issueDetails.addEventListener('toggle', () => { if (!issueDetails.open) clearIssuedCode() })
  cancelIssue.addEventListener('click', () => {
    if (busy) return
    clearIssuedCode(); projectsInput.value = toolsInput.value = issuedProjects = issuedTools = ''; issueDetails.open = false; setNotice('')
  })
  form.addEventListener('submit', event => {
    event.preventDefault()
    const tools = parseToolIdList(toolsInput.value)
    if (!tools) { clearIssuedCode(); return setNotice(invalidToolIdList) }
    void view.issue({ projects: parseGrantList(projectsInput.value), tools }).catch(() => {})
  })
  catalogButton.addEventListener('click', () => { void refreshCatalog() })
  void view.refresh()
  return view
}
