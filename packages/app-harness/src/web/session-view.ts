import { splitScopedId } from './harness-client.js'
import { createInboxView } from './inbox-view.js'
import { steerStatus } from './inbox-client.js'
import { createFileView } from './file-view.js'
import { createSkillPicker } from './skills-client.js'
import type { FilePreviewRequest } from './file-sidebar.js'
import type { FileRef } from '../core/project-files/domain.js'
import type { ProtocolViewSnapshot } from '../core/view/types.js'
import { canUseModel, modelAvailability, type ModelsCatalog } from './models-client.js'
import type { Api, ImageRef, RunEventView, RunView, SessionViewMode } from './client-types.js'
import { imageURL } from './image-client.js'
import type { SessionController, SessionSnapshot } from './session-client.js'
import { isActive, isUnsuccessful } from './session-client.js'
import type { Pane } from './workspace-layout.js'
import { createTrajectoryView } from './trajectory-view.js'
import { conversationTree } from './conversation-tree.js'
import { createConversationTreeView } from './conversation-tree-view.js'
import { getProtocolWebModule, type MountedProtocolTurn } from './protocols/modules.js'
import { renderMarkdown } from './markdown.js'
import { protocolToolContext, toolContextReadiness, type ProtocolToolContext } from './tool-call-view.js'
import { contextUsage, contextCompactionAction, createContextUsageView } from './context-usage.js'
import { createModelPicker, type ModelPickerChoice } from './model-picker.js'
export { createToolCallCard } from './tool-call-view.js'

export interface SessionScrollPosition {
  readonly dialogue: number
  /** Undefined until the records have been viewed at a measurable size. */
  readonly runs?: number
}
export interface SessionPanel {
  readonly element: HTMLElement
  setProjectName(name: string): void
  render(): void
  captureScroll(): SessionScrollPosition
  restoreScroll(position: SessionScrollPosition): void
  resizeInput(): void
  deactivate(): void
  dispose(): SessionScrollPosition
}

const unchanged = (previous: readonly unknown[], next: readonly unknown[]): boolean =>
  previous.length === next.length && next.every((value, index) => value === previous[index])

const nodeActions = {
  branch: { key: 'viewNode', label: '从这里继续聊', icon: '<path d="M21 11.5a9 8.5 0 0 1-9 8.5 10 10 0 0 1-4-.9L3 21l1.5-4.8A8.5 8.5 0 0 1 3 11.5a9 8.5 0 0 1 18 0Z"/><path d="M8 11.5h.1m3.9 0h.1m3.9 0h.1" stroke-width="2.4"/>' },
  view: { key: 'viewNode', label: '查看此处', icon: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>' },
  edit: { key: 'editNode', label: '编辑提问', icon: '<path d="M11 4H6a3 3 0 0 0-3 3v11a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-5M17.5 3.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4Z"/>' },
  regenerate: { key: 'regenerateNode', label: '重新回答', icon: '<path d="M20 8a9 9 0 1 0 .6 7M20 3v5h-5"/><path d="M12 8q.4 3.6 4 4-3.6.4-4 4-.4-3.6-4-4 3.6-.4 4-4Z" fill="currentColor" stroke-width="1"/>' },
}

function nodeAction(name: keyof typeof nodeActions, id: string, disabled: boolean): HTMLButtonElement {
  const { key, label, icon } = nodeActions[name]
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'icon-button'
  button.dataset[key] = id
  button.disabled = disabled
  button.title = label
  button.setAttribute('aria-label', label)
  button.innerHTML = `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>`
  return button
}

function elementAnchor(transcript: HTMLElement, element: Element) {
  const offset = element.getBoundingClientRect().top - transcript.getBoundingClientRect().top
  return () => transcript.contains(element)
    ? transcript.scrollTop + element.getBoundingClientRect().top - transcript.getBoundingClientRect().top - offset
    : undefined
}

/** A visible line survives inserts above it. If Markdown replaces the line, fall back to the mounted block. */
function readingAnchor(transcript: HTMLElement): (() => number | undefined) | undefined {
  const { left, width, top, height } = transcript.getBoundingClientRect()
  const x = left + width / 2, y = top + Math.min(24, height / 2)
  const point = document.caretPositionFromPoint?.(x, y)
  const caret = point && point.offsetNode !== transcript && transcript.contains(point.offsetNode) ? point : undefined
  let hit = caret?.offsetNode.parentElement ?? document.elementFromPoint?.(x, y)
  // The first probe can land in the gap between turns.
  if (hit === transcript) hit = document.elementFromPoint?.(x, top + height / 2)
  if (!hit || hit === transcript || !transcript.contains(hit)) return
  // Lines inside the reasoning viewport move independently of the transcript.
  const reasoning = hit.closest('.native-reasoning-body')
  if (reasoning) return elementAnchor(transcript, reasoning)
  // Branch controls and the earlier-page button are rebuilt as turns arrive.
  // The message immediately below them belongs to an immutable path node.
  const following = hit.closest('.node-actions, [data-more-path]')?.nextElementSibling
  if (following) return elementAnchor(transcript, following)
  const block = hit.closest('.native-history-segment, .native-text, .protocol-block, .message, .native-exchange, .native-history-page') ?? hit
  const offset = block.getBoundingClientRect().top - top
  const line = caret?.getClientRect?.()
  return () => {
    if (!transcript.contains(block)) return
    const current = line && caret && transcript.contains(caret.offsetNode) && caret.getClientRect()
    const delta = current && line ? current.top - line.top + top : block.getBoundingClientRect().top - offset
    return transcript.scrollTop + delta - transcript.getBoundingClientRect().top
  }
}

export function createSessionPanel(pane: Pane, projectName: string, controller: SessionController,
  focus: () => void, close: () => void, initialScroll: SessionScrollPosition = { dialogue: 0 }, models?: ModelsCatalog, restore?: () => Promise<void>,
  openFile?: (request: FilePreviewRequest) => void, skillsApi?: Api): SessionPanel {
  const element = document.createElement('section')
  element.className = 'conversation session-pane'
  element.tabIndex = -1
  element.dataset.paneId = pane.id
  element.setAttribute('aria-label', `${projectName} · 会话 ${(splitScopedId(pane.sessionId)?.id ?? pane.sessionId).slice(0, 8)}`)
  element.innerHTML = `
    <div class="pane-heading">
      <div class="pane-title"><strong></strong><small></small></div>
      <div class="pane-window-drag" data-window-drag-region aria-hidden="true" title=""></div>
      <span class="run-status" role="status"></span>
      <button class="pane-close" type="button" aria-label="关闭会话面板" title="关闭会话面板"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m7 7 10 10M7 17 17 7"/></svg></button>
    </div>
    <div class="branch-navigation" aria-label="对话与轨迹导航">
      <div class="branch-controls" aria-label="对话分支导航">
      <button class="branch-tree-toggle" type="button" data-toggle-tree aria-expanded="false" aria-label="打开分支总览" title="打开分支总览">分支</button>
      <button type="button" data-go-root title="返回会话起点" aria-label="返回会话起点"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m3 11 9-8 9 8M5 9v12h14V9M9 21v-8h6v8"/></svg></button>
      <button type="button" data-go-parent title="查看上一级对话" aria-label="查看上一级对话"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m14 6-6 6 6 6"/></svg></button>
      <span class="branch-position"></span>
      <select aria-label="选择后续分支"></select><button type="button" data-more-children title="加载更多后续分支" hidden>更多</button>
      </div>
      <span class="run-history-scope" hidden>本会话全部运行</span>
      <div class="session-view-switch" role="tablist" aria-label="会话视图">
        <button type="button" role="tab" data-view-mode="dialogue" aria-selected="true">对话</button>
        <button type="button" role="tab" data-view-mode="runs" aria-selected="false" tabindex="-1">轨迹<span class="run-count" hidden><span class="run-count-wide"></span><span class="run-count-compact"></span></span></button>
      </div>
    </div>
    <aside class="conversation-tree-panel" aria-label="分支总览" hidden inert></aside>
    <div class="archive-banner" hidden><span>此会话已归档，仅供查看。</span><button type="button" data-restore-session>恢复会话</button></div>
    <div class="pane-notice notice" role="alert" hidden></div>
    <div class="file-link-notice-anchor">
      <div class="file-link-notice notice" role="status" hidden><span></span><button type="button">关闭</button></div>
    </div>
    <div class="transcript" role="log" aria-label="对话内容" aria-live="polite" tabindex="0" hidden></div>
    <div class="transcript-navigation"><button type="button" class="follow-latest" aria-label="回到底部" title="回到底部" hidden>
      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14m-6-6 6 6 6-6"/></svg>
    </button></div>
    <div class="run-history" role="tabpanel" aria-label="轨迹" tabindex="0" hidden inert></div>
    <div class="empty-state">
      <svg class="empty-logo" aria-hidden="true" viewBox="0 0 128 128"><use href="#agent--anybox-mark"/></svg>
      <h2>有什么想法？</h2><p>从这里开始，与 Anybox Harness 一起完成。</p>
      <div class="empty-branches" aria-label="选择已有对话分支" hidden></div>
    </div>
    <div class="composer-delivery">
      <section class="question-panel" aria-label="Agent 的提问" aria-live="polite" hidden>
        <p class="question-label">Agent 在等你回答</p>
        <p class="question-text"></p>
        <div class="question-options" role="group" aria-label="建议的回答"></div>
        <div class="question-controls">
          <textarea class="question-answer" rows="1" aria-label="回答 Agent 的提问" placeholder="输入回答，按 Enter 发送"></textarea>
          <button class="answer-button" type="button">发送回答</button>
        </div>
      </section>
      <section class="inbox" aria-label="消息队列" hidden></section>
    </div>
    <form class="composer">
      <small class="composer-workspaces" hidden></small>
      <div class="composer-images" aria-label="待发送图片" aria-live="polite" hidden></div>
      <textarea class="message-input" rows="2" placeholder="随心输入，或输入 / 选择 Skill" aria-label="消息"></textarea>
      <input class="image-picker" type="file" accept="image/png,image/jpeg,image/webp" multiple hidden>
      <p class="composer-model-hint" role="status" hidden></p>
      <div class="composer-footer">
      <div class="composer-model-row"></div>
      <div class="actions">
        <button class="attach-images" type="button" title="添加图片，也可粘贴或拖入 · 最多 8 张，每张 10 MiB">添加图片</button>
        <button class="cancel-button" type="button" aria-label="取消运行" title="取消运行" hidden><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg></button>
        <button class="send-button" type="submit" aria-label="发送消息" title="发送消息 · Enter"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 19V5m-6 6 6-6 6 6"/></svg></button>
      </div></div>
    </form>`
  const get = <T extends HTMLElement>(selector: string) => element.querySelector<T>(selector)!
  const heading = get<HTMLElement>('.pane-heading')
  heading.dataset.dragSession = pane.sessionId
  heading.dataset.projectId = pane.projectId
  heading.title = '拖动标题，将会话移动到其他面板边缘'
  get('strong').textContent = '新建会话'
  get('small').textContent = projectName
  const transcript = get<HTMLElement>('.transcript'), messageInput = get<HTMLTextAreaElement>('.message-input')
  const latest = get<HTMLButtonElement>('.follow-latest')
  const runHistory = get<HTMLElement>('.run-history'), viewSwitch = get<HTMLElement>('.session-view-switch')
  const viewButtons = [...viewSwitch.querySelectorAll<HTMLButtonElement>('[data-view-mode]')]
  const compose = get<HTMLFormElement>('form'), cancel = get<HTMLButtonElement>('.cancel-button')
  const send = get<HTMLButtonElement>('.send-button'), notice = get<HTMLElement>('.pane-notice')
  const empty = get<HTMLElement>('.empty-state'), status = get<HTMLElement>('.run-status')
  const emptyBranches = get<HTMLElement>('.empty-branches')
  const questionPanel = get<HTMLElement>('.question-panel'), questionText = get<HTMLElement>('.question-text')
  const questionOptions = get<HTMLElement>('.question-options'), defaultPlaceholder = messageInput.getAttribute('placeholder') ?? ''
  const answerInput = get<HTMLTextAreaElement>('.question-answer'), answerButton = get<HTMLButtonElement>('.answer-button')
  let questionKey = '', questionId = ''
  let layout: readonly unknown[] = [], savedScroll = { ...initialScroll }, deferred = false
  let dialoguePath: SessionSnapshot['path'] = []
  let dialogueAtBottom = initialScroll.dialogue === 0, dialogueNeedsBottom = dialogueAtBottom
  let scrollRemainder = 0
  let dialogueScrollReady = false, runsScrollReady = false
  let unseenRun: string | undefined, expandedControl: HTMLButtonElement | undefined
  let visibleMode: SessionViewMode = controller.snapshot().position.viewMode === 'runs' ? 'runs' : 'dialogue'
  let locateRunId: string | undefined
  const turns = new Map<string, MountedProtocolTurn>()
  let visibleTurns = new Map<string, {
    run?: RunView; events?: readonly RunEventView[]; toolContext?: ProtocolToolContext; view: ProtocolViewSnapshot
  }>()
  let runList: SessionSnapshot['runs'] | undefined, runsById = new Map<string, RunView>()
  let branchChoices: readonly unknown[] = []
  let renderNodes: Node[] = []
  const active = isActive
  const listeners = new AbortController(), options = { signal: listeners.signal }
  const inboxView = createInboxView(get('.inbox'), controller, listeners.signal, () => panel.render())
  const usageView = createContextUsageView(element, `agent--context-usage-${pane.id}`, listeners.signal, {
    compact: () => { void controller.compactContext() }, cancel: () => { void controller.cancelCompaction() },
  })
  // One disclosure per summary keeps its open state while the transcript around it is rebuilt.
  const markers = new Map<string, { readonly element: HTMLDetailsElement; readonly body: HTMLElement }>()
  const compactionMarker = (id: string, summary: string | null | undefined): HTMLDetailsElement => {
    let marker = markers.get(id)
    if (!marker) {
      const element = document.createElement('details'), title = document.createElement('summary'), body = document.createElement('div')
      element.className = 'compaction-marker'
      title.textContent = '此前内容已压缩为摘要'
      body.className = 'compaction-summary'
      element.append(title, body)
      marker = { element, body }
      markers.set(id, marker)
    }
    const text = summary === undefined ? '正在读取摘要…' : summary === null ? '摘要暂时无法读取。' : summary
    if (marker.body.textContent !== text) marker.body.textContent = text
    return marker.element
  }
  const measurable = (container: HTMLElement): boolean => !element.hidden && element.isConnected &&
    element.clientWidth > 0 && element.clientHeight > 0 && !container.hidden && container.clientWidth > 0 && container.clientHeight > 0
  const canRender = () => !document.hidden && !element.hidden && (!element.isConnected || (element.clientWidth > 0 && element.clientHeight > 0))
  const isReading = () => !dialogueAtBottom
  const distanceToBottom = () => transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop
  const updateShortcut = (gap: number) => {
    // The transcript has 32px of bottom padding. Small shifts pause auto-follow without adding a floating control.
    // A held live frame can have unread output even a few pixels from the old bottom.
    const held = unseenRun && turns.get(unseenRun)?.hasPending
    if (dialogueAtBottom || !held && gap <= 32) unseenRun = undefined
    const hidden = transcript.hidden || dialogueAtBottom || !held && gap <= 48
    if (latest.hidden !== hidden) latest.hidden = hidden
    const label = unseenRun ? '有新动态，回到底部' : '回到底部'
    if (latest.title !== label) {
      latest.title = label
      latest.setAttribute('aria-label', label)
      latest.classList.toggle('has-activity', Boolean(unseenRun))
    }
  }
  const resume = () => {
    dialogueAtBottom = true
    scrollRemainder = 0
    expandedControl = undefined
    updateShortcut(0)
    for (const id of visibleTurns.keys()) turns.get(id)?.follow?.()
    transcript.scrollTop = transcript.scrollHeight
    savedScroll.dialogue = transcript.scrollTop
  }
  const captureDialogue = (disclosure = false) => {
    if (!dialogueScrollReady || !measurable(transcript)) return
    const moved = transcript.scrollTop !== savedScroll.dialogue
    if (moved && !disclosure) expandedControl = undefined
    savedScroll.dialogue = transcript.scrollTop
    const gap = distanceToBottom()
    if (moved || disclosure) {
      scrollRemainder = 0
      if (gap <= 2 && !dialogueAtBottom) { resume(); return }
      dialogueAtBottom = gap <= 2
    }
    updateShortcut(gap)
  }
  transcript.addEventListener('scroll', () => captureDialogue(), { ...options, passive: true })
  latest.addEventListener('click', () => { resume(); transcript.focus({ preventScroll: true }) }, options)
  const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
    if (listeners.signal.aborted || !dialogueScrollReady || document.hidden || deferred || !measurable(transcript)) return
    if (dialogueAtBottom) {
      transcript.scrollTop = transcript.scrollHeight
      savedScroll.dialogue = transcript.scrollTop
    }
    updateShortcut(distanceToBottom())
  })
  resize?.observe(transcript)
  document.addEventListener?.('visibilitychange', () => { if (deferred && canRender()) panel.render() }, options)
  // Layout uses fractional pixels. Carry rounding across independently arriving answers,
  // but never carry a clamp at the top or bottom into a later user scroll.
  const positionDialogue = (top: number) => {
    const target = top + (dialogueAtBottom ? 0 : scrollRemainder)
    transcript.scrollTop = target
    savedScroll.dialogue = transcript.scrollTop
    const remainder = target - savedScroll.dialogue
    scrollRemainder = Math.abs(remainder) < 1 ? remainder : 0
  }
  const preserveScroll = (mutate: () => void, prepend?: HTMLElement) => {
    if (!measurable(transcript)) { mutate(); return }
    captureDialogue()
    // A disclosure can open on a short preview before the full text arrives asynchronously.
    const pending = expandedControl && transcript.contains(expandedControl) ? expandedControl : undefined
    // If the reader has reached the loading edge itself, anchor the following content.
    // Otherwise the header above it can hold the edge in view and fetch the entire Run.
    const edge = !dialogueAtBottom && !pending && prepend ? prepend.getBoundingClientRect() : undefined
    const atEdge = edge && edge.bottom >= transcript.getBoundingClientRect().top
    const anchor = pending ? elementAnchor(transcript, pending) : dialogueAtBottom || atEdge ? undefined : readingAnchor(transcript)
    mutate()
    const added = atEdge ? prepend!.getBoundingClientRect().height - edge.height : 0
    positionDialogue(anchor?.() ?? (dialogueAtBottom ? transcript.scrollHeight : savedScroll.dialogue + added))
    const gap = distanceToBottom()
    if (pending && gap > 2) { dialogueAtBottom = false; expandedControl = undefined }
    updateShortcut(gap)
  }
  const selectMode = (mode: SessionViewMode): void => { panel.captureScroll(); controller.setViewMode(mode) }
  const treeContainer = get<HTMLElement>('.conversation-tree-panel'), treeToggle = get<HTMLButtonElement>('[data-toggle-tree]')
  treeContainer.id = `agent--conversation-tree-${pane.id}`
  treeToggle.setAttribute('aria-controls', treeContainer.id)
  let treeOpen = false
  const closeTree = (restoreFocus = true): void => {
    treeOpen = false
    panel.render()
    if (restoreFocus) treeToggle.focus({ preventScroll: true })
  }
  const treeView = createConversationTreeView(treeContainer, {
    navigate: id => { selectMode('dialogue'); void controller.navigate(id) },
    showRun: id => { locateRunId = id; selectMode('runs'); controller.focusRun(id) },
    close: () => closeTree(),
  })
  treeToggle.addEventListener('click', () => {
    treeOpen = !treeOpen
    panel.render()
    if (treeOpen) treeView.locate()
  }, options)
  element.addEventListener('keydown', event => {
    if (event.key === 'Escape' && treeOpen && !treeContainer.hidden) {
      event.preventDefault(); event.stopPropagation(); closeTree()
    }
  }, options)
  element.addEventListener('pointerdown', event => {
    const target = event.target as Node | null
    if (treeOpen && !treeContainer.hidden && !treeContainer.contains(target) && !treeToggle.contains(target)) closeTree(false)
  }, options)
  for (const button of viewButtons) button.addEventListener('click', () => selectMode(button.dataset.viewMode as SessionViewMode), options)
  viewSwitch.addEventListener('keydown', event => {
    const current = viewButtons.indexOf(event.target as HTMLButtonElement)
    if (current < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? viewButtons.length - 1
      : (current + (event.key === 'ArrowRight' ? 1 : -1) + viewButtons.length) % viewButtons.length
    selectMode(viewButtons[next]!.dataset.viewMode as SessionViewMode)
    viewButtons[next]!.focus({ preventScroll: true })
  }, options)
  const restoreButton = get<HTMLButtonElement>('[data-restore-session]')
  let restoring = false
  restoreButton.addEventListener('click', () => {
    if (!restore || restoring) return
    restoring = true; restoreButton.disabled = true
    void restore().finally(() => { restoring = false; restoreButton.disabled = false })
  }, options)
  const modelRow = get<HTMLElement>('.composer-model-row')
  const modelPicker = createModelPicker(modelRow, `agent--model-picker-${pane.id}`, listeners.signal, {
    select: id => { void controller.setModel(id) },
    setDefault: id => { void controller.setDefaultModel(id) },
    opened: () => { void controller.refreshDefaultModel() },
  })
  modelRow.hidden = !models
  const modelReady = () => {
    const session = controller.snapshot().session
    const model = models?.snapshot().models.find(value => value.id === session?.modelId)
    return Boolean(getProtocolWebModule(model?.parameters.protocolId ?? session?.protocolId)) && (!models || canUseModel(model))
  }
  const imageModelReady = () => {
    const session = controller.snapshot().session
    const model = models?.snapshot().models.find(value => value.id === session?.modelId)
    return Boolean(getProtocolWebModule(model?.parameters.protocolId ?? session?.protocolId)?.imageInput) && (!models || Boolean(model?.effectiveCapabilities?.imageInput))
  }
  const imagePicker = get<HTMLInputElement>('.image-picker'), imageList = get<HTMLElement>('.composer-images')
  const attachImages = get<HTMLButtonElement>('.attach-images')
  const fileNotice = get<HTMLElement>('.file-link-notice')
  let fileSearch: AbortController | undefined
  const cancelFileLink = () => {
    fileSearch?.abort(); fileSearch = undefined
    fileNotice.hidden = true
  }
  fileNotice.querySelector('button')!.addEventListener('click', cancelFileLink, options)
  const showFileError = (message: string) => {
    fileNotice.querySelector('span')!.textContent = message
    fileNotice.hidden = false
  }
  const openProjectFile = async (button: HTMLButtonElement) => {
    if (button.getAttribute('aria-busy') === 'true') return
    cancelFileLink()
    const { projectFile, fileByName, fileQuery } = button.dataset
    if (!openFile || !projectFile) return
    const parentNodeId = controller.snapshot().position.viewNodeId
    let path = projectFile
    if (fileByName) {
      const search = new AbortController()
      fileSearch = search; button.setAttribute('aria-busy', 'true')
      search.signal.addEventListener('abort', () => button.removeAttribute('aria-busy'), { once: true })
      try {
        const result = await controller.searchFiles(projectFile, search.signal)
        if (search.signal.aborted) return
        const matches = result.paths.filter(candidate => candidate.split('/').at(-1) === projectFile)
        if (matches.length > 1) return showFileError(`项目中有多个同名文件“${projectFile}”，请从项目文件侧栏选择。`)
        if (result.incomplete) return showFileError(`未能搜索整个项目，无法确认“${projectFile}”的路径。请从项目文件侧栏选择。`)
        if (!matches[0]) return showFileError(`当前项目中找不到“${projectFile}”。`)
        path = matches[0]
      } catch (error) {
        if (!search.signal.aborted) showFileError(controller.fileMessage(error))
        return
      } finally {
        if (fileSearch === search) { fileSearch = undefined; button.removeAttribute('aria-busy') }
      }
    }
    openFile({ ref: pane, parentNodeId, kind: 'current', item: { id: crypto.randomUUID(), selection: { kind: 'project-file', path } },
      ...(fileQuery ? { query: fileQuery } : {}) })
  }
  const fileView = createFileView(compose, messageInput, controller, pane, openFile && (request => { cancelFileLink(); openFile(request) }))
  const skillPicker = skillsApi && createSkillPicker(skillsApi, messageInput)
  let viewedNodeId = controller.snapshot().position.viewNodeId
  let imageListKey = ''
  attachImages.addEventListener('click', () => imagePicker.click(), options)
  imagePicker.addEventListener('change', () => { controller.addImages(Array.from(imagePicker.files ?? [])); imagePicker.value = '' }, options)
  compose.addEventListener('paste', event => {
    const files = Array.from(event.clipboardData?.items ?? []).filter(item => item.kind === 'file').flatMap(item => { const file = item.getAsFile(); return file ? [file] : [] })
    if (files.length && !attachImages.disabled) { event.preventDefault(); controller.addImages(files) }
  }, options)
  compose.addEventListener('dragover', event => {
    if (event.dataTransfer?.types.includes('Files')) { event.preventDefault(); event.stopPropagation(); compose.classList.add('is-image-drop') }
  }, options)
  compose.addEventListener('dragleave', event => { if (!compose.contains(event.relatedTarget as Node | null)) compose.classList.remove('is-image-drop') }, options)
  compose.addEventListener('drop', event => {
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault(); event.stopPropagation(); compose.classList.remove('is-image-drop')
    if (!attachImages.disabled) controller.addImages(Array.from(event.dataTransfer.files))
  }, options)
  imageList.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button')
    if (button?.dataset.removeImage) controller.removeImage(button.dataset.removeImage)
    if (button?.dataset.retryImage) controller.retryImage(button.dataset.retryImage)
  }, options)
  const branchSelect = get<HTMLSelectElement>('.branch-navigation select')
  get('[data-go-root]').addEventListener('click', () => { void controller.navigate(null) }, options)
  get('[data-go-parent]').addEventListener('click', () => { void controller.navigate(controller.snapshot().path.at(-1)?.parentId ?? null) }, options)
  branchSelect.addEventListener('change', () => { if (branchSelect.value) void controller.navigate(branchSelect.value) }, options)
  get('[data-more-children]').addEventListener('click', () => { void controller.moreChildren() }, options)
  element.addEventListener('pointerdown', focus, options)
  element.addEventListener('focusin', focus, options)
  get('.pane-close').addEventListener('click', event => { event.stopPropagation(); close() }, options)
  const resizeInput = (): void => {
    usageView.position()
    modelPicker.position()
    if (element.hidden || compose.hidden || !element.isConnected) return
    if (!element.isConnected || element.clientWidth === 0) return
    messageInput.style.height = 'auto'
    if (messageInput.scrollHeight) messageInput.style.height = `${Math.min(messageInput.scrollHeight, 200)}px`
  }
  const questionRenderKey = (state: ReturnType<SessionController['snapshot']>) =>
    JSON.stringify([state.question, state.answering, Boolean(state.pending)])
  const renderQuestion = (state: ReturnType<SessionController['snapshot']>): void => {
    const question = state.question
    const id = JSON.stringify([question?.runId, question?.operationId, question?.requestId])
    if (questionId !== id) { questionId = id; answerInput.value = '' }
    answerInput.disabled = !question || state.answering || Boolean(state.session?.archivedAt)
    answerButton.disabled = answerInput.disabled || !answerInput.value.trim()
    const key = questionRenderKey(state)
    if (key === questionKey) return
    questionKey = key
    questionPanel.hidden = !question
    questionText.textContent = question?.question ?? ''
    const askingRun = question && state.runs.find(item => item.id === question.runId)
    get('.question-label').textContent = askingRun ? 'Agent 在等你回答 · ' + (askingRun.input.trim().slice(0, 36) || askingRun.id.slice(-6)) : 'Agent 在等你回答'
    questionOptions.hidden = !question?.options.length
    questionOptions.replaceChildren(...(question?.options ?? []).map(option => {
      const button = document.createElement('button')
      button.type = 'button'; button.dataset.answerOption = option; button.textContent = option; button.disabled = state.answering
      return button
    }))
  }
  // A trace refresh can have the next operation in memory while the previous question is still on screen.
  const questionIsCurrent = () => {
    if (questionKey === questionRenderKey(controller.snapshot())) return true
    panel.render()
    return false
  }
  answerInput.addEventListener('input', () => { answerButton.disabled = answerInput.disabled || !answerInput.value.trim() }, options)
  const answer = () => {
    if (!answerButton.disabled && questionIsCurrent()) void controller.answerQuestion(answerInput.value)
  }
  answerInput.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); answer() }
  }, options)
  answerButton.addEventListener('click', answer, options)
  questionOptions.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-answer-option]')
    if (button && !button.disabled && button.dataset.answerOption !== undefined && questionOptions.contains(button) && questionIsCurrent()) {
      void controller.answerQuestion(button.dataset.answerOption)
    }
  }, options)
  const updateSend = (): void => {
    const state = controller.snapshot()
    const imagesReady = !state.images.length || (imageModelReady() && state.images.every(image => image.status === 'ready'))
    const ready = modelReady() && imagesReady && !state.files.some(file => !file.selection || Boolean(file.error)) &&
      Boolean(messageInput.value.trim() || state.images.length || state.files.length)
    const target = state.destination
    send.hidden = !state.pending && target?.selected?.inbox?.paused === 'exit-unconfirmed'
    const blocked = send.hidden || target && (['unavailable', 'choose', 'stale'].includes(target.mode) || target.selected?.run?.status === 'cancelling')
    send.disabled = !state.session || Boolean(state.session.archivedAt) || state.session.historyMode === 'dialogue-v1' ||
      state.busy || state.loading || (!state.pending && (!ready || blocked))
    inboxView.render(state, ready)
  }
  messageInput.addEventListener('input', () => { controller.setDraft(messageInput.value); resizeInput(); updateSend() }, options)
  messageInput.addEventListener('keydown', event => {
    if (fileView.keydown(event) || skillPicker?.keydown(event)) return
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
    event.preventDefault()
    const mode = controller.snapshot().destination?.mode
    if ((event.ctrlKey || event.metaKey) && mode !== 'idle' && mode !== 'legacy') inboxView.steer()
    else compose.requestSubmit()
  }, options)
  compose.addEventListener('submit', event => {
    event.preventDefault()
    if (!send.disabled && questionIsCurrent() && inboxView.current()) void controller.submit()
  }, options)
  const cancelTarget = (state: SessionSnapshot) => state.destination?.selected?.run ?? (state.destination?.mode === 'legacy' || !state.destination ? state.run : undefined)
  cancel.addEventListener('click', () => {
    const id = cancelTarget(controller.snapshot())?.id
    if (id && inboxView.current()) void controller.cancel(id)
  }, options)
  emptyBranches.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-view-node]')
    if (button?.dataset.viewNode) void controller.navigate(button.dataset.viewNode)
  }, options)
  let beforeDisclosure: ReturnType<typeof elementAnchor> | undefined
  transcript.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('.native-disclosure-toggle')
    beforeDisclosure = button && measurable(transcript) ? elementAnchor(transcript, button) : undefined
  }, { ...options, capture: true })
  const contentAction = (event: MouseEvent): void => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button')
    if (!button) return
    if (button.dataset.projectFile) { void openProjectFile(button); return }
    if (event.currentTarget === runHistory) return
    if (button.classList.contains('native-activity-issue')) {
      // The activity just focused and scrolled to the matching tool. Retain that position if
      // a new frame or history read arrives before the browser delivers the scroll event.
      expandedControl = document.activeElement?.closest<HTMLButtonElement>('.native-tool-summary') ?? undefined
      captureDialogue(true)
      return
    }
    if (button.classList.contains('native-disclosure-toggle')) {
      const expanded = button.getAttribute('aria-expanded') === 'true'
      // Opening a live thought at the bottom must not put long, clipped streams into history mode.
      const followLive = dialogueAtBottom && expanded && button.classList.contains('native-reasoning-toggle') &&
        button.nextElementSibling?.getAttribute('aria-busy') === 'true'
      const position = followLive ? transcript.scrollHeight : beforeDisclosure?.()
      beforeDisclosure = undefined
      if (position !== undefined) transcript.scrollTop = position
      expandedControl = expanded && !followLive ? button : undefined
      captureDialogue(true)
      return
    }
    const data = button.dataset
    if (data.morePath) {
      button.disabled = true
      void controller.morePath().finally(() => { button.disabled = false })
      return
    }
    if (data.focusRun || data.showRun) {
      const id = data.focusRun ?? data.showRun!
      locateRunId = id
      selectMode('runs')
      controller.focusRun(id)
    }
    if (data.cancelRun) void controller.cancel(data.cancelRun)
    if (data.compactContext) void controller.compactContext()
    if (data.viewNode) { selectMode('dialogue'); void controller.navigate(data.viewNode) }
    if (data.locateNode) { treeOpen = true; panel.render(); treeView.locate(data.locateNode) }
    if (!data.editNode && !data.regenerateNode) return
    const node = controller.snapshot().path.find(item => item.id === (data.editNode ?? data.regenerateNode))
    if (node && !controller.snapshot().session?.archivedAt && controller.snapshot().session?.historyMode !== 'dialogue-v1' && data.editNode) void controller.navigate(node.parentId, node.input, node.images, node.files).then(() => messageInput.focus())
    if (node && data.regenerateNode) void controller.regenerate(node)
  }
  for (const container of [transcript, runHistory, notice]) container.addEventListener('click', contentAction, options)
  const trajectory = createTrajectoryView(runHistory, {
    viewport: ids => controller.setTraceViewport(ids), search: query => controller.setTraceSearch(query),
    retry: id => controller.retryTrace(id), answer: id => { selectMode('dialogue'); void controller.navigate(id) },
    cancel: id => { void controller.cancel(id) },
  })
  const traceScroll = trajectory.scrollElement
function imagePreview(image: ImageRef, index: number): HTMLAnchorElement {
  const link = document.createElement('a')
  link.href = imageURL(pane.sessionId, image.assetId); link.target = '_blank'; link.rel = 'noopener noreferrer'
  link.className = 'message-image-link'; link.title = `查看图片 ${index + 1} · ${image.width} × ${image.height}`
  const preview = document.createElement('img')
  preview.src = link.href; preview.alt = `图片 ${index + 1}`; preview.loading = 'lazy'
  preview.width = image.width; preview.height = image.height
  link.append(preview)
  return link
}
function messageElement(role: 'user' | 'assistant', content: string, isPending = false, images: readonly ImageRef[] = [], files: readonly FileRef[] = []): HTMLElement {
  const item = document.createElement('div')
  item.className = `message ${role}${isPending ? ' pending' : ''}`
  const label = document.createElement('span')
  label.className = 'message-label'
  label.textContent = role === 'user' ? '你' : 'Agent'
  const text = role === 'assistant' ? renderMarkdown(content) : document.createElement('span')
  if (role === 'user') { text.className = 'message-content'; text.textContent = content }
  item.append(label, text)
  if (files.length) { const refs = document.createElement('div'); refs.className = 'message-files'; files.forEach(file => refs.append(fileView.snapshotButton(file))); item.append(refs) }
  if (images.length) {
    const gallery = document.createElement('div'); gallery.className = 'message-images'
    images.forEach((image, index) => gallery.append(imagePreview(image, index)))
    item.append(gallery)
  }
  return item
}

  const messages = new WeakMap<SessionSnapshot['path'][number], { user: HTMLElement; assistant?: HTMLElement }>()
  const panel: SessionPanel = {
    element,
    resizeInput,
    deactivate() { cancelFileLink(); usageView.close(); modelPicker.close() },
    captureScroll() {
      captureDialogue()
      if (runsScrollReady && measurable(traceScroll)) savedScroll.runs = traceScroll.scrollTop
      return { ...savedScroll }
    },
    restoreScroll(position) {
      savedScroll = { ...position }
      if (deferred && canRender()) { panel.render(); return }
      if (measurable(transcript)) {
        positionDialogue(dialogueNeedsBottom ? transcript.scrollHeight : savedScroll.dialogue)
        dialogueNeedsBottom = false
        dialogueScrollReady = true
        updateShortcut(distanceToBottom())
      } else latest.hidden = true
      if (measurable(traceScroll)) {
        traceScroll.scrollTop = savedScroll.runs ?? traceScroll.scrollHeight
        if (locateRunId) {
          trajectory.locateRun(locateRunId); locateRunId = undefined
        }
        savedScroll.runs = traceScroll.scrollTop
        runsScrollReady = true
      }
    },
    render() {
      if (!canRender()) { trajectory.suspend(); deferred = true; return }
      if (!deferred) panel.captureScroll()
      deferred = false
      const anchor = !dialogueAtBottom && measurable(transcript) ? readingAnchor(transcript) : undefined
      const state = controller.snapshot()
      const workspaceLabel = get<HTMLElement>('.composer-workspaces'), bindings = state.session?.workspaceBindings ?? []
      workspaceLabel.hidden = bindings.length < 2
      workspaceLabel.textContent = bindings.length > 1 ? bindings.map(item => item.name).join(' · ') : ''
      workspaceLabel.title = bindings.map(item => `${item.name} · ${item.path}`).join('\n')
      const compaction = contextCompactionAction(state)
      usageView.render(contextUsage(state, models?.snapshot().models), compaction)
      const nextMode = state.position.viewMode === 'runs' ? 'runs' : 'dialogue'
      if (visibleMode !== nextMode || viewedNodeId !== state.position.viewNodeId) cancelFileLink()
      visibleMode = nextMode
      const records = visibleMode === 'runs'
      if (!records && !runHistory.hidden) trajectory.suspend()
      runHistory.hidden = !records
      runHistory.inert = !records
      get('.composer-delivery').hidden = records
      compose.hidden = records
      compose.inert = records
      if (records) { usageView.close(); modelPicker.close() }
      get('.branch-controls').hidden = records
      get('.branch-controls').inert = records
      get('.run-history-scope').hidden = !records
      const showTree = treeOpen && !records
      treeContainer.hidden = !showTree
      treeContainer.inert = !showTree
      treeToggle.disabled = !state.session
      treeToggle.setAttribute('aria-expanded', String(showTree))
      treeToggle.setAttribute('aria-label', showTree ? '关闭分支总览' : '打开分支总览')
      treeToggle.title = showTree ? '关闭分支总览' : '打开分支总览'
      const openedTree = showTree ? conversationTree(state) : undefined
      if (openedTree) treeView.update(state, openedTree)
      for (const button of viewButtons) {
        const selected = button.dataset.viewMode === visibleMode
        button.setAttribute('aria-selected', String(selected))
        button.tabIndex = selected ? 0 : -1
      }
      fileView.render(state)
      const readOnly = (Boolean(state.session?.archivedAt) || state.session?.historyMode === 'dialogue-v1')
      const activeCount = state.runs.filter(active).length
      get('.run-count').hidden = activeCount === 0
      get('.run-count-wide').textContent = `${activeCount} 运行中`
      get('.run-count-compact').textContent = String(activeCount)
      get('[data-view-mode="runs"]').setAttribute('aria-label', activeCount ? `轨迹，${activeCount} 个运行中` : '轨迹')
      get('[data-view-mode="runs"]').title = activeCount ? `${activeCount} 个运行中（含正在取消）` : '查看本会话全部运行'
      const conversationTitle = state.session?.title
      if (conversationTitle) {
        get('.pane-title strong').textContent = conversationTitle
        get('.pane-title strong').title = conversationTitle
      }
      get('.archive-banner').hidden = !state.session?.archivedAt
      restoreButton.hidden = !restore
      restoreButton.disabled = restoring
      status.textContent = state.loading ? '正在加载' : state.compacting ? '正在压缩上下文' : state.busy ? '正在处理' : activeCount ? `${activeCount} 个运行中` : state.session?.archivedAt ? '已归档' : '准备就绪'
      notice.hidden = !state.notice
      notice.textContent = state.notice
      if (!records && state.notice && state.run && ['failed', 'cancelled', 'interrupted'].includes(state.run.status)) {
        const summary = { failed: '本次运行失败。', cancelled: '本次运行已取消。', interrupted: '本次运行意外中断。' }
        if (state.notice.startsWith('本次运行')) notice.textContent = summary[state.run.status as keyof typeof summary]
        const details = document.createElement('button')
        details.type = 'button'; details.dataset.showRun = state.run.id; details.textContent = '查看轨迹'
        notice.append(details)
      }
      if (!records && state.contextLimit && state.notice) {
        // The refused input is back in the draft; both ways forward start from this notice.
        if (compaction.state === 'idle' || compaction.state === 'failed') {
          const compact = document.createElement('button')
          compact.type = 'button'; compact.dataset.compactContext = 'true'; compact.textContent = '压缩上下文'
          notice.append(compact)
        }
        const viewed = state.position.viewNodeId
        if (viewed) {
          const earlier = document.createElement('button')
          earlier.type = 'button'; earlier.dataset.locateNode = viewed; earlier.textContent = '从更早的节点继续'
          notice.append(earlier)
        }
      }
      messageInput.disabled = !state.session || Boolean(state.session.archivedAt) || state.session.historyMode === 'dialogue-v1' || state.busy || state.loading
      renderQuestion(state)
      if (messageInput.disabled || records || viewedNodeId !== state.position.viewNodeId || messageInput.value !== state.draft) skillPicker?.close()
      viewedNodeId = state.position.viewNodeId
      attachImages.disabled = messageInput.disabled || Boolean(state.pending)
      const nextImagesKey = JSON.stringify([state.images, attachImages.disabled])
      if (nextImagesKey !== imageListKey) {
        imageListKey = nextImagesKey
        imageList.replaceChildren(...state.images.map((item, index) => {
          const card = document.createElement('div'); card.className = 'draft-image'; card.dataset.status = item.status
          if (item.image && item.status === 'ready') card.append(imagePreview(item.image, index))
          const label = document.createElement('span'); label.className = 'draft-image-name'; label.textContent = `${index + 1}. ${item.name}`; label.title = item.name; card.append(label)
          const status = document.createElement('span'); status.className = 'draft-image-status'
          status.textContent = item.status === 'queued' ? '等待上传' : item.status === 'uploading' ? '正在上传…' : item.status === 'ready' ? `${item.image!.width} × ${item.image!.height}` : item.error ?? '图片已失效，请重新添加'
          card.append(status)
          if (item.status === 'failed') { const retry = document.createElement('button'); retry.type = 'button'; retry.dataset.retryImage = item.id; retry.textContent = '重试'; retry.disabled = attachImages.disabled; card.append(retry) }
          const remove = document.createElement('button'); remove.type = 'button'; remove.dataset.removeImage = item.id; remove.textContent = '移除'; remove.setAttribute('aria-label', `移除图片 ${index + 1}`); remove.disabled = attachImages.disabled; card.append(remove)
          return card
        }))
      }
      imageList.hidden = state.images.length === 0
      const queue = state.destination?.mode === 'queue' && state.destination.selected?.inbox?.paused !== 'exit-unconfirmed'
      const sendLabel = state.pending ? '重试提交' : queue ? '排到下一轮' : state.destination?.mode === 'legacy' ? '并行发送' : '发送消息'
      messageInput.setAttribute('placeholder', queue ? '输入下一条消息，按 Enter 排队' : defaultPlaceholder)
      send.setAttribute('aria-label', sendLabel)
      send.title = sendLabel + ' · Enter'
      const cancellable = cancelTarget(state)
      cancel.hidden = !active(cancellable)
      cancel.disabled = state.busy || cancellable?.status === 'cancelling'
      cancel.title = cancel.disabled ? '正在取消运行' : '取消运行'
      if (models) {
        const catalog = models.snapshot(), selected = state.session?.modelId ?? ''
        const choices: ModelPickerChoice[] = catalog.models.map(value => {
          const unsupported = !getProtocolWebModule(value.parameters.protocolId)
          return { id: value.id, name: value.name, group: value.providerId,
            groupLabel: catalog.providers.find(provider => provider.id === value.providerId)?.name ?? value.providerId,
            label: unsupported ? `${value.name} · 网页输入组件不可用` : canUseModel(value) ? value.name : `${value.name} · ${modelAvailability(value)}`,
            disabled: !canUseModel(value) || unsupported }
        })
        if (selected && !catalog.models.some(value => value.id === selected)) {
          choices.push({ id: selected, name: '原模型已不可用', label: '原模型已不可用', group: 'unavailable', groupLabel: '不可用模型', disabled: true })
        }
        modelPicker.render({ choices, selectedId: selected, defaultId: state.defaultModelId,
          disabled: !state.session || readOnly || state.loading || Boolean(state.pending) || catalog.loading,
          busy: state.busy, savingDefault: Boolean(state.savingDefaultModel) })
        const hint = get<HTMLElement>('.composer-model-hint')
        hint.textContent = state.session?.archivedAt ? '恢复会话后可继续使用。' : state.session?.historyMode === 'dialogue-v1' ? '旧版文本会话仅供查看；请新建会话使用原生协议。' : catalog.error ?? (catalog.loading ? '正在读取模型…' : !catalog.models.some(canUseModel) ? '请在“Anybox Harness 设置”的“模型管理”中选择提供方并配置 API Key。' : !modelReady() ? '选择本会话使用的模型后即可发送。' : '')
        hint.hidden = !hint.textContent
        if (state.images.length && !imageModelReady()) { hint.textContent = '当前模型不支持图片，请切换支持图片的模型，或移除图片后发送。'; hint.hidden = false }
      }
      get('.branch-position').textContent = !state.position.viewNodeId ? '会话起点'
        : state.morePath ? `最近 ${state.path.length} 轮` : `第 ${state.path.length} 轮`
      get<HTMLButtonElement>('[data-go-root]').disabled = state.loading || !state.position.viewNodeId
      get<HTMLButtonElement>('[data-go-parent]').disabled = state.loading || !state.position.viewNodeId
      get('[data-more-children]').hidden = !state.moreChildren
      const choices = [readOnly, state.children]
      if (!unchanged(branchChoices, choices)) {
        branchChoices = choices
        const placeholder = document.createElement('option')
        placeholder.value = ''
        placeholder.textContent = state.children.length ? `后续分支（${state.children.length}）` : '暂无后续分支'
        branchSelect.replaceChildren(placeholder, ...state.children.map(node => {
          const option = document.createElement('option')
          option.value = node.id
          option.textContent = node.input.slice(0, 45) || (node.files?.length ? `${node.files.length} 个文件` : `${node.images?.length ?? 0} 张图片`)
          return option
        }))
        emptyBranches.replaceChildren(...state.children.slice(0, 3).map(node => {
          const button = document.createElement('button')
          button.type = 'button'
          button.dataset.viewNode = node.id
          button.textContent = node.input || (node.files?.length ? `${node.files.length} 个文件` : `${node.images?.length ?? 0} 张图片`)
          button.title = `${readOnly ? '查看历史' : '继续对话'}：${button.textContent}`
          return button
        }))
      }
      branchSelect.value = ''
      branchSelect.disabled = state.loading || !state.children.length
      if (messageInput.value !== state.draft) messageInput.value = state.draft
      resizeInput()
      updateSend()
      const guided = new Set(state.inbox?.messages.filter(message => message.delivery === 'steer' && message.status !== 'withdrawn').map(item => item.runId))
      const progressRuns = state.runs.filter(run => (active(run) || (run.status === 'completed' && run.resultNodeId &&
        state.position.follow?.runId === run.id && state.position.follow.parentNodeId === state.position.viewNodeId) ||
        (isUnsuccessful(run) && (guided.has(run.id) || state.views.get(run.id)?.exchanges.some(exchange => exchange.blocks.length)))) &&
        run.history.kind === 'tree' && run.history.parentNodeId === state.position.viewNodeId && (state.views.has(run.id) || guided.has(run.id)))
      const hasVisibleMessages = Boolean(state.path.length || progressRuns.length || (state.pending && !state.pending.destination && !state.runs.some(item => item.id === state.pending?.runId)))
      empty.hidden = records || hasVisibleMessages
      empty.inert = records || hasVisibleMessages
      transcript.hidden = records || !hasVisibleMessages
      transcript.inert = records || !hasVisibleMessages
      element.classList.toggle('is-empty', !records && !hasVisibleMessages)
      emptyBranches.hidden = state.loading || !state.children.length
      for (const button of emptyBranches.querySelectorAll('button')) button.disabled = state.loading || state.busy
      empty.classList.toggle('has-branches', !emptyBranches.hidden)
      get('.empty-state h2').textContent = state.loading ? '正在打开对话…' : readOnly ? state.session?.archivedAt ? '已归档会话' : '旧版会话历史' : state.children.length ? '从这里，继续你的想法' : activeCount ? 'Agent 正在思考…' : state.runs.length ? '你正在会话起点' : '有什么想法？'
      get('.empty-state > p').textContent = state.loading ? '正在读取会话内容。' : readOnly ? state.children.length ? '选择已有分支，查看保存的对话。' : state.session?.archivedAt ? '恢复此会话后可继续使用。' : '此会话仅供查看；请新建会话继续使用。' : state.children.length ? '选择已有分支，或输入消息开启新的分支。' : activeCount ? '当前任务正在运行，回答完成后即可查看。' : state.runs.length ? '输入消息，从这里开启一个新的分支。' : '从这里开始，与 Anybox Harness 一起完成。'
      if (records) {
        trajectory.update(state)
        panel.restoreScroll(savedScroll)
        return
      }
      if (runList !== state.runs) {
        runList = state.runs
        runsById = new Map(runList.map(run => [run.id, run]))
      }
      // Path, Runs and event arrays are replaced by the controller. The surrounding maps are mutable.
      // Compare only layout dependencies, then route new views directly to their mounted Turns.
      const structure: unknown[] = [state.path, state.inbox, state.morePath, state.runs, state.children, state.pending, state.busy, state.loading, readOnly, state.session?.historyMode]
      for (const node of state.path) {
        const id = node.sourceRunId, marker = id && runsById.get(id)?.compactionId
        structure.push(id && state.views.has(id), id && !state.views.has(id) && state.traceLoading?.states.get(id), marker && state.summaries?.get(marker))
      }
      for (const run of progressRuns) structure.push(run.id, run.status, run.compactionId && state.summaries?.get(run.compactionId))
      const previousTurns = visibleTurns
      const updateTurn = (runId: string): MountedProtocolTurn | undefined => {
        const view = state.views.get(runId)
        if (!view) return
        const run = runsById.get(runId), events = state.events.get(runId)
        const readiness = toolContextReadiness(state.traceLoading?.states.get(runId), Boolean(events))
        const previous = visibleTurns.get(runId)
        const sameFacts = previous && previous.run === run && previous.events === events &&
          (!run || previous.toolContext?.runStatus === run.status && previous.toolContext.readiness === readiness)
        let turn = turns.get(runId)
        if (sameFacts && previous.view === view) return turn
        const module = getProtocolWebModule(view.protocolId)
        if (!module) return
        const shown = previousTurns.get(runId)
        if (!dialogueAtBottom && shown && (active(shown.run) || shown.view.status === 'provisional') &&
          (view.viewRevision > shown.view.viewRevision || shown.view.status !== view.status ||
            run && shown.run && run.revision > shown.run.revision)) unseenRun = runId
        const toolContext = sameFacts ? previous.toolContext : run ? protocolToolContext(run, events ?? [], readiness) : undefined
        const turnOptions = { toolContext, presentation: 'compact' as const, history: controller.readHistory, preserveScroll,
          reading: isReading(), viewport: transcript, isReading }
        if (!turn) { turn = module.mount(view, turnOptions); turns.set(runId, turn) }
        else turn.update(view, turnOptions)
        visibleTurns.set(runId, { run, events, toolContext, view })
        return turn
      }
      const prepended = state.path.length - dialoguePath.length
      const oldHeight = prepended > 0 && dialoguePath.length && dialoguePath[0]?.id === state.path[prepended]?.id
        ? transcript.scrollHeight : undefined
      dialoguePath = state.path
      const restoreDialogue = () => {
        if (unseenRun && !visibleTurns.has(unseenRun)) unseenRun = undefined
        if (expandedControl && !transcript.contains(expandedControl)) expandedControl = undefined
        if (dialogueAtBottom) dialogueNeedsBottom = true
        else savedScroll.dialogue = anchor?.() ?? savedScroll.dialogue + (oldHeight === undefined ? 0 : transcript.scrollHeight - oldHeight)
        panel.restoreScroll(savedScroll)
      }
      if (unchanged(layout, structure)) {
        for (const id of visibleTurns.keys()) updateTurn(id)
        restoreDialogue()
        return
      }
      layout = structure
      visibleTurns = new Map()
      const tree = openedTree ?? conversationTree(state)
      const focused = transcript.contains(document.activeElement) ? document.activeElement as HTMLButtonElement : undefined
      const focusedData = focused && Object.keys(focused.dataset).length ? JSON.stringify(focused.dataset) : undefined
      renderNodes = []
      const appendTurn = (runId: string | null): boolean => {
        for (const message of state.inbox?.messages ?? []) {
          if (!runId || message.runId !== runId || message.delivery !== 'steer' || message.status === 'withdrawn') continue
          const item = document.createElement('div')
          item.className = 'steer-message'; item.dataset.steerId = message.id
          const label = document.createElement('span'), body = document.createElement('p')
          label.textContent = '本轮引导 · ' + steerStatus(message)
          body.textContent = message.input; item.append(label, body)
          renderNodes.push(item)
        }
        const turn = runId && updateTurn(runId)
        if (!turn) return false
        renderNodes.push(turn.element)
        return true
      }
      const action = (text: string, key: string, id: string): HTMLButtonElement => {
        const button = document.createElement('button')
        button.type = 'button'
        button.textContent = text
        button.dataset[key] = id
        return button
      }
      /** A Run that started from a summary shows where the model's view of the conversation begins. */
      const appendMarker = (runId: string | null | undefined): void => {
        const id = runId && runsById.get(runId)?.compactionId
        if (id) renderNodes.push(compactionMarker(id, state.summaries?.get(id)))
      }
      if (state.morePath) {
        const earlier = action('加载更早的对话', 'morePath', 'true')
        earlier.disabled = state.loading
        renderNodes.push(earlier)
      }
      for (const node of state.path) {
        appendMarker(node.sourceRunId)
        let message = messages.get(node)
        if (!message) {
          message = { user: messageElement('user', node.input, false, node.images, node.files) }
          messages.set(node, message)
        }
        renderNodes.push(message.user)
        if (!appendTurn(node.sourceRunId)) {
          if (state.session?.historyMode === 'dialogue-v1') renderNodes.push(message.assistant ??= messageElement('assistant', node.output))
          else {
            const message = document.createElement('p'), loading = node.sourceRunId ? state.traceLoading?.states.get(node.sourceRunId) : undefined
            message.className = 'native-display-missing streaming-label'; message.setAttribute('role', 'status')
            message.textContent = state.loading || loading === 'unloaded' || loading === 'loading' ? '正在读取原生模型展示…' : '原生模型展示暂不可用。'
            renderNodes.push(message)
          }
        }
        const actions = document.createElement('div')
        actions.className = 'node-actions'
        const tools = document.createElement('div')
        tools.className = 'node-tools'
        const busy = state.busy || Boolean(state.pending)
        tools.append(nodeAction(readOnly ? 'view' : 'branch', node.id, busy),
          nodeAction('edit', node.id, readOnly || busy), nodeAction('regenerate', node.id, readOnly || busy))
        actions.append(tools)
        const siblings = tree.children.get(node.parentId) ?? [], siblingIndex = siblings.findIndex(value => value.id === node.id)
        if (siblings.length > 1 && siblingIndex >= 0) {
          const versions = document.createElement('div'); versions.className = 'node-versions'
          versions.setAttribute('aria-label', '此轮分支切换')
          const previous = action('‹', 'viewNode', siblings[Math.max(0, siblingIndex - 1)]!.id)
          previous.setAttribute('aria-label', '查看此轮的上一个分支'); previous.title = '查看此轮的上一个分支'
          previous.disabled = siblingIndex === 0 || state.loading
          const label = action(`${siblingIndex + 1} / ${siblings.length}`, 'locateNode', node.id)
          label.className = 'node-version-label'; label.title = '在分支总览中定位此轮'
          label.setAttribute('aria-label', `此轮有 ${siblings.length} 个分支，当前第 ${siblingIndex + 1} 个；在分支总览中定位`)
          const next = action('›', 'viewNode', siblings[Math.min(siblings.length - 1, siblingIndex + 1)]!.id)
          next.setAttribute('aria-label', '查看此轮的下一个分支'); next.title = '查看此轮的下一个分支'
          next.disabled = siblingIndex === siblings.length - 1 || state.loading
          versions.append(previous, label, next); actions.append(versions)
        }
        renderNodes.push(actions)
      }
      for (const run of progressRuns) {
        appendMarker(run.id)
        renderNodes.push(messageElement('user', run.input, false, run.images, run.files))
        if (isUnsuccessful(run)) {
          const label = document.createElement('p'); label.className = 'streaming-label'; label.setAttribute('role', 'status')
          label.textContent = `${run.status === 'failed' ? '运行失败' : run.status === 'cancelled' ? '已取消' : '意外中断'} · 已保留未完成内容`
          renderNodes.push(label)
        }
        appendTurn(run.id)
        if (!isUnsuccessful(run)) {
          const label = document.createElement('p'); label.className = 'streaming-label'; label.textContent = active(run) ? '正在生成 · 临时输出' : '已完成'
          renderNodes.push(label)
        }
      }
      if (state.pending && !state.pending.destination && !state.runs.some(item => item.id === state.pending?.runId)) renderNodes.push(messageElement('user', state.pending.input, true, state.pending.images, state.pending.files))
      // Move only changed siblings; protocol components retain their DOM and local state.
      let detached = turns.size - visibleTurns.size
      if (detached > 64) {
        for (const [id, turn] of turns) {
          if (visibleTurns.has(id)) continue
          turn.dispose()
          turns.delete(id)
          if (--detached <= 64) break
        }
      }
      const retainedNodes = new Set(renderNodes)
      for (const child of Array.from(transcript.childNodes)) if (!retainedNodes.has(child)) child.remove()
      let cursor: ChildNode | null = transcript.firstChild
      for (const node of renderNodes) {
        if (node === cursor) cursor = cursor.nextSibling
        else transcript.insertBefore(node, cursor)
      }
      while (cursor) { const next: ChildNode | null = cursor.nextSibling; cursor.remove(); cursor = next }
      restoreDialogue()
      if (focused?.isConnected && transcript.contains(focused)) focused.focus({ preventScroll: true })
      else if (focusedData) [...transcript.querySelectorAll('button')].find(button => JSON.stringify(button.dataset) === focusedData)?.focus({ preventScroll: true })
    },
    setProjectName(name) { get('small').textContent = name; element.setAttribute('aria-label', `${name} · 会话 ${(splitScopedId(pane.sessionId)?.id ?? pane.sessionId).slice(0, 8)}`) },
    dispose() {
      const scroll = panel.captureScroll()
      cancelFileLink(); fileView.dispose(); skillPicker?.dispose(); trajectory.dispose(); treeView.dispose(); resize?.disconnect(); listeners.abort()
      for (const turn of turns.values()) turn.dispose()
      turns.clear(); visibleTurns.clear(); markers.clear(); runsById.clear()
      return scroll
    },
  }
  panel.render()
  return panel
}
