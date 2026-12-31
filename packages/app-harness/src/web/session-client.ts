import { fileLimits, isFileRef, validateFileSelections } from '../core/project-files/domain.js'
import type { FileRef, FileSelection, FileSearch, FilePreview, FileContent, FileRenewal } from '../core/project-files/domain.js'
import { pendingFilesValid, pendingFileDrafts } from './file-client.js'
import type { RunnableModelSummary } from '@anybox/models'
import { canUseModel } from './models-client.js'
import type { Api, ApiError, PendingSubmission, RunEventView, RunView, RunSummaryPage, SessionView, NodeView, NodePage, SessionPosition, SessionViewMode,
  ContextCompactionStatusView, ContextCompactionView } from './client-types.js'
import type { SessionRef } from './workspace-layout.js'
import type { ProtocolViewSnapshot } from '../core/view/types.js'
import { getProtocolWebModule } from './protocols/modules.js'
import type { ImageRef } from './client-types.js'
import { applyImageRenewal, createImageUploads } from './image-client.js'
import { createDraftStore, draftFromInput, isImageRef } from './draft-client.js'
import type { DraftImage, DraftStore, DraftFile, MessageDraft } from './draft-client.js'
import type { ImageRenewal } from './image-client.js'
import { validateImageBatch } from '../core/image/limits.js'
import type { SessionDefaults } from '../core/session/domain.js'
import type { InboxSnapshot, InboxMessage, InboxAction } from '../core/run/inbox.js'
import { captureTarget, destination, exitWarning, inboxReceipt, inboxSubmissionValid, type ComposerDestination, type DraftTarget } from './inbox-client.js'
import type { QuestionAnswer } from '../core/run/questions.js'
import { splitScopedId } from './harness-client.js'
import { runFailureNotice } from './client-errors.js'
import { pendingQuestion, type PendingQuestion } from './user-questions.js'
import type { RunHint } from './run-change-client.js'
import { branchNode } from './conversation-tree.js'

export interface BrowserStorage { getItem(key: string): string | null; setItem(key: string, value: string): void }
export const pendingKey = 'anybox.web.v3.pending'
export interface PendingStore {
  get(id: string): PendingSubmission | undefined
  set(id: string, value: PendingSubmission | undefined): void
  entries(): readonly PendingSubmission[]
}
export function createPendingStore(storage: BrowserStorage): PendingStore {
  const entries = new Map<string, PendingSubmission>()
  try {
    const data: unknown = JSON.parse(storage.getItem(pendingKey) ?? '{}')
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      for (const [id, raw] of Object.entries(data)) {
        if (!raw || typeof raw !== 'object') continue
        const value = raw as Record<string, unknown>
        if (value.sessionId !== id || typeof value.input !== 'string' || typeof value.idempotencyKey !== 'string' ||
            (value.schemaVersion !== undefined && !Number.isSafeInteger(value.schemaVersion)) ||
            (value.runId !== undefined && typeof value.runId !== 'string') ||
            (value.modelId !== undefined && typeof value.modelId !== 'string') ||
            (value.parentNodeId !== undefined && value.parentNodeId !== null && typeof value.parentNodeId !== 'string')) continue
        const images = Array.isArray(value.images) ? value.images.filter(isImageRef) : []
        const invalidImages = value.invalidImages === true || (value.images !== undefined && (!Array.isArray(value.images) || images.length !== value.images.length)) || (![2, 3, 4].includes(Number(value.schemaVersion)) && images.length > 0)
        const protocolId = value.protocolId === undefined || typeof value.protocolId === 'string' ? value.protocolId : ''
        entries.set(id, { ...value, images, protocolId, ...(!pendingFilesValid(value as unknown as PendingSubmission) ? { invalidFiles: true } : {}), ...(invalidImages ? { invalidImages: true } : {}) } as unknown as PendingSubmission)
      }
    }
  } catch { /* A new submission still must be saved successfully before it is sent. */ }
  return {
    get: id => entries.get(id),
    entries: () => [...entries.values()],
    set(id, value) {
      const next = new Map(entries)
      if (value) next.set(id, value)
      else next.delete(id)
      storage.setItem(pendingKey, JSON.stringify(Object.fromEntries(next)))
      if (value) entries.set(id, value)
      else entries.delete(id)
    },
  }
}

export function isActive(run: RunView | undefined): boolean { return run?.status === 'running' || run?.status === 'cancelling' }
export function isUnsuccessful(run: RunView): boolean { return run.status === 'failed' || run.status === 'cancelled' || run.status === 'interrupted' }
export function isApiError(error: unknown): error is ApiError { return error instanceof Error && 'status' in error && 'code' in error }
const protocolViewIncompatibilityNotice = '协议展示版本不兼容，请将执行设备与 Anybox Harness 客户端一起升级。'
const questionUpgradeNotice = '无法安全识别这个提问，请升级执行设备上的 Anybox Harness 并刷新会话。'

/** A legacy ID must survive both URL normalization and the gateway's resource routing unchanged. */
function safeLegacyQuestionId(id: string): boolean {
  return typeof id === 'string' && Boolean(id.trim()) && id !== '.' && id !== '..' && !/[\\/\0]/.test(id) && !splitScopedId(id)
}

export type TraceLoadState = 'unloaded' | 'loading' | 'loaded' | 'failed'
export interface TraceLoading {
  readonly total: number
  readonly loaded: number
  readonly pending: number
  readonly failed: number
  readonly states: ReadonlyMap<string, TraceLoadState>
  readonly errors: ReadonlyMap<string, string>
}
export interface SessionSnapshot {
  readonly session?: SessionView
  readonly runs: readonly RunView[]
  readonly run?: RunView
  readonly position: SessionPosition
  readonly path: readonly NodeView[]
  readonly morePath: boolean
  readonly children: readonly NodeView[]
  readonly moreChildren: boolean
  readonly pending?: PendingSubmission
  readonly busy: boolean
  readonly loading: boolean
  readonly notice: string
  readonly defaultModelId?: string | null
  readonly savingDefaultModel?: boolean
  readonly draft: string
  readonly images: readonly DraftImage[]
  readonly files: readonly DraftFile[]
  readonly events: ReadonlyMap<string, readonly RunEventView[]>
  readonly expanded: ReadonlySet<string>
  readonly views: ReadonlyMap<string, ProtocolViewSnapshot>
  readonly traceLoading: TraceLoading
  /** Compaction of the viewed node; absent at the session start, while unknown, or when the device does not offer it. */
  readonly compaction?: ContextCompactionStatusView
  /** Loaded summaries by compaction id; `null` marks one that could not be read. */
  readonly summaries: ReadonlyMap<string, string | null>
  /** The submitted message is waiting for the device to summarize its parent. */
  readonly compacting: boolean
  /** Whether the current notice is the context-limit refusal, which offers its own next steps. */
  readonly contextLimit: boolean
  readonly inbox?: InboxSnapshot
  readonly destination: ComposerDestination
  /** Only the separate answer control can satisfy a question. */
  readonly question?: PendingQuestion
  readonly answering: boolean
}
export interface FileMention { readonly start: number; readonly end: number; readonly text: string }
/** The target and original chip are captured before a sidebar action can outlive its composer. */
export interface FileReferenceInput {
  readonly sessionId: string
  readonly parentNodeId: string | null
  readonly item: DraftFile
  readonly expectedItem?: DraftFile
  readonly mention?: FileMention
}
export function sameFileReference(a: DraftFile | undefined, b: DraftFile): boolean {
  return Boolean(a && a.id === b.id && JSON.stringify(a.selection) === JSON.stringify(b.selection) && a.file?.snapshotId === b.file?.snapshotId)
}
export type HistoryReader = (runId: string, query: URLSearchParams, signal: AbortSignal) => Promise<unknown>
export interface SessionController {
  readonly readHistory: HistoryReader
  snapshot(): SessionSnapshot
  attach(listener: () => void): void
  detach(): void
  refresh(): Promise<void>
  notifyChange(hint?: RunHint): void
  morePath(): Promise<void>
  setLive(connected: boolean): void
  setViewMode(mode: SessionViewMode): void
  setTraceViewport(ids: readonly string[]): void
  setTraceSearch(query: string): void
  retryTrace(id: string): void
  setModel(modelId: string): Promise<void>
  refreshDefaultModel(): Promise<void>
  setDefaultModel(modelId: string): Promise<void>
  protocolView(snapshot: ProtocolViewSnapshot): void
  incompatibleView(runId: string): void
  notifyCompaction(nodeId: string, state: string): void
  /** Summarize everything up to the viewed node. */
  compactContext(): Promise<void>
  cancelCompaction(): Promise<void>
  setDraft(value: string): void
  addImages(files: readonly File[]): void
  removeImage(id: string): void
  retryImage(id: string): void
  imagesChanged(): void
  setFiles(files: readonly DraftFile[]): void
  applyFileReference(input: FileReferenceInput): boolean
  searchFiles(query: string, signal: AbortSignal): Promise<FileSearch>
  previewFile(selection: Extract<FileSelection, { kind: 'project-file' }>, signal: AbortSignal): Promise<FilePreview>
  readFile(id: string, signal: AbortSignal): Promise<FileContent>
  fileMessage(error: unknown): string
  dispose(): void
  selectTarget(target: DraftTarget): void
  inboxAction(action: InboxAction): Promise<boolean>
  submit(intent?: 'default' | 'steer' | 'parallel' | 'continue'): Promise<void>
  cancel(id: string): Promise<void>
  answerQuestion(answer: string): Promise<void>
  toggleTrace(id: string): void
  navigate(id: string | null, draft?: string, images?: readonly ImageRef[], files?: readonly FileRef[]): Promise<void>
  focusRun(id: string): void
  moreChildren(): Promise<void>
  regenerate(node: NodeView): Promise<void>
}
export interface SessionEnvironment {
  readonly api: Api
  readonly pending: PendingStore
  readonly drafts?: DraftStore
  readonly uploadImage?: (sessionId: string, file: File, signal: AbortSignal) => Promise<ImageRef>
  readonly messageFor: (error: unknown) => string
  readonly newId: () => string
  readonly hidden: () => boolean
  readonly schedule: (callback: () => void, ms: number) => unknown
  readonly clear: (timer: unknown) => void
  readonly missing: (ref: SessionRef) => void
  readonly archived?: (ref: SessionRef) => void
  readonly models?: () => readonly RunnableModelSummary[]
  readonly position?: SessionPosition
  readonly savePosition?: (value: SessionPosition) => void
  /** Whether this Session's server delivers answers to ask_user; unknown or failed checks count as no. */
  readonly questions?: () => Promise<boolean>
  readonly inbox?: () => Promise<boolean | undefined>
}

/** One controller per Session. A view may detach while its already-issued write still settles. */
export function createSessionController(ref: SessionRef, env: SessionEnvironment): SessionController {
  type ListedRun = RunView & { readonly summary?: true }
  let session: SessionView | undefined, runs: readonly ListedRun[] = []
  const runsById = new Map<string, ListedRun>()
  const hints = new Map<string, number>()
  let paged = false, reconcile = false, childrenDirty = true
  const initialPosition = env.position ?? { viewNodeId: null }
  let position: SessionPosition = { ...initialPosition, viewMode: initialPosition.viewMode === 'runs' ? 'runs' : 'dialogue' }
  let pathNodes: readonly NodeView[] = [], children: readonly NodeView[] = [], childCursor: string | undefined
  let pathRuns = new Set<string | null>()
  const sameNodes = (a: readonly NodeView[], b: readonly NodeView[]) =>
    a === b || (a.length === b.length && a.every((node, index) => node.id === b[index]?.id))
  const setPath = (nodes: readonly NodeView[]) => {
    if (sameNodes(nodes, pathNodes)) return
    pathNodes = nodes
    pathRuns = new Set(nodes.map(node => node.sourceRunId))
  }
  let notice = '', busy = false, loading = true, locationScope = new AbortController()
  let followingInbox: string | undefined
  let selectedTarget: DraftTarget | undefined
  const leaveLocation = () => {
    followingInbox = undefined
    selectedTarget = undefined
    locationScope.abort()
    locationScope = new AbortController()
  }
  let defaultModelId: string | null | undefined, savingDefaultModel = false, defaultRead = 0
  let modelSelection: { readonly modelId: string; readonly promise: Promise<void> } | undefined
  let listener: (() => void) | undefined, generation = 0, timer: unknown, refreshJob: Promise<void> | undefined
  let refreshAgain = false, locationAgain = false, live = false, locationJob: Promise<void> | undefined
  const drafts = env.drafts ?? createDraftStore()
  const draftAt = (parent: string | null) => drafts.get(ref.sessionId, parent)
  const setDraftAt = (parent: string | null, draft: MessageDraft) => {
    try { drafts.set(ref.sessionId, parent, draft) }
    catch { notice = '浏览器无法保存草稿；请保持页面打开，发送前会再次保存待提交信息。' }
  }
  const reads = new Set<AbortController>()
  const views = new Map<string, ProtocolViewSnapshot>()
  const events = new Map<string, readonly RunEventView[]>(), expanded = new Set<string>()
  const eventRevisions = new Map<string, number>(), traceErrors = new Map<string, string>()
  const terminalTrace = new Set<string>()
  let traceViewport = new Set<string>(), traceSearch = '', traceActive = 0
  // Compaction: the durable status of the viewed node, live hints for any node, and summaries read on demand.
  let compaction: ContextCompactionStatusView | undefined, compactionNode: string | null = null, compactionSupported = true
  let compactionRead = 0, contextLimit = false, submittingParent: string | null | undefined
  const compactionHints = new Map<string, string>(), summaries = new Map<string, string | null>(), summaryReads = new Set<string>()
  interface TraceJob {
    readonly id: string
    readonly version: number
    readonly promise: Promise<void>
    readonly resolve: () => void
    readonly reject: (error: unknown) => void
    required: boolean
    started: boolean
  }
  const traceJobs = new Map<string, TraceJob>()
  const path = `/sessions/${encodeURIComponent(ref.sessionId)}`
  const pending = () => env.pending.get(ref.sessionId)
  const readOnly = () => !session || Boolean(session.archivedAt) || session.historyMode === 'dialogue-v1'
  const attached = () => listener !== undefined
  const emit = () => listener?.()
  let answering = false
  // Read ahead so a submission never waits on discovery; an unknown result does not declare the capability.
  let questionsSupported = false
  const checkQuestions = () => {
    if (!env.questions) return
    void env.questions().then(supported => { questionsSupported = supported === true }, () => { questionsSupported = false })
  }
  let inbox: InboxSnapshot | undefined, inboxSupported: boolean | undefined = env.inbox ? undefined : false
  const currentDestination = () => destination(position, runs, inbox, inboxSupported, draftAt(position.viewNodeId).target ?? selectedTarget)
  // A question on another branch never takes over the selected destination.
  const currentQuestion = () => {
    const selected = currentDestination().selected?.run?.id
    const here = runs.filter(run => run.history?.kind === 'tree' && run.history.parentNodeId === position.viewNodeId)
    return pendingQuestion(here, events, selected ?? position.focusedRunId)
  }
  const pinDraft = (draft: MessageDraft) => {
    if (!draft.target && inboxSupported && (draft.text || draft.files.length || draft.images.length)) {
      return { ...draft, target: captureTarget(currentDestination()) }
    }
    return draft
  }
  const uploads = createImageUploads({ sessionId: ref.sessionId, drafts, newId: env.newId, changed: emit,
    upload: (file, signal) => env.uploadImage ? env.uploadImage(ref.sessionId, file, signal) : Promise.reject(new Error('图片上传暂不可用。')),
    error: error => {
      notice = error instanceof Error && error.name === 'ImageAssetError' ? '最多添加 8 张图片，每张最多 10 MiB、总计 20 MiB。'
        : error instanceof Error ? error.message : env.messageFor(error)
    },
  })
  const remember = () => env.savePosition?.(position)
  const stopFollowing = () => {
    followingInbox = undefined
    if (position.follow) { position = { ...position, follow: undefined }; remember() }
  }
  const clearTimer = () => { if (timer !== undefined) env.clear(timer); timer = undefined }
  const invalidate = () => {
    generation++
    clearTimer()
    for (const request of reads) request.abort()
    reads.clear()
    cancelQueuedTrace()
  }
  const schedule = () => {
    clearTimer()
    if (attached() && !busy) timer = env.schedule(() => { void controller.refresh() }, live ? 30_000 : 5000)
  }
  const finishWrite = () => {
    busy = false
    emit()
    if (attached() && refreshAgain && !refreshJob) void controller.refresh()
    else { syncTraceReads(); schedule() }
  }
  const read = async <T>(url: string, version: number, scope?: AbortSignal): Promise<T> => {
    const abort = new AbortController()
    const signal = scope ? AbortSignal.any([abort.signal, scope]) : abort.signal
    reads.add(abort)
    try {
      const value = await env.api<T>(url, undefined, signal)
      if (generation !== version || !attached() || signal.aborted) throw new DOMException('Stale view', 'AbortError')
      return value
    } finally { reads.delete(abort) }
  }
  const adoptInbox = (value: InboxSnapshot) => {
    if (!Array.isArray(value?.inboxes) || !Array.isArray(value?.messages)) throw new Error('Invalid inbox')
    // Unchanged polling and ordinary Run events must not rebuild the transcript or its controls.
    if (!inbox || inbox.inboxes.length !== value.inboxes.length || inbox.messages.length !== value.messages.length ||
      value.inboxes.some((item, i) => item.id !== inbox!.inboxes[i]?.id || item.revision !== inbox!.inboxes[i]?.revision) ||
      value.messages.some((item, i) => item.id !== inbox!.messages[i]?.id || item.revision !== inbox!.messages[i]?.revision)) inbox = value
    const follow = position.follow
    if (follow) followingInbox ??= inbox.inboxes.find(item => item.activeRunId === follow.runId || item.id === follow.runId)?.id
  }
  const readInbox = async (version: number) => {
    if (!env.inbox || session?.historyMode === 'dialogue-v1') return
    try {
      const supported = inboxSupported ?? await env.inbox()
      if (generation !== version || !attached()) return
      inboxSupported = supported
      if (supported) adoptInbox(await read<InboxSnapshot>(`${path}/inbox`, version))
    } catch {
      if (generation === version && attached()) inbox = undefined
    }
  }
  const save = (value: PendingSubmission | undefined): boolean => {
    try { env.pending.set(ref.sessionId, value); return true }
    catch { notice = '浏览器无法保存待提交信息，请启用此页面的会话存储后重试。'; emit(); return false }
  }
  const encodeInput = (text: string, modelId: string | null | undefined, images: readonly ImageRef[] = [], fileCount = 0, expectedProtocol?: string | null) => {
    try { validateImageBatch(images) }
    catch { notice = '每次最多发送 8 张图片，每张最多 10 MiB、总计 20 MiB。请删减图片后重试。'; emit(); return undefined }
    const model = env.models?.().find(value => value.id === modelId)
    const protocolId = model?.parameters.protocolId ?? expectedProtocol ?? session?.protocolId
    if (expectedProtocol != null && expectedProtocol !== protocolId) {
      notice = '待提交消息使用的协议已与模型配置不一致。'; emit(); return undefined
    }
    const module = getProtocolWebModule(protocolId)
    if (!module) { notice = '此协议的输入组件尚不可用，请选择受支持的模型。'; emit(); return undefined }
    if (images.length && model && !model.effectiveCapabilities?.imageInput) { notice = '当前模型不支持图片，请切换模型或移除图片。'; emit(); return undefined }
    try { return { input: module.encodeInput(text, images.length, fileCount), protocolId: module.protocolId } }
    catch (error) { notice = error instanceof Error ? error.message : env.messageFor(error); emit(); return undefined }
  }
  const decodeView = (run: RunView, value: unknown): ProtocolViewSnapshot | undefined => {
    const module = getProtocolWebModule(run.protocolBinding?.protocolId)
    if (!module) { notice = '此协议的展示组件尚不可用。'; return undefined }
    if (value && typeof value === 'object' && 'viewSchemaVersion' in value && value.viewSchemaVersion !== 2) {
      notice = protocolViewIncompatibilityNotice
      return undefined
    }
    const decoded = module.decode(value)
    if (!decoded) notice = '协议展示记录不兼容，无法显示此运行。'
    return decoded
  }
  const readListing = async (version: number): Promise<readonly ListedRun[]> => {
    const values: ListedRun[] = [], cursors = new Set<string>()
    let cursor: string | undefined
    for (;;) {
      const url = `${path}/runs?summary=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
      const page = await read<RunSummaryPage | RunView[]>(url, version)
      // Older devices ignore the query and return complete Runs.
      if (Array.isArray(page)) {
        if (cursor) throw new Error('运行列表分页不一致。')
        paged = false
        return page
      }
      for (const row of page.runs) {
        const { inputPreview, ...facts } = row
        values.push({ ...facts, input: inputPreview, modelSnapshot: null, summary: true })
      }
      cursor = page.nextCursor
      if (cursor === undefined) { paged = true; return values }
      if (!cursor || !page.runs.length || cursors.has(cursor)) throw new Error('运行列表分页不一致。')
      cursors.add(cursor)
    }
  }
  const readRun = async (id: string, version: number): Promise<RunView> => {
    const run = await read<RunView>(`/runs/${encodeURIComponent(id)}`, version)
    if (run.id !== id || run.sessionId !== ref.sessionId) throw new Error('运行与当前会话不匹配。')
    return run
  }
  const adopt = (values: readonly ListedRun[]) => {
    let changed = false, added = false
    for (const value of values) {
      if (value.sessionId !== ref.sessionId) continue
      const previous = runsById.get(value.id)
      if (previous && previous.revision > value.revision) continue
      // Ownership changes can update the timestamp without advancing the event revision.
      // Protocol frames have their own revision and are reduced separately.
      if (previous && previous.revision === value.revision && (!previous.summary || value.summary) &&
        previous.status === value.status && previous.updatedAt === value.updatedAt &&
        previous.protocolBinding?.protocolId === value.protocolBinding?.protocolId &&
        previous.protocolBinding?.viewSchemaVersion === value.protocolBinding?.viewSchemaVersion) continue
      if (!isActive(value)) {
        if (value.resultNodeId && value.resultNodeId !== previous?.resultNodeId && value.history.kind === 'tree' &&
          value.history.parentNodeId === position.viewNodeId) childrenDirty = true
        if (isActive(previous) || views.get(value.id)?.status === 'provisional') terminalTrace.add(value.id)
        const followedResult = value.status === 'completed' && value.resultNodeId && position.follow?.runId === value.id &&
          position.viewNodeId === position.follow.parentNodeId
        // Keep the visible frame until the durable result can replace it without an empty render.
        if (views.get(value.id)?.status === 'provisional' && !followedResult && !unfinishedAtPosition(value)) views.delete(value.id)
      }
      runsById.set(value.id, value)
      changed = true
      added ||= !previous
    }
    // Creation time and ID are fixed at admission. A status update preserves the order.
    if (added) runs = [...runsById.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    else if (changed) runs = runs.map(run => runsById.get(run.id)!)
  }
  // The dialogue uses the original messages from the path. Branch labels alone never serve as editable input.
  const needsDetail = (run: ListedRun): boolean => Boolean(run.summary && (isActive(run) || unfinishedAtPosition(run) ||
    expanded.has(run.id) || position.follow?.runId === run.id || pathNodes.at(-1)?.sourceRunId === run.id ||
    position.viewMode === 'runs' && (position.focusedRunId === run.id || traceViewport.has(run.id) || traceSearch.trim())))
  const traceReady = (run: ListedRun): boolean => !needsDetail(run) && (eventRevisions.get(run.id) ?? -1) >= run.revision &&
    (!run.protocolBinding || Boolean(views.get(run.id) && (isActive(run) || views.get(run.id)?.status === 'committed')))
  const tracePriority = (id: string): number => {
    if (isActive(runsById.get(id))) return 0
    if (position.focusedRunId === id) return 1
    if (position.viewMode === 'runs' && traceViewport.has(id)) return 2
    if (pathRuns.has(id) || expanded.has(id)) return 3
    return 4
  }
  const unfinishedAtPosition = (run: RunView): boolean => isUnsuccessful(run) && run.history.kind === 'tree' && run.history.parentNodeId === position.viewNodeId
  const traceWanted = (run: RunView): boolean => isActive(run) || terminalTrace.has(run.id) || expanded.has(run.id) ||
    unfinishedAtPosition(run) || pathRuns.has(run.id) || (position.viewMode === 'runs' &&
      (run.id === position.focusedRunId || traceViewport.has(run.id) || Boolean(traceSearch.trim())))
  const traceLoading = (): TraceLoading => {
    const states = new Map<string, TraceLoadState>()
    let loaded = 0, failed = 0
    for (const run of runs) {
      const state = traceErrors.has(run.id) ? 'failed' : traceJobs.has(`${generation}:${run.id}`) ? 'loading' : traceReady(run) ? 'loaded' : 'unloaded'
      states.set(run.id, state)
      if (state === 'loaded') loaded++
      if (state === 'failed') failed++
    }
    return { total: runs.length, loaded, pending: runs.length - loaded - failed, failed, states, errors: new Map(traceErrors) }
  }
  const cancelQueuedTrace = () => {
    for (const [key, job] of traceJobs) {
      if (job.started || (job.version === generation && attached() && !env.hidden() && (job.required || traceWanted(runsById.get(job.id)!)))) continue
      traceJobs.delete(key)
      job.reject(new DOMException('Stale trajectory read', 'AbortError'))
    }
  }
  const readTrace = async (job: TraceJob) => {
    let run = runsById.get(job.id)
    if (!run) return
    if (needsDetail(run)) {
      const detail = await readRun(run.id, job.version)
      if (detail.revision < run.revision) throw new Error('运行详情尚未同步。')
      adopt([detail])
      run = runsById.get(job.id)!
      if (env.hidden() || (!job.required && !traceWanted(run))) return
    }
    if (isActive(run) || (eventRevisions.get(run.id) ?? -1) < run.revision) {
      const prior = events.get(run.id) ?? []
      const loaded = await read<readonly RunEventView[]>(`/runs/${encodeURIComponent(run.id)}/events?afterSeq=${prior.at(-1)?.seq ?? 0}`, job.version)
      // An overlapping poll/SSE refresh must not append an event twice.
      if (loaded.length) {
        const seen = new Set(prior.map(event => event.seq))
        const extra = loaded.filter(event => !seen.has(event.seq))
        if (extra.length) events.set(run.id, [...prior, ...extra].sort((a, b) => a.seq - b.seq))
      } else if (!events.has(run.id)) events.set(run.id, prior)
      eventRevisions.set(run.id, run.revision)
    }
    const current = runsById.get(job.id)
    // Clearing search only stops work that has not started; do not begin its next read.
    if (env.hidden() || (!job.required && (!current || !traceWanted(current)))) return
    if (current?.protocolBinding && views.get(current.id)?.status !== 'committed') {
      const view = decodeView(current, await read<unknown>(`/runs/${encodeURIComponent(current.id)}/view`, job.version))
      if (!view) throw new Error(notice || '轨迹展示记录暂不可用。')
      controller.protocolView(view)
    }
    if (current && traceReady(current)) terminalTrace.delete(current.id)
  }
  const pumpTrace = () => {
    cancelQueuedTrace()
    if (!attached() || busy || env.hidden()) return
    const queued = [...traceJobs.values()].filter(job => !job.started && job.version === generation)
      .sort((a, b) => tracePriority(a.id) - tracePriority(b.id))
    while (traceActive < 2 && queued.length) {
      const job = queued.shift()!
      if (traceJobs.get(`${job.version}:${job.id}`) !== job || job.version !== generation || !attached() || busy || env.hidden()) continue
      job.started = true
      traceActive++
      void readTrace(job).then(job.resolve, error => {
        if (job.version === generation && attached() && !(error instanceof Error && error.name === 'AbortError')) traceErrors.set(job.id, env.messageFor(error))
        job.reject(error)
      }).finally(() => {
        traceJobs.delete(`${job.version}:${job.id}`)
        traceActive--
        pumpTrace()
        if (job.version === generation) emit()
      })
    }
  }
  const loadTrace = (id: string, version: number, required = true): Promise<void> => {
    if (env.hidden()) return Promise.resolve()
    const run = runsById.get(id)
    if (!run) return Promise.resolve()
    if (!isActive(run) && traceReady(run)) {
      terminalTrace.delete(id)
      traceErrors.delete(id)
      return Promise.resolve()
    }
    const key = `${version}:${id}`, existing = traceJobs.get(key)
    if (existing) { existing.required ||= required; return existing.promise }
    if (!required && traceErrors.has(id)) return Promise.resolve()
    if (required) traceErrors.delete(id)
    let resolve!: () => void, reject!: (error: unknown) => void
    const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no })
    traceJobs.set(key, { id, version, required, started: false, promise, resolve, reject })
    // Background callers need no unhandled-rejection side channel on detach.
    void promise.catch(() => {})
    if (traceActive < 2) pumpTrace()
    return promise
  }
  const syncTraceReads = () => {
    cancelQueuedTrace()
    syncSummaries()
    if (!attached() || busy || env.hidden()) return
    // Active reads are polled by refresh; viewport changes must not create a hot loop.
    const missing = runs.filter(run => traceWanted(run) && !traceReady(run))
    for (const run of missing.sort((a, b) => tracePriority(a.id) - tracePriority(b.id))) void loadTrace(run.id, generation, false)
    pumpTrace()
  }
  const compactionPath = (nodeId: string) => `${path}/nodes/${encodeURIComponent(nodeId)}/compaction`
  const readCompaction = async (): Promise<void> => {
    const nodeId = position.viewNodeId, request = ++compactionRead
    if (nodeId !== compactionNode) { compaction = undefined; compactionNode = nodeId }
    if (nodeId === null || !compactionSupported || !session || session.historyMode === 'dialogue-v1') { compaction = undefined; return }
    try {
      const status = await read<ContextCompactionStatusView>(compactionPath(nodeId), generation)
      if (request !== compactionRead || position.viewNodeId !== nodeId) return
      compaction = status && ['none', 'running', 'completed', 'failed'].includes(status.state) ? status : undefined
    } catch (error) {
      // A superseded read keeps the last known status until the next location read.
      if (request !== compactionRead || !attached() || (error instanceof Error && error.name === 'AbortError')) return
      // An execution device from before this route simply offers no compaction.
      if (isApiError(error) && error.status === 404 && error.code === 'not-found') compactionSupported = false
      compaction = undefined
    }
    emit()
  }
  /** Summaries shown in the visible dialogue or the focused trajectory are read once each. */
  const syncSummaries = () => {
    if (!attached() || env.hidden()) return
    for (const run of runs) {
      const id = run.compactionId
      if (!id || summaries.has(id) || summaryReads.has(id)) continue
      const here = run.history.kind === 'tree' && run.history.parentNodeId === position.viewNodeId && (isActive(run) || isUnsuccessful(run))
      if (!pathRuns.has(run.id) && !here && !(position.viewMode === 'runs' && (run.id === position.focusedRunId || expanded.has(run.id) || traceViewport.has(run.id)))) continue
      summaryReads.add(id)
      const version = generation
      void read<ContextCompactionView>(`${path}/compactions/${encodeURIComponent(id)}`, version)
        .then(value => { summaries.set(id, typeof value.summary === 'string' ? value.summary : null) },
          error => { if (!(error instanceof Error && error.name === 'AbortError')) summaries.set(id, null) })
        .finally(() => { summaryReads.delete(id); if (version === generation) emit() })
    }
  }
  const readPath = async (nodeId: string | null, version: number, limit = 20): Promise<readonly NodeView[]> => {
    if (paged && nodeId === null) return []
    const url = `${path}/nodes/${encodeURIComponent(nodeId ?? 'root')}/path${paged ? `?limit=${limit}` : ''}`
    const nodes = await read<readonly NodeView[]>(url, version, locationScope.signal)
    if (paged) {
      let expected = nodeId
      const seen = new Set<string>()
      for (let i = nodes.length - 1; i >= 0; i--) {
        const node = nodes[i]!
        if (node.sessionId !== ref.sessionId || node.id !== expected || seen.has(node.id)) throw new Error('会话路径不一致。')
        seen.add(node.id)
        expected = node.parentId
      }
      if (!nodes.length || (expected !== null && seen.has(expected))) throw new Error('会话路径不一致。')
    }
    return nodes
  }
  const readEarlier = async (nodeId: string) => {
    const version = generation, location = locationScope.signal, current = pathNodes
    try {
      const earlier = await readPath(nodeId, version)
      if (location.aborted || current !== pathNodes) return
      const known = new Set(current.map(node => node.id))
      if (earlier.some(node => known.has(node.id)) || (earlier[0]?.parentId && known.has(earlier[0].parentId))) throw new Error('会话路径不一致。')
      setPath([...earlier, ...current])
      notice = ''
      syncTraceReads()
    } catch (error) {
      if (version !== generation || location.aborted || !attached()) return
      notice = env.messageFor(error)
    }
    emit()
  }
  const indexedBranches = () => paged && session?.historyMode === 'native-local-v1'
  const readChildren = async (nodeId: string | null, version: number, cursor?: string, count = 50): Promise<NodePage> => {
    if (!indexedBranches()) {
      return read<NodePage>(`${path}/nodes?parentNodeId=${encodeURIComponent(nodeId ?? 'root')}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, version, locationScope.signal)
    }
    const nodes: NodeView[] = []
    for (const run of runs) {
      if (run.history.kind !== 'tree' || run.history.parentNodeId !== nodeId) continue
      const node = branchNode(run)
      if (!node) continue
      if (nodes.length === count) return { nodes, nextCursor: nodes.at(-1)!.id }
      nodes.push(node)
    }
    return { nodes }
  }
  const readLocation = async (append = false): Promise<void> => {
    const version = generation, location = locationScope.signal, nodeId = position.viewNodeId
    const retain = paged && !loading && (pathNodes.at(-1)?.id ?? null) === nodeId
    // Immutable nodes can be retained until another Run produces a sibling here.
    if (retain && !append && !childrenDirty) { void readCompaction(); return }
    const cursor = indexedBranches() ? undefined : append ? childCursor : retain ? children.at(-1)?.id : undefined
    try {
      const nodes = append || retain ? pathNodes : await readPath(nodeId, version)
      if (location.aborted) return
      const page = await readChildren(nodeId, version, cursor, append ? children.length + 50 : retain ? Math.max(50, children.length) : 50)
      if (version !== generation || location.aborted) return
      setPath(nodes)
      if (cursor) { if (page.nodes.length) children = [...children, ...page.nodes] }
      else if (!sameNodes(children, page.nodes)) children = page.nodes
      childCursor = page.nextCursor
      childrenDirty = false
      // Expose paged messages immediately. The same two-slot queue fills in their native views.
      if (!paged) for (const node of nodes) {
        const run = node.sourceRunId ? runsById.get(node.sourceRunId) : undefined
        if (run?.protocolBinding && views.get(run.id)?.status !== 'committed') await loadTrace(run.id, version)
      }
      if (location.aborted) return
      loading = false
      void readCompaction()
    } catch (error) {
      if (version !== generation || location.aborted || !attached()) return
      if (isApiError(error) && error.status === 404 && nodeId !== null) {
        position = { viewNodeId: null, viewMode: position.viewMode }
        remember()
        setPath([]); children = []; childCursor = undefined
        notice = '原查看节点不存在，请从会话起点选择分支。'
      } else notice = env.messageFor(error)
      loading = false
    }
    emit()
  }
  const followResult = async () => {
    const chain = followingInbox && inbox?.inboxes.find(item => item.id === followingInbox)
    if (!position.follow && chain && !loading && !locationJob) {
      const active = chain.activeRunId && runsById.get(chain.activeRunId)
      if (chain.currentNodeId !== position.viewNodeId && chain.currentNodeId !== null) {
        // A queue can finish several Runs between two notifications. Its server cursor is authoritative.
        const id = followingInbox
        const location = locationScope.signal, version = generation, node = chain.currentNodeId
        const page = await readPath(node, version)
        if (location.aborted || followingInbox !== id) return
        const childrenPage = await readChildren(node, version)
        if (location.aborted || followingInbox !== id) return
        leaveLocation()
        followingInbox = id
        position = { viewNodeId: node, viewMode: position.viewMode }
        setPath(page)
        children = childrenPage.nodes; childCursor = childrenPage.nextCursor; childrenDirty = false
        remember(); emit(); void readCompaction()
      }
      if (active && isActive(active) && active.history.kind === 'tree' && active.history.parentNodeId === position.viewNodeId) {
        position = { ...position, focusedRunId: active.id, follow: { runId: active.id, parentNodeId: position.viewNodeId } }
        remember(); emit()
      }
      if (!chain.activeRunId && !inbox?.messages.some(item => item.inboxId === chain.id && item.delivery === 'queue')) followingInbox = undefined
    }
    const follow = position.follow
    if (!follow || position.viewNodeId !== follow.parentNodeId) return
    const run = runsById.get(follow.runId)
    if (!run || isActive(run)) return
    if (locationJob) { locationAgain = true; return }
    if (run.status === 'completed' && run.resultNodeId) {
      const version = generation, location = locationScope.signal, nodeId = run.resultNodeId
      const current = () => attached() && version === generation && !location.aborted &&
        position.follow === follow && position.viewNodeId === follow.parentNodeId
      const job = (async () => {
        try {
          const suffix = await readPath(nodeId, version, 1)
          if (!current()) return
          if (paged && suffix[0]?.parentId !== follow.parentNodeId) throw new Error('会话路径不一致。')
          const nodes = paged ? [...pathNodes, ...suffix] : suffix
          const page = await readChildren(nodeId, version)
          if (!current()) return
          // Position and content become visible together; user navigation or typing cancels this follow.
          const inboxId = followingInbox
          leaveLocation()
          followingInbox = inboxId
          if (views.get(run.id)?.status === 'provisional') views.delete(run.id)
          position = { viewNodeId: nodeId, viewMode: position.viewMode }
          setPath(nodes)
          children = page.nodes
          childCursor = page.nextCursor
          childrenDirty = false
          loading = false
          notice = ''
          remember()
          emit()
          void readCompaction()
        } catch (error) {
          if (!current()) return
          notice = env.messageFor(error)
          emit()
        }
      })()
      locationJob = job
      await job
      finishLocation(job)
      if (followingInbox && !position.follow) await followResult()
    }
    else {
      const failure = runFailureNotice(run.errorCategory, run.error)
      notice = run.status === 'cancelled' ? '本次运行已取消。' : run.status === 'interrupted' ? '本次运行意外中断，请重新发送。' : `本次运行失败${failure ? `：${failure}` : '，请检查模型配置后重试。'}`
      position = { ...position, follow: undefined }; remember()
    }
  }
  const finishLocation = (job: Promise<void>) => {
    if (locationJob !== job) return
    locationJob = undefined
    if (locationAgain) { locationAgain = false; void controller.refresh() }
  }
  const restoreUnaccepted = (submission: PendingSubmission) => {
    const parent = submission.parentNodeId ?? null
    const current = draftAt(parent), restored = { ...draftFromInput(submission.input, submission.images), files: pendingFileDrafts(submission) }
    // A user may have typed another draft while the uncertain submission was retained.
    const text = !current.text || current.text === restored.text ? restored.text
      : !restored.text ? current.text : `${restored.text}\n\n${current.text}`
    const originalIds = new Set(restored.images.map(image => image.image!.assetId))
    const images = [...restored.images.map(image => current.images.find(value => value.image?.assetId === image.image!.assetId) ?? image),
      ...current.images.filter(image => !image.image || !originalIds.has(image.image.assetId))]
    if (submission.invalidImages && !images.some(image => image.id === 'invalid-pending-image')) {
      images.push({ id: 'invalid-pending-image', name: '待恢复图片', status: 'failed', byteLength: 0, error: '图片信息不兼容，请移除后重新添加。' })
    }
    const fileIds = new Set(restored.files.map(file => file.id))
    const files = [...restored.files, ...current.files.filter(file => !fileIds.has(file.id))]
    const target = current.target ?? (submission.onlyIfIdle ? { kind: 'idle' as const } : submission.destination?.runId ? { kind: 'run' as const, id: submission.destination.runId }
      : submission.destination?.inboxId ? { kind: 'inbox' as const, id: submission.destination.inboxId } : undefined)
    setDraftAt(parent, { text, images, files, ...(target ? { target } : {}) })
    if (pending()?.idempotencyKey === submission.idempotencyKey) save(undefined)
    return Boolean(current.text && current.text !== restored.text) || images.length > restored.images.length || files.length > restored.files.length
  }
  const acceptedInbox = (submission: PendingSubmission, receipt: InboxMessage, location?: AbortSignal) => {
    if (!inboxReceipt(receipt, submission)) throw new Error('消息回执不匹配，请重新查询。')
    if (pending()?.idempotencyKey === submission.idempotencyKey) {
      if (!save(undefined)) return
      notice = ''
    }
    if (location && !location.aborted && position.viewNodeId === submission.parentNodeId) {
      followingInbox = receipt.inboxId
      const runId = submission.destination?.runId
      if (runId) {
        position = { ...position, focusedRunId: runId, follow: { runId, parentNodeId: position.viewNodeId } }
        remember()
      }
      selectedTarget = undefined
    }
    refreshAgain = true
  }
  // Inbox messages and direct Runs have separate idempotency domains. Never retry an uncertain
  // message through the Run endpoint, including when a device has been downgraded.
  const findInbox = async (submission: PendingSubmission, version: number) => {
    if (!inboxSupported || !inboxSubmissionValid(submission)) {
      notice = '无法核对待提交消息，请检查设备版本并刷新会话。'
      return true
    }
    try {
      const receipt = await read<InboxMessage>(`${path}/inbox/by-key/${encodeURIComponent(submission.idempotencyKey)}`, version)
      acceptedInbox(submission, receipt)
      return true
    } catch (error) {
      if (isApiError(error) && error.status === 404 && error.code === 'inbox-not-found') return false
      throw error
    }
  }
  const submitStored = async (submission: PendingSubmission, followLocation?: AbortSignal) => {
    if (busy) return
    if (session?.archivedAt) { notice = '会话已归档，请先恢复后再继续。'; emit(); return }
    if (submission.invalidFiles || !pendingFilesValid(submission)) { notice = '待提交文件引用无效，请移除后重新添加。'; emit(); return }
    if (submission.invalidImages) { notice = '待提交图片信息不兼容，请移除后重新添加。'; emit(); return }
    if ((submission.schemaVersion === 4 || submission.destination) && (!inboxSubmissionValid(submission) || !inboxSupported)) {
      notice = '待提交消息的目标不可用，请刷新会话。'; emit(); return
    }
    const expectedProtocol = submission.protocolId ?? session?.protocolId
    const encoded = submission.destination?.delivery === 'steer' ? { input: submission.input } : encodeInput(submission.input, submission.modelId, submission.images, submission.files?.length || submission.fileSelections?.length || 0, expectedProtocol)
    if (encoded === undefined) {
      // Existing submissions reach here only after their key was confirmed unaccepted.
      const combined = restoreUnaccepted(submission)
      notice += ' 待提交内容已恢复到原对话位置的草稿。'
      if (combined) notice += ' 该位置的新草稿也已同时保留，请确认内容后发送。'
      emit()
      return
    }
    busy = true
    invalidate()
    notice = ''; contextLimit = false
    submittingParent = submission.parentNodeId ?? null
    emit()
    try {
      if (submission.fileSelections?.length && !submission.files?.length) {
        notice = '正在准备文件快照…'; emit()
        const files = await env.api<readonly FileRef[]>(`${path}/project-files/prepare`, { preparationKey: submission.preparationKey, selections: submission.fileSelections })
        if (!Array.isArray(files) || files.length !== submission.fileSelections.length || !files.every(isFileRef)) throw new Error('文件快照返回信息无效。')
        submission = { ...submission, files }
        // Never submit before the immutable identities are durably saved in the browser.
        if (!save(submission)) return
      }
      if (submission.files?.length) {
        const renewal = await env.api<FileRenewal>(`${path}/project-files/renew`, { snapshotIds: submission.files.map(file => file.snapshotId) })
        if (renewal.invalid.length) throw Object.assign(new Error('文件快照已失效，请更新为当前文件。'), { status: 409, code: 'file-expired' })
      }
      notice = ''; emit()
      if (submission.images?.length) {
        const renewed = await env.api<ImageRenewal>(`${path}/images/renew`, { assetIds: submission.images.map(image => image.assetId) })
        applyImageRenewal(drafts, ref.sessionId, renewed)
        if (renewed.invalid.length) throw Object.assign(new Error('图片已失效，请重新添加。'), { status: 409, code: 'asset-expired' })
      }
      const payload = {
        input: encoded.input, idempotencyKey: submission.idempotencyKey,
        ...(submission.files?.length ? { files: submission.files.map(file => ({ snapshotId: file.snapshotId })) } : {}),
        ...(submission.images?.length ? { images: submission.images.map(image => ({ assetId: image.assetId })) } : {}),
        ...(submission.modelId !== undefined ? { modelId: submission.modelId } : {}),
        ...((submission.questions ?? questionsSupported) ? { questions: true } : {}),
      }
      if (submission.destination) {
        const { delivery, inboxId, runId } = submission.destination
        const target = delivery === 'steer' ? { delivery, runId, input: encoded.input, idempotencyKey: submission.idempotencyKey }
          : { delivery, ...(runId ? { runId } : { inboxId }), ...payload }
        const receipt = await env.api<InboxMessage>(`${path}/inbox`, target)
        acceptedInbox(submission, receipt, followLocation)
        return
      }
      const accepted = await env.api<RunView>(`${path}/runs`, {
        ...payload, parentNodeId: submission.parentNodeId, ...(submission.onlyIfIdle === true ? { onlyIfIdle: true } : {}),
      })
      if (accepted.sessionId !== ref.sessionId) throw new Error('session mismatch')
      adopt([accepted])
      refreshAgain = true
      expanded.add(accepted.id)
      if (followLocation && !followLocation.aborted && position.viewNodeId === submission.parentNodeId) {
        followingInbox = selectedTarget = undefined
        position = { ...position, focusedRunId: accepted.id, follow: { runId: accepted.id, parentNodeId: submission.parentNodeId! } }
        remember()
      }
      if (pending()?.idempotencyKey === submission.idempotencyKey) save(undefined)
    } catch (error) {
      notice = env.messageFor(error)
      if (submission.destination && (!isApiError(error) || error.status >= 500)) refreshAgain = true
      contextLimit = isApiError(error) && error.code === 'context-window-exceeded'
      if (isApiError(error) && (error.code === 'session-archived' || error.code.startsWith('inbox-') && error.status < 500 ||
        submission.destination && error.status < 500 && error.code !== 'project-unavailable')) {
        restoreUnaccepted(submission); refreshAgain = true
      } else if (isApiError(error) && error.status < 500 && error.code !== 'project-unavailable') {
        const parent = submission.parentNodeId ?? null
        if (!draftAt(parent).text && !draftAt(parent).images.length && !draftAt(parent).files.length) {
          const restored = { ...draftFromInput(submission.input, submission.images), files: pendingFileDrafts(submission).map((file, index) =>
            error.fileIndex === index || (error.code === 'file-expired' && file.selection?.kind === 'snapshot') ? { ...file, error: env.messageFor(error) } : file) }
          setDraftAt(parent, error.code === 'asset-expired' ? { ...restored, images: restored.images.map(image => ({ ...image, status: 'expired', error: '图片已失效，请移除后重新添加。' })) } : restored)
        }
        if (pending()?.idempotencyKey === submission.idempotencyKey) save(undefined)
      }
    } finally { submittingParent = undefined; finishWrite(); void readCompaction(); checkQuestions() }
  }
  const recover = async (version: number) => {
    const submission = pending()
    if (!submission || busy) return
    if (submission.destination || submission.schemaVersion === 4) {
      if (await findInbox(submission, version)) return
      if (session?.archivedAt) restoreUnaccepted(submission)
      else notice = '尚未确认这条消息，请核对后重试提交。'
      return
    }
    let existing: RunView | undefined
    try { existing = await read<RunView>(`${path}/runs/by-key/${encodeURIComponent(submission.idempotencyKey)}`, version) }
    catch (error) { if (!isApiError(error) || error.status !== 404) throw error }
    if (existing) { adopt([existing]); save(undefined) }
    else if (session?.archivedAt) {
      restoreUnaccepted(submission)
      notice = '会话已归档，未接受的消息已保留为草稿。恢复后可继续。'
    }
    else if (session?.historyMode === 'dialogue-v1' || ![1, 2, 3].includes(submission.schemaVersion ?? 0) || submission.invalidImages || submission.invalidFiles || submission.parentNodeId === undefined || (env.models && submission.modelId === undefined)) {
      notice = session?.historyMode === 'dialogue-v1' ? '旧版会话仅供查看。待提交消息已恢复为草稿；请新建原生会话。' : '旧版待提交消息尚未被接受，已保留输入。请选定对话位置与模型后确认发送。'
      if (!draftAt(position.viewNodeId).text && !draftAt(position.viewNodeId).images.length && !draftAt(position.viewNodeId).files.length) {
        const restored = { ...draftFromInput(submission.input, submission.images), files: pendingFileDrafts(submission) }
        setDraftAt(position.viewNodeId, submission.invalidImages ? { ...restored, images: [...restored.images, { id: 'invalid-pending-image', name: '待恢复图片', status: 'failed', byteLength: 0, error: '图片信息不兼容，请移除后重新添加。' }] } : restored)
      }
      save(undefined)
    } else await submitStored(submission)
  }
  /** The Run keeps waiting until the device saves the answer as the call's result. */
  const answer = async (question: PendingQuestion | undefined, text: string): Promise<void> => {
    const value = text.trim()
    if (!question || !value || answering) return
    const { requestId, operationId } = question
    if (operationId === undefined ? question.legacyAmbiguous || !safeLegacyQuestionId(requestId)
      : typeof operationId !== 'string' || !operationId.trim()) {
      notice = questionUpgradeNotice; emit(); return
    }
    answering = true; notice = ''; emit()
    try {
      const base = `/runs/${encodeURIComponent(question.runId)}/questions`
      const confirmed = operationId === undefined
        ? await env.api<QuestionAnswer>(`${base}/${encodeURIComponent(requestId)}/answer`, { answer: value })
        : await env.api<QuestionAnswer>(`${base}/answer`, { operationId, answer: value })
      if (!confirmed || confirmed.operationId !== operationId || confirmed.requestId !== requestId || confirmed.answer !== value) {
        notice = '回答确认与提交内容不符，请刷新会话查看提问状态。'; return
      }
    } catch (error) {
      const code = isApiError(error) ? error.code : undefined
      notice = code === 'question-answered' ? '这个提问已在其他地方回答。'
        : code === 'question-ambiguous' ? questionUpgradeNotice
        : code === 'question-not-pending' ? '这个提问已经结束，无需再回答。' : env.messageFor(error)
    } finally {
      answering = false; refreshAgain = true; emit()
      if (!env.hidden()) void controller.refresh()
    }
  }
  // Limit simultaneous detail reads across every Turn in this panel, including queued automatic loads.
  const historyQueue = new Set<() => void>()
  let historyActive = 0
  const readHistory: HistoryReader = async (id, query, signal) => {
    const version = generation, abort = new AbortController()
    const cancel = () => abort.abort()
    if (!attached() || !views.has(id) || signal.aborted) throw new DOMException('Stale view', 'AbortError')
    signal.addEventListener('abort', cancel, { once: true })
    reads.add(abort)
    let acquired = false
    try {
      if (historyActive >= 2) {
        await new Promise<void>((resolve, reject) => {
          const stop = () => { historyQueue.delete(start); reject(new DOMException('Stale view', 'AbortError')) }
          const start = () => {
            historyQueue.delete(start)
            abort.signal.removeEventListener('abort', stop)
            historyActive++
            acquired = true
            resolve()
          }
          historyQueue.add(start)
          abort.signal.addEventListener('abort', stop, { once: true })
        })
      } else { historyActive++; acquired = true }
      abort.signal.throwIfAborted()
      const value = await env.api<unknown>(`/runs/${encodeURIComponent(id)}/view?${query}`, undefined, abort.signal)
      if (version !== generation || !attached() || abort.signal.aborted) throw new DOMException('Stale view', 'AbortError')
      return value
    } finally {
      reads.delete(abort)
      signal.removeEventListener('abort', cancel)
      if (acquired) { historyActive--; historyQueue.values().next().value?.() }
    }
  }
  const readChanges = async (changes: readonly [string, number][], version: number): Promise<RunView[] | undefined> => {
    const updated: RunView[] = []
    for (const [id, revision] of changes) {
      const previous = runsById.get(id)
      if (previous && previous.revision >= revision && !isActive(previous)) continue
      try {
        const run = await readRun(id, version)
        if (run.revision < revision) return
        updated.push(run)
      } catch (error) {
        if (version !== generation || !attached()) throw error
        return // A missing, stale or inconsistent hint requires a normal reconciliation.
      }
    }
    return updated
  }
  const refresh = (hint?: RunHint): Promise<void> => {
    if (!attached()) return Promise.resolve()
    if (!hint) { clearTimer(); reconcile = true }
    else hints.set(hint.runId, Math.max(hint.revision, hints.get(hint.runId) ?? 0))
    pumpTrace()
    if (busy) { refreshAgain = true; return Promise.resolve() }
    if (refreshJob) { refreshAgain = true; return refreshJob }
    refreshJob = Promise.resolve().then(async () => {
      do {
        refreshAgain = false
        const version = generation
        const targeted = !reconcile && session && !loading && !pending() && hints.size > 0 && hints.size <= 8 &&
          !(session.title === null && runs.length === 0)
        const changes = [...hints]
        hints.clear()
        reconcile = false
        try {
          const updated = targeted ? await readChanges(changes, version) : undefined
          if (version !== generation || !attached()) continue
          if (updated) adopt(updated)
          else {
            const currentSession = await read<SessionView>(path, version)
            if (currentSession.projectId !== ref.projectId) { env.missing(ref); return }
            const becameArchived = Boolean(session && !session.archivedAt && currentSession.archivedAt)
            session = currentSession
            if (becameArchived && env.archived) {
              // Reconcile uncertainty before closing; a failed read leaves pending input intact.
              try { await recover(version) }
              finally { if (version === generation && attached()) env.archived(ref) }
              return
            }
            const listing = await readListing(version)
            if (version !== generation || !attached()) continue
            adopt(listing)
          }
          await readInbox(version)
          if (version !== generation || !attached()) continue
          // A display failure must not prevent pending reconciliation or following a successful result.
          const affected = updated ? updated.map(run => runsById.get(run.id)!) : runs
          await Promise.allSettled(affected.filter(run => isActive(run) || terminalTrace.has(run.id) || expanded.has(run.id) ||
            unfinishedAtPosition(run)).map(run => loadTrace(run.id, version)))
          if (version !== generation || !attached()) continue
          if (!updated || childrenDirty) {
            if (locationJob) locationAgain = true
            else await readLocation()
          }
          if (version !== generation || !attached()) continue
          syncTraceReads()
          if (!updated) await recover(version)
          if (version === generation && attached()) await followResult()
        } catch (error) {
          if (version === generation && attached()) {
            if (isApiError(error) && error.status === 404 && !session) env.missing(ref)
            else { loading = false; notice = env.messageFor(error) }
          }
        }
      } while (refreshAgain && attached() && !busy)
    }).finally(() => {
      refreshJob = undefined
      syncTraceReads()
      emit()
      if (timer === undefined) schedule()
    })
    return refreshJob
  }
  const controller: SessionController = {
    readHistory,
    snapshot: () => ({ session, runs, inbox, destination: currentDestination(), run: position.focusedRunId ? runsById.get(position.focusedRunId) : undefined, position,
      path: pathNodes, morePath: Boolean(pathNodes[0]?.parentId), children, moreChildren: Boolean(childCursor), pending: pending(), busy, loading, notice, defaultModelId, savingDefaultModel,
      draft: draftAt(position.viewNodeId).text, images: draftAt(position.viewNodeId).images, files: draftAt(position.viewNodeId).files, events, expanded, views, traceLoading: traceLoading(),
      ...(compaction && compactionNode === position.viewNodeId ? { compaction } : {}), summaries,
      compacting: busy && typeof submittingParent === 'string' && compactionHints.get(submittingParent) === 'running', contextLimit,
      ...(() => { const question = currentQuestion(); return question ? { question } : {} })(), answering }),
    attach(value) { listener = value; session = undefined; loading = true; invalidate(); checkQuestions(); void controller.refresh() },
    detach() {
      listener = undefined
      defaultRead++; compactionRead++
      compactionHints.clear(); summaryReads.clear()
      invalidate()
      leaveLocation()
      for (const [id, view] of views) if (view.status === 'provisional') views.delete(id)
      position = { ...position, follow: undefined }
      remember()
      refreshAgain = false
      locationAgain = false
      hints.clear()
    },
    notifyChange(hint) {
      if (!attached()) return
      if (env.hidden()) { refreshAgain = true; return }
      void refresh(hint)
    },
    setLive(connected) {
      if (!connected) { emit() }
      live = connected
      if (!refreshJob) schedule()
    },
    setViewMode(mode) {
      position = { ...position, viewMode: mode }
      remember()
      syncTraceReads()
      emit()
    },
    setTraceViewport(ids) {
      const next = new Set(ids)
      if (next.size === traceViewport.size && ids.every(id => traceViewport.has(id))) return
      traceViewport = next
      syncTraceReads()
      emit()
    },
    setTraceSearch(query) {
      if (query === traceSearch) return
      traceSearch = query
      syncTraceReads()
      emit()
    },
    retryTrace(id) {
      if (!runsById.has(id)) return
      traceErrors.delete(id)
      void loadTrace(id, generation).catch(() => {})
      emit()
    },
    async setModel(modelId) {
      if (modelSelection?.modelId === modelId) return modelSelection.promise
      if (readOnly() || !session || busy || pending() || !modelId) return
      if (session.historyMode === 'dialogue-v1') { notice = '旧版会话仅供查看，请新建原生会话。'; emit(); return }
      if (env.models && !canUseModel(env.models().find(value => value.id === modelId))) {
        notice = '此模型暂不可用，请检查提供方与模型配置。'; emit(); return
      }
      const candidate = env.models?.().find(value => value.id === modelId)
      if (!getProtocolWebModule(candidate?.parameters.protocolId ?? session.protocolId)) { notice = '此协议的输入组件尚不可用，请选择受支持的模型。'; emit(); return }
      busy = true; invalidate(); notice = ''; emit()
      const promise = (async () => {
        try { session = await env.api<SessionView>(`${path}/model`, { modelId }); refreshAgain = true }
        catch (error) { notice = env.messageFor(error) }
        finally { finishWrite() }
      })()
      modelSelection = { modelId, promise }
      try { await promise }
      finally { if (modelSelection?.promise === promise) modelSelection = undefined }
    },
    async refreshDefaultModel() {
      if (!session || !attached() || savingDefaultModel) return
      const id = session.agentId, request = ++defaultRead
      try {
        const defaults = await read<SessionDefaults>(`/agents/${encodeURIComponent(id)}/session-defaults`, generation)
        if (request !== defaultRead || session?.agentId !== id) return
        defaultModelId = defaults.effectiveModelId
      } catch (error) {
        if (request !== defaultRead || !attached() || (error instanceof Error && error.name === 'AbortError')) return
        defaultModelId = undefined
        notice = `新会话默认模型读取失败：${env.messageFor(error)}`
      }
      emit()
    },
    async setDefaultModel(modelId) {
      if (readOnly() || !session || !attached() || loading || pending() || savingDefaultModel || !modelId ||
          (busy && modelSelection?.modelId !== modelId)) return
      const candidate = env.models?.().find(value => value.id === modelId)
      if ((env.models && !canUseModel(candidate)) || !getProtocolWebModule(candidate?.parameters.protocolId ?? session.protocolId)) return
      const agentId = session.agentId, url = `/agents/${encodeURIComponent(agentId)}/session-defaults`
      savingDefaultModel = true; defaultRead++; notice = ''; emit()
      let submitted = false
      try {
        // The first click may still be saving the Session selection when dblclick arrives.
        if (modelSelection?.modelId === modelId) await modelSelection.promise
        else if (session.modelId !== modelId) await controller.setModel(modelId)
        if (!attached() || session?.agentId !== agentId || session.modelId !== modelId || readOnly()) return
        const defaults = await read<SessionDefaults>(url, generation)
        defaultModelId = defaults.effectiveModelId
        if (defaults.effectiveModelId === modelId) { notice = '已是新会话默认模型。'; return }
        submitted = true
        const saved = await env.api<SessionDefaults>(url, { modelId, expectedRevision: defaults.revision })
        defaultModelId = saved.effectiveModelId
        notice = '已设为新会话默认模型。'
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return
        defaultModelId = undefined
        notice = isApiError(error) && error.code === 'session-defaults-conflict'
          ? '默认模型已被其他页面修改，请重新打开模型列表后重试。'
          : submitted ? `${env.messageFor(error)}；无法确认默认模型是否保存，请重新打开模型列表查看。` : env.messageFor(error)
      } finally { savingDefaultModel = false; emit() }
    },
    protocolView(snapshot) {
      if (!attached() || snapshot.sessionId !== ref.sessionId) return
      if (snapshot.viewSchemaVersion !== 2) { controller.incompatibleView(snapshot.runId); return }
      const run = runsById.get(snapshot.runId)
      if (run && !isActive(run) && snapshot.status === 'provisional') return
      if (run?.protocolBinding && run.protocolBinding.protocolId !== snapshot.protocolId) return
      const module = getProtocolWebModule(snapshot.protocolId)
      if (!module) { notice = '此协议的展示组件尚不可用。'; emit(); return }
      const decoded = module.decode(snapshot)
      if (!decoded) return
      const previous = views.get(snapshot.runId)
      const next = module.reduce(previous, decoded)
      if (!next || next === previous) return
      views.set(snapshot.runId, next)
      if (run && traceReady(run)) {
        traceErrors.delete(run.id)
        if (!isActive(run)) terminalTrace.delete(run.id)
      }
      // Cached views outside the visible path can be queried again when needed.
      if (views.size > 64 && position.viewMode !== 'runs' && !traceSearch.trim()) {
        for (const id of views.keys()) {
          const cached = runsById.get(id)
          if (!pathRuns.has(id) && id !== position.follow?.runId && !expanded.has(id) &&
            !(cached && (isActive(cached) || unfinishedAtPosition(cached)))) { views.delete(id); break }
        }
      }
      emit()
    },
    incompatibleView(runId) {
      if (!attached() || !runId || notice === protocolViewIncompatibilityNotice) return
      notice = protocolViewIncompatibilityNotice
      emit()
    },
    notifyCompaction(nodeId, state) {
      if (!attached()) return
      // A terminal hint ends the wait indicator; the viewed node re-reads its durable status.
      if (state === 'running') compactionHints.set(nodeId, state); else compactionHints.delete(nodeId)
      if (compactionHints.size > 64) compactionHints.delete(compactionHints.keys().next().value!)
      if (nodeId === position.viewNodeId && !env.hidden()) void readCompaction()
      emit()
    },
    async compactContext() {
      const nodeId = position.viewNodeId
      if (nodeId === null || readOnly() || !attached() || !compactionSupported || compaction?.state === 'running' || compaction?.state === 'completed') return
      notice = ''; contextLimit = false
      compaction = { state: 'running', startedAt: new Date().toISOString() }; compactionNode = nodeId; compactionRead++
      emit()
      try {
        const status = await env.api<ContextCompactionStatusView>(compactionPath(nodeId), {})
        if (position.viewNodeId === nodeId) { compaction = status; compactionNode = nodeId }
      } catch (error) {
        if (position.viewNodeId === nodeId) compaction = undefined
        notice = env.messageFor(error)
      }
      emit()
    },
    async cancelCompaction() {
      const nodeId = position.viewNodeId
      if (nodeId === null || !attached() || compaction?.state !== 'running') return
      compactionRead++
      try {
        const status = await env.api<ContextCompactionStatusView>(`${compactionPath(nodeId)}/cancel`, {})
        if (position.viewNodeId === nodeId) { compaction = status; compactionNode = nodeId }
      } catch (error) { notice = env.messageFor(error) }
      emit()
    },
    setDraft(value) {
      if (readOnly()) return
      setDraftAt(position.viewNodeId, pinDraft({ ...draftAt(position.viewNodeId), text: value }))
      stopFollowing()
    },
    addImages(files) {
      if (readOnly() || busy || pending() || !files.length) return
      const target = captureTarget(currentDestination())
      stopFollowing()
      uploads.add(position.viewNodeId, files)
      const draft = draftAt(position.viewNodeId)
      if (inboxSupported && !draft.target && draft.images.length) setDraftAt(position.viewNodeId, { ...draft, target })
    },
    removeImage(id) { if (!readOnly() && !busy && !pending()) { stopFollowing(); uploads.remove(position.viewNodeId, id) } },
    retryImage(id) { if (!readOnly() && !busy && !pending()) { stopFollowing(); uploads.retry(position.viewNodeId, id) } },
    imagesChanged: emit,
    setFiles(files) {
      if (readOnly() || busy || pending()) return
      if (files.length > fileLimits.maxFiles) { notice = '每次最多引用 8 个文件。'; emit(); return }
      setDraftAt(position.viewNodeId, pinDraft({ ...draftAt(position.viewNodeId), files }))
      stopFollowing(); emit()
    },
    applyFileReference(input) {
      if (readOnly() || busy || loading || pending()) return false
      if (input.sessionId !== ref.sessionId || input.parentNodeId !== position.viewNodeId) {
        notice = '对话位置已改变，请在当前分支重新引用文件。'; emit(); return false
      }
      const draft = draftAt(position.viewNodeId), previous = draft.files.find(item => item.id === input.item.id)
      if (input.expectedItem && !sameFileReference(previous, input.expectedItem)) {
        notice = '此文件引用已改变或移除，请重新打开。'; emit(); return false
      }
      try {
        const [selection] = validateFileSelections([input.item.selection])
        if (selection.kind === 'snapshot' && (!isFileRef(input.item.file) || input.item.file.snapshotId !== selection.snapshotId || input.item.file.projectId !== ref.projectId)) throw new Error()
      } catch { notice = '文件引用信息无效，请重新打开文件。'; emit(); return false }
      if (draft.files.some(item => item.id !== input.item.id && JSON.stringify(item.selection) === JSON.stringify(input.item.selection))) {
        notice = '已添加相同文件与范围。'; emit(); return false
      }
      if (!previous && draft.files.length >= fileLimits.maxFiles) { notice = '每次最多引用 8 个文件。'; emit(); return false }
      const mention = input.mention
      const matchingMention = mention && Number.isSafeInteger(mention.start) && Number.isSafeInteger(mention.end) && mention.start >= 0 && mention.end >= mention.start &&
        draft.text.slice(mention.start, mention.end) === mention.text && mention.text.length === mention.end - mention.start
      const text = matchingMention ? draft.text.slice(0, mention.start) + draft.text.slice(mention.end) : draft.text
      const files = previous ? draft.files.map(item => item.id === input.item.id ? input.item : item) : [...draft.files, input.item]
      setDraftAt(position.viewNodeId, pinDraft({ ...draft, text, files }))
      stopFollowing()
      notice = mention && !matchingMention ? '文件已引用；输入已变化，原 @ 文本已保留。' : ''
      emit()
      return true
    },
    searchFiles: (query, signal) => env.api(`${path}/project-files/search?q=${encodeURIComponent(query)}`, undefined, signal),
    previewFile: (selection, signal) => env.api(`${path}/project-files/preview`, { path: selection.path, ...(selection.range ? { range: selection.range } : {}) }, signal),
    readFile: (id, signal) => env.api(`${path}/project-files/snapshots/${encodeURIComponent(id)}`, undefined, signal),
    fileMessage: env.messageFor,
    dispose() { controller.detach(); uploads.dispose() },
    async navigate(id, draft, images, files) {
      if (draft !== undefined && readOnly()) return
      leaveLocation()
      position = { viewNodeId: id, viewMode: position.viewMode }
      if (draft !== undefined) setDraftAt(id, draftFromInput(draft, images, files))
      setPath([]); children = []; childCursor = undefined
      loading = true
      notice = ''; contextLimit = false
      compaction = undefined; compactionNode = id; compactionRead++
      remember()
      emit()
      const job = readLocation()
      locationJob = job
      await job
      finishLocation(job)
      syncTraceReads()
    },
    focusRun(id) {
      leaveLocation()
      position = { ...position, focusedRunId: id, follow: undefined }
      remember()
      if (expanded.has(id)) expanded.delete(id)
      controller.toggleTrace(id)
    },
    async morePath() {
      const before = pathNodes[0]?.parentId
      if (!before || locationJob || loading || !attached()) return
      const job = readEarlier(before)
      locationJob = job
      await job
      finishLocation(job)
    },
    async moreChildren() {
      if (!childCursor || locationJob) return
      const job = readLocation(true)
      locationJob = job
      await job
      finishLocation(job)
    },
    refresh: () => refresh(),
    selectTarget(target) {
      if (readOnly() || busy || loading || pending() || !inboxSupported) return
      const draft = draftAt(position.viewNodeId)
      selectedTarget = target
      setDraftAt(position.viewNodeId, { ...draft, target })
      stopFollowing()
      emit()
    },
    async inboxAction(action) {
      if (readOnly() || busy || !inbox || loading) return false
      const message = inbox.messages.find(item => item.id === action.id)
      if (action.action !== 'resume' && (message?.delivery !== 'queue' || message.status !== 'pending')) return false
      const owner = inbox.inboxes.find(item => item.id === (action.action === 'resume' ? action.id : message?.inboxId))
      if (owner?.paused === 'exit-unconfirmed' && action.action !== 'withdraw') { notice = exitWarning; emit(); return false }
      if (action.action === 'promote' && currentQuestion()?.runId === action.runId) {
        notice = '请先回答当前提问，再发送引导。'; emit(); return false
      }
      busy = true; invalidate(); notice = ''; emit()
      const location = locationScope.signal
      try {
        adoptInbox(await env.api<InboxSnapshot>(`${path}/inbox/actions`, action))
        const draft = draftAt(position.viewNodeId)
        if (action.action === 'resume' && !location.aborted && !draft.text && !draft.images.length && !draft.files.length &&
          inbox.inboxes.some(item => item.id === action.id && item.currentNodeId === position.viewNodeId)) {
          stopFollowing()
          followingInbox = action.id
        }
        return true
      } catch (error) { notice = env.messageFor(error); return false }
      finally { refreshAgain = true; finishWrite() }
    },
    async submit(intent = 'default') {
      if (!session || busy || loading) return
      if (session.archivedAt) { await recover(generation); notice = '会话已归档，请先恢复后再继续。'; emit(); return }
      if (session.historyMode === 'dialogue-v1') { notice = '旧版会话仅供查看，请新建原生会话。'; emit(); return }
      let submission = pending()
      if (!submission) {
        const draft = draftAt(position.viewNodeId)
        const target = currentDestination(), run = target.selected?.run
        let parentNodeId = position.viewNodeId
        let destination: PendingSubmission['destination']
        if (target.selected?.inbox?.paused === 'exit-unconfirmed') { notice = exitWarning; emit(); return }
        if (target.mode === 'unavailable') { notice = '消息队列暂不可用，请刷新会话后再发送。'; emit(); return }
        if (intent === 'steer') {
          if (run?.status !== 'running') { notice = '请先选择正在运行的任务。'; emit(); return }
          if (currentQuestion()?.runId === run.id) { notice = '请先回答当前提问，再发送引导。'; emit(); return }
          if (draft.files.length || draft.images.length || !draft.text.trim() || new TextEncoder().encode(draft.text.trim()).length > 16384) {
            notice = '立即引导仅支持 16 KiB 以内的纯文本。含附件的消息可以排队。'; emit(); return
          }
          destination = { delivery: 'steer', runId: run.id }
        } else if (intent === 'continue') {
          if (!target.previous?.resultNodeId) return
          parentNodeId = target.previous.resultNodeId
        } else if (intent !== 'parallel') {
          if (target.mode === 'choose' || target.mode === 'stale' || run?.status === 'cancelling') {
            notice = '发送目标已变化，请选择要继续的任务或并行发送。'; emit(); return
          }
          if (target.mode === 'queue') destination = run ? { delivery: 'queue', runId: run.id }
            : { delivery: 'queue', inboxId: target.selected!.inbox!.id }
        }
        if (intent !== 'steer' && env.models && !canUseModel(env.models().find(value => value.id === session?.modelId))) {
          notice = '请先选择一个可用模型；没有可用模型时，请打开“Anybox Harness 设置”的“模型管理”配置提供方和模型。'; emit(); return
        }
        if (draft.images.some(image => image.status !== 'ready' || !image.image)) { notice = '请等待图片上传完成，或移除无法使用的图片。'; emit(); return }
        if (draft.files.some(file => !file.selection || file.error)) { notice = '请修复或移除无法使用的文件引用。'; emit(); return }
        const fileSelections = validateFileSelections(draft.files.map(file => file.selection))
        const images = draft.images.map(image => image.image!)
        const encoded = intent === 'steer' ? { input: draft.text.trim() } : encodeInput(draft.text.trim(), session.modelId, images, fileSelections.length)
        if (encoded === undefined) return
        submission = {
          schemaVersion: destination ? 4 : 3, sessionId: ref.sessionId, ...encoded, images, fileSelections,
          ...(fileSelections.length ? { preparationKey: env.newId() } : {}), idempotencyKey: env.newId(), parentNodeId,
          ...(session.modelId && intent !== 'steer' ? { modelId: session.modelId } : {}),
          ...(destination ? { destination, questions: questionsSupported } : inboxSupported && intent !== 'parallel' ? { onlyIfIdle: true } : {}),
        }
        if (!save(submission)) return
        setDraftAt(position.viewNodeId, draftFromInput(''))
        selectedTarget = undefined
        if (intent === 'continue') {
          await controller.navigate(parentNodeId)
          if (pending()?.idempotencyKey !== submission.idempotencyKey) return
        }
      } else {
        if (intent !== 'default') return
        // Resolve a possibly accepted request before current capabilities or image TTL are consulted.
        try {
          if (submission.destination || submission.schemaVersion === 4) {
            if (await findInbox(submission, generation)) { emit(); if (refreshAgain) void controller.refresh(); return }
          } else {
            const accepted = await env.api<RunView>(`${path}/runs/by-key/${encodeURIComponent(submission.idempotencyKey)}`)
            adopt([accepted]); save(undefined); emit(); return
          }
        } catch (error) {
          if (submission.destination || !isApiError(error) || error.status !== 404) { notice = env.messageFor(error); emit(); return }
        }
        if (pending()?.idempotencyKey !== submission.idempotencyKey) return
      }
      await submitStored(submission, locationScope.signal)
    },
    async regenerate(node) {
      if (readOnly() || busy || pending() || node.sessionId !== ref.sessionId) return
      if (session?.historyMode === 'dialogue-v1') { notice = '旧版会话仅供查看，请新建原生会话。'; emit(); return }
      if (env.models && !canUseModel(env.models().find(value => value.id === session?.modelId))) {
        notice = '请先选择一个可用模型。'; emit(); return
      }
      const encoded = encodeInput(node.input, session?.modelId, node.images, node.files?.length ?? 0)
      if (encoded === undefined) return
      const submission: PendingSubmission = { schemaVersion: 3, files: node.files ?? [], sessionId: ref.sessionId, ...encoded, images: node.images ?? [], parentNodeId: node.parentId, idempotencyKey: env.newId(), ...(session?.modelId ? { modelId: session.modelId } : {}) }
      if (!save(submission)) return
      await controller.navigate(node.parentId)
      await submitStored(submission, locationScope.signal)
    },
    async answerQuestion(text) { await answer(currentQuestion(), text) },
    async cancel(id) {
      if (!isActive(runsById.get(id)) || busy) return
      busy = true
      invalidate()
      emit()
      try { adopt([await env.api<RunView>(`/runs/${encodeURIComponent(id)}/cancel`, {})]); refreshAgain = true; notice = '' }
      catch (error) { notice = env.messageFor(error) }
      finally { finishWrite() }
    },
    toggleTrace(id) {
      if (expanded.has(id)) { expanded.delete(id); emit(); return }
      expanded.add(id)
      const version = generation
      void loadTrace(id, version).catch(error => {
        if (version === generation && attached()) notice = env.messageFor(error)
      }).finally(() => { if (version === generation) emit() })
      emit()
    },
  }
  return controller
}
