import type { Api } from './client-types.js'
import type { AgentToolsSelection } from '../core/session/domain.js'
import type { listTools } from '../core/tool/catalog.js'
import { mountEnvironmentAccess } from './vendor/environment-settings.js'
import { createPageRequests } from './page-lifecycle.js'
import { splitScopedId } from './harness-client.js'

type Catalog = ReturnType<typeof listTools>
interface Draft {
  saved?: AgentToolsSelection
  toolIds: readonly string[]
  loading: boolean
  saving: boolean
  read: number
  notice: string
  failed: boolean
  conflict: boolean
}
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, index) => id === b[index])

/** One fixed device owns catalog reads and every Agent selection write. */
export function createToolsSettingsClient(source: Api, messageFor: (error: unknown) => string) {
  const requests = createPageRequests(source), drafts = new Map<string, Draft>(), listeners = new Set<() => void>()
  let agentId = '', disposed = false, catalog: Catalog | undefined, catalogError = '', catalogRead = 0
  const emit = () => { if (!disposed) for (const listener of listeners) listener() }
  const dirty = (draft: Draft) => Boolean(draft.saved && !same(draft.saved.toolIds, draft.toolIds))
  const available = (id: string) => catalog?.some(tool => tool.toolId === id)
  async function readCatalog(): Promise<void> {
    const read = ++catalogRead
    catalog = undefined
    try {
      const value = await requests.api<Catalog>('/tools')
      if (disposed || read !== catalogRead) return
      catalog = value; catalogError = ''
    } catch (error) { if (!disposed && read === catalogRead) catalogError = messageFor(error) }
    emit()
  }
  async function load(id: string): Promise<void> {
    const draft = drafts.get(id)
    if (!draft || disposed || draft.saving) return
    const read = ++draft.read
    draft.loading = true; draft.notice = ''; draft.failed = false; emit()
    try {
      const saved = await requests.api<AgentToolsSelection>(`/agents/${encodeURIComponent(id)}/tools`)
      if (disposed || read !== draft.read) return
      draft.saved = saved; draft.toolIds = [...saved.toolIds]; draft.conflict = false
    } catch (error) { if (!disposed && read === draft.read) { draft.failed = true; draft.notice = messageFor(error) } }
    finally { if (!disposed && read === draft.read) { draft.loading = false; emit() } }
  }
  void readCatalog()
  return {
    snapshot() {
      const draft = drafts.get(agentId)
      const toolIds = draft?.toolIds ?? []
      return { agentId, catalog: catalog ?? [], catalogError, toolIds, saved: draft?.saved,
        missing: catalog ? toolIds.filter(id => !available(id)) : [],
        loading: !!draft && (draft.loading || (!catalog && !catalogError)), saving: draft?.saving ?? false, dirty: draft ? dirty(draft) : false,
        notice: draft?.notice ?? '', failed: draft?.failed ?? false, conflict: draft?.conflict ?? false }
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    selectAgent(id: string): void {
      if (disposed || id === agentId) return
      agentId = id
      if (id && !drafts.has(id)) {
        drafts.set(id, { toolIds: [], loading: false, saving: false, read: 0, notice: '', failed: false, conflict: false })
        void load(id)
      }
      emit()
    },
    toggle(toolId: string, selected: boolean): void {
      const draft = drafts.get(agentId)
      if (disposed || !draft?.saved || draft.loading || draft.saving || !catalog) return
      if (selected ? !available(toolId) : !draft.toolIds.includes(toolId)) return
      draft.toolIds = selected ? [...new Set([...draft.toolIds, toolId])] : draft.toolIds.filter(id => id !== toolId)
      if (!draft.conflict) { draft.notice = ''; draft.failed = false }
      emit()
    },
    async reload(): Promise<void> { await Promise.all([readCatalog(), load(agentId)]) },
    async save(): Promise<void> {
      const id = agentId, draft = drafts.get(id)
      if (disposed || !draft?.saved || draft.loading || draft.saving || draft.conflict || !dirty(draft) || !catalog || draft.toolIds.some(id => !available(id))) return
      draft.saving = true; draft.notice = ''; draft.failed = false; emit()
      try {
        const saved = await requests.api<AgentToolsSelection>(`/agents/${encodeURIComponent(id)}/tools`, {
          toolIds: draft.toolIds, expectedRevision: draft.saved.revision,
        })
        if (disposed) return
        draft.saved = saved; draft.toolIds = [...saved.toolIds]; draft.notice = '已保存，接下来创建的会话将使用这些工具。'
      } catch (error) {
        if (disposed) return
        draft.conflict = error instanceof Error && 'code' in error && error.code === 'agent-tools-conflict'
        draft.notice = draft.conflict ? '工具设置已被其他页面修改。当前选择已保留，请重新加载后保存。' : messageFor(error)
        draft.failed = true
      } finally { if (!disposed) { draft.saving = false; emit() } }
    },
    canLeave(): boolean {
      for (const [id, draft] of drafts) {
        if (!draft.saving && !dirty(draft)) continue
        agentId = id; draft.failed = false
        draft.notice = draft.saving ? '正在保存 Agent 工具，请稍候。' : 'Agent 工具选择尚未保存，请保存或重新加载以放弃修改。'
        emit(); return false
      }
      return true
    },
    async dispose() { disposed = true; listeners.clear(); await requests.dispose(); drafts.clear() },
  }
}

export function setupToolsSettings(source: Api, messageFor: (error: unknown) => string, container: HTMLElement, agentSelect: HTMLSelectElement, storageKey: string) {
  const client = createToolsSettingsClient(source, messageFor), lifetime = new AbortController()
  container.innerHTML = `<header class="settings-panel-heading"><h3 id="agent--tools-title">Agent 工具</h3><p>工具偏好只影响新建会话，撤销授权会阻止新的工具调用。</p></header>
    <div data-environment-access></div>
    <details data-computer-defaults><summary>Computer 默认工具偏好</summary>
    <p>仅用于未单独设置偏好的电脑。实际可用工具取决于这台电脑提供的工具和 Agent 授权。</p>
    <div class="tools-filters"><label>搜索工具<input type="search" data-tools-search placeholder="名称或功能"></label>
    <label>分类<select data-tools-category><option value="">全部分类</option><option value="command">命令</option><option value="files">文件</option><option value="search">搜索</option><option value="image">图片</option></select></label></div>
    <p data-tools-summary role="status"></p><div class="tools-list" aria-label="可选默认工具"></div>
    <div class="settings-actions"><button type="button" data-tools-save disabled>保存工具</button><button type="button" class="secondary-button" data-tools-reload disabled>重新加载</button></div>
    <p data-tools-notice role="status" aria-live="polite" hidden></p></details>`
  const required = <T extends HTMLElement>(selector: string): T => container.querySelector<T>(selector)!
  const environmentRequests = createPageRequests(source)
  const access = mountEnvironmentAccess(required('[data-environment-access]'), {
    api: environmentRequests.api, messageFor, storageKey,
  })
  const search = required<HTMLInputElement>('[data-tools-search]'), category = required<HTMLSelectElement>('[data-tools-category]')
  const list = required<HTMLElement>('.tools-list'), summary = required<HTMLElement>('[data-tools-summary]'), notice = required<HTMLElement>('[data-tools-notice]')
  const save = required<HTMLButtonElement>('[data-tools-save]'), reload = required<HTMLButtonElement>('[data-tools-reload]')
  function render(): void {
    const state = client.snapshot()
    if (state.saved) access.setComputerDefaults(state.agentId, state.saved.toolIds)
    if (state.failed || state.notice && (state.dirty || state.saving)) required<HTMLDetailsElement>('[data-computer-defaults]').open = true
    const query = search.value.trim().toLowerCase(), selected = new Set(state.toolIds)
    const tools = state.catalog.filter(tool => (!category.value || tool.category === category.value) &&
      (!query || `${tool.toolId} ${tool.definition.description ?? ''}`.toLowerCase().includes(query)))
    const { missing } = state
    list.replaceChildren(...[...missing, ...tools].map(tool => {
      const id = typeof tool === 'string' ? tool : tool.toolId
      const row = document.createElement('label'); row.className = 'tool-option'
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = selected.has(id)
      checkbox.dataset.toolId = id; checkbox.disabled = !state.saved || state.loading || state.saving
      const detail = document.createElement('span'), title = document.createElement('strong'), description = document.createElement('small')
      title.textContent = typeof tool === 'string' ? id : tool.name
      description.textContent = typeof tool === 'string' ? '不可用，取消勾选可从默认偏好移除。' : tool.definition.description ?? id
      detail.append(title, description)
      if (typeof tool !== 'string' && tool.dependencies.length) { const hint = document.createElement('small'); hint.textContent = `需要：${tool.dependencies.join('、')}`; detail.append(hint) }
      row.append(checkbox, detail); return row
    }))
    const dependencies = state.catalog.filter(tool => selected.has(tool.toolId)).flatMap(tool => tool.dependencies.filter(id => !selected.has(id)))
    summary.textContent = !state.agentId ? '请先选择当前服务上的 Agent。' : state.loading ? '正在读取工具配置…' : state.catalogError ? `工具目录读取失败：${state.catalogError}` :
      `已选择 ${state.toolIds.length} 个工具${missing.length ? `，不可用：${missing.join('、')}` : ''}${dependencies.length ? `，请补选：${[...new Set(dependencies)].join('、')}` : ''}。已有会话保持创建时的工具。`
    save.disabled = !state.saved || state.loading || state.saving || !state.dirty || state.conflict || Boolean(state.catalogError) || Boolean(missing.length) || Boolean(dependencies.length)
    save.textContent = state.saving ? '保存中…' : '保存工具'
    reload.disabled = !state.agentId || state.loading || state.saving
    reload.textContent = state.dirty ? '放弃修改并重新加载' : '重新加载'
    notice.textContent = state.notice; notice.hidden = !state.notice; notice.dataset.error = String(state.failed)
  }
  list.addEventListener('change', event => { const target = event.target as HTMLInputElement; if (target.dataset.toolId) client.toggle(target.dataset.toolId, target.checked) }, { signal: lifetime.signal })
  search.addEventListener('input', render, { signal: lifetime.signal }); category.addEventListener('change', render, { signal: lifetime.signal })
  save.addEventListener('click', () => { void client.save() }, { signal: lifetime.signal }); reload.addEventListener('click', () => { void client.reload() }, { signal: lifetime.signal })
  const unsubscribe = client.subscribe(render); render()
  return {
    refresh: access.refresh,
    selectAgent(id: string, name?: string) {
      const localId = splitScopedId(id)?.id ?? id
      access.selectAgent(localId, name)
      client.selectAgent(localId)
    },
    canLeave() {
      const blocked = !client.canLeave() ? client.snapshot().agentId : !access.canLeave() ? access.currentAgentId() : undefined
      if (!blocked) return true
      client.selectAgent(blocked)
      access.selectAgent(blocked)
      agentSelect.value = [...agentSelect.options].find(option => (splitScopedId(option.value)?.id ?? option.value) === blocked)?.value ?? ''
      return false
    },
    async dispose() { lifetime.abort(); unsubscribe(); access.dispose(); await Promise.all([environmentRequests.dispose(), client.dispose()]) },
  }
}
