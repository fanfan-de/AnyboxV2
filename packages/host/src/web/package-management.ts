import { createHostI18n, type HostPlainMessageKey } from './i18n.js'
import type { HostLocale } from './locale.js'
import type { ApplicationInterfaceLease } from './application-lifecycle.js'
import { removedApplicationIds } from './application-workspace.js'
import { browserApplicationDirectory, readBrowserApplicationDirectory, type BrowserApplicationDirectory } from './package-directory.js'

/** Browser controls for package lifecycle only; application views and business stay untouched. */
export const maximumLocalApplicationArchiveSize = 256 * 1024 * 1024
const api = '/api/client/v1/app-packages'
interface Identity { readonly appId: string; readonly version: string; readonly digest: string; readonly target: { readonly os: string; readonly arch: string } }
interface InstallationFacts { readonly appId: string; readonly installed: readonly { readonly identity: Identity; readonly state: string }[]; readonly selected: Identity | null; readonly pending: Identity | null }
type ControlAction = 'cancel' | 'recover' | 'discard'
interface Operation {
  readonly filename?: string
  readonly fromCatalog?: boolean
  readonly catalog?: Pick<CatalogEntry, 'appId' | 'version' | 'displayName'>
  readonly archiveDigest?: string
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly revision?: number
  readonly id: string
  readonly requestId: string
  readonly phase: string
  readonly identity: Identity | null
  readonly receipt?: unknown
  readonly error?: unknown
}
interface CatalogEntry {
  readonly appId: string
  readonly displayName: string
  readonly version: string
  readonly target: Identity['target']
  readonly applicationApi: string
  readonly archiveDigest: string
  readonly archiveSize: number
  readonly releaseNotes?: string
  readonly compatible: boolean
}
interface Catalog { readonly revision: number; readonly cachedAt: string; readonly stale: boolean; readonly error?: unknown; readonly entries: readonly CatalogEntry[] }
interface Activation { readonly kind?: 'activate' | 'remove'; readonly protected?: boolean; readonly id: string; readonly requestId: string; readonly revision: number; readonly phase: string; readonly targets?: readonly { readonly identity: Identity }[]; readonly roles?: readonly { readonly role: string; readonly ready: boolean }[]; readonly error?: unknown }
interface ActualCatalog { readonly role: string; readonly generation: string; readonly state: string; readonly entries: readonly { readonly identity: Identity; readonly entry: string }[] }
interface Status { readonly registryRevision?: number; readonly lifecycleAvailable?: boolean; readonly actual?: readonly ActualCatalog[]; readonly activations?: readonly Activation[]; readonly available: boolean; readonly catalogAvailable?: boolean; readonly trustedPublisherCount?: number; readonly installations: readonly InstallationFacts[]; readonly operations: readonly Operation[] }
/** Only presentation data crosses into the product list. Package operations stay here. */
export interface InstalledApplication {
  readonly appId: string
  readonly displayName?: string
  readonly versions: readonly { readonly version: string; readonly status: ReturnType<typeof installationLabel> }[]
  readonly canRemove: boolean
}
interface Options {
  readonly locale?: () => HostLocale
  readonly applicationList?: HTMLElement
  readonly onInstallations?: (rows: readonly InstalledApplication[]) => void
  readonly refreshProducts?: () => void
  readonly fetch?: typeof fetch
  readonly hash?: (file: File) => Promise<string>
  readonly requestId?: () => string
  /** A zero interval is useful to consumers that already own observation scheduling. */
  readonly pollMs?: number
  readonly activation?: { prepare(): Promise<ApplicationInterfaceLease> }
  readonly reload?: (removedAppIds?: readonly string[]) => void
  /** Optional host header slot for the single installation entry. */
  readonly installationActions?: HTMLElement
}
type LocalApplicationSource = { readonly sourceFormat: 'archive'; readonly file: File; readonly name: string; readonly size: number } | ({ readonly sourceFormat: 'directory' } & BrowserApplicationDirectory)
let installationPanelSequence = 0
const phaseNames: Readonly<Record<string, HostPlainMessageKey>> = {
  accepted: 'pkgAwaitUpload', receiving: 'pkgReceiving', verifying: 'pkgVerifying', prepared: 'pkgPrepared', committing: 'pkgSaving',
  installed: 'pkgInstalled', 'awaiting-activation': 'pkgInstalled', completed: 'pkgInstalled', failed: 'pkgFailed', cancelled: 'pkgCancelled', 'recovery-required': 'pkgNeedsRecovery',
}
const finished = (phase: string) => ['installed', 'awaiting-activation', 'completed', 'failed', 'cancelled', 'recovery-required'].includes(phase)
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) }
function operation(value: unknown): value is Operation {
  return object(value) && typeof value.id === 'string' && typeof value.requestId === 'string' && typeof value.phase === 'string'
}
function activation(value: unknown): value is Activation { return object(value) && typeof value.id === 'string' && typeof value.requestId === 'string' && typeof value.revision === 'number' && typeof value.phase === 'string' }
function status(value: unknown): value is Status {
  return object(value) && typeof value.available === 'boolean' && Array.isArray(value.installations) && Array.isArray(value.operations) && value.operations.every(operation)
}
function catalogResponse(value: unknown): value is Catalog {
  return object(value) && Number.isSafeInteger(value.revision) && typeof value.cachedAt === 'string' && Number.isFinite(Date.parse(value.cachedAt)) &&
    typeof value.stale === 'boolean' && Array.isArray(value.entries) && value.entries.every(entry => object(entry) &&
      typeof entry.appId === 'string' && typeof entry.displayName === 'string' && typeof entry.version === 'string' &&
      object(entry.target) && typeof entry.target.os === 'string' && typeof entry.target.arch === 'string' &&
      typeof entry.applicationApi === 'string' && typeof entry.archiveDigest === 'string' && /^[a-f0-9]{64}$/.test(entry.archiveDigest) &&
      typeof entry.archiveSize === 'number' && Number.isSafeInteger(entry.archiveSize) && entry.archiveSize > 0 &&
      (entry.releaseNotes === undefined || typeof entry.releaseNotes === 'string') && typeof entry.compatible === 'boolean')
}
function code(value: unknown): string | undefined { return object(value) && typeof value.code === 'string' ? value.code : undefined }
function failureMessage(error: unknown): HostPlainMessageKey {
  switch (code(error)) {
    case 'catalog-unavailable': return 'pkgCatalogUnavailable'
    case 'catalog-signature-invalid': return 'pkgCatalogSignature'
    case 'catalog-invalid': return 'pkgCatalogInvalid'
    case 'catalog-stale': return 'pkgCatalogStale'
    case 'catalog-incompatible': return 'pkgCatalogIncompatible'
    case 'catalog-download-failed': return 'pkgDownloadFailed'
    case 'catalog-archive-mismatch': return 'pkgArchiveMismatch'
    case 'archive-size-limit': case 'archive-too-large': case 'file-too-large': return 'pkgTooLarge'
    case 'directory-root-required': case 'directory-layout-invalid': case 'directory-metadata-required': return 'pkgDirectoryLayout'
    case 'directory-file-limit': return 'pkgDirectoryLimit'
    case 'unsafe-path': case 'duplicate-path': case 'path-kind-conflict': return 'pkgUnsafeName'
    case 'directory-file-changed': case 'invalid-file-index': return 'pkgDirectoryChanged'
    case 'installation-local-trust-required': return 'pkgTrustRequired'
    case 'publisher-not-authorized': case 'archive-signature-invalid': case 'signature-invalid': case 'invalid-signature': case 'publisher-untrusted': case 'archive-untrusted': return 'pkgUntrusted'
    case 'installation-upload-integrity-mismatch': case 'archive-digest-mismatch': case 'digest-mismatch': return 'pkgIntegrityFailed'
    case 'installation-upload-size-mismatch': return 'pkgIncomplete'
    case 'installation-preparation-unavailable': return 'pkgPreparationUnavailable'
    case 'installation-work-exit-unconfirmed': return 'pkgExitUnconfirmed'
    case 'installation-committed-retained': return 'pkgCheckRegistration'
    case 'request-conflict': case 'operation-conflict': case 'revision-conflict': return 'pkgConflict'
    case 'reclamation-root-unavailable': return 'pkgRootUnavailable'
    case 'reclamation-root-changed': return 'pkgRootChanged'
    case 'version-in-use': case 'use-unavailable': return 'pkgVersionInUse'
    case 'package-reclamation-path-unsafe': case 'package-reclamation-directory-changed': case 'package-reclamation-content-unsafe': case 'package-reclamation-failed': case 'package-reclamation-interrupted': return 'pkgReclamationFailed'
    case 'application-interface-blocked': return 'pkgInterfaceBlocked'
    case 'application-interface-cleanup-failed': return 'pkgCleanupFailed'
    case 'product-busy': case 'activation-busy': case 'activation-browser-busy': return 'pkgBusy'
    case 'activation-browser-exit-unconfirmed': case 'activation-browser-unavailable': return 'pkgBrowserUnavailable'
    case 'activation-manager-unavailable': case 'package-lifecycle-manager-unavailable': return 'pkgExternalManager'
    case 'service-closing': case 'installer-unavailable': return 'pkgUnavailable'
    default: return 'pkgNotCompleted'
  }
}
function receiptError(value: Operation): unknown {
  if (object(value.receipt) && value.receipt.error) return value.receipt.error
  return value.error
}
function operationKey(value: Operation) {
  return value.fromCatalog && value.archiveDigest ? `catalog:${value.archiveDigest}` : value.identity?.appId ?? value.filename ?? value.requestId
}
function catalogEntryState(entry: CatalogEntry, facts: InstallationFacts | undefined, active: Operation | undefined, uncertain: boolean) {
  const installed = facts?.installed.find(item => item.state !== 'removed' && item.identity.version === entry.version &&
    item.identity.target.os === entry.target.os && item.identity.target.arch === entry.target.arch)
  if (installed?.state === 'installed') return facts?.pending?.version === entry.version ? 'pkgPendingShort' : 'pkgInstalledShort'
  if (installed?.state === 'quarantined') return 'pkgQuarantined'
  if (installed?.state === 'reclaiming') return 'pkgRemoving'
  if (!entry.compatible) return 'pkgIncompatible'
  if (uncertain) return 'pkgUnconfirmed'
  if (active) return active.phase === 'recovery-required' ? 'pkgRecoverShort' : 'pkgInstalling'
  return ''
}
function sameIdentity(left: Identity | null, right: Identity): boolean { return !!left && left.appId === right.appId && left.version === right.version && left.digest === right.digest && left.target?.os === right.target?.os && left.target?.arch === right.target?.arch }
function installationLabel(identity: Identity, installations: readonly InstallationFacts[], actual: readonly ActualCatalog[], activations: readonly Activation[]) {
  const facts = installations.find(value => value.appId === identity.appId)
  const installed = facts?.installed.find(value => sameIdentity(value.identity, identity))
  if (installed?.state === 'removed') return 'pkgRemoved'
  if (installed?.state === 'reclaiming') return 'pkgReclaiming'
  if (installed?.state === 'quarantined') return 'pkgQuarantined'
  if (sameIdentity(facts?.pending ?? null, identity)) return 'pkgPending'
  if (sameIdentity(facts?.selected ?? null, identity)) {
    const activation = [...activations].reverse().find(value => value.kind !== 'remove' && value.phase !== 'cancelled' && value.targets?.some(target => sameIdentity(target.identity, identity)))
    const expected = activation?.roles
    const allRolesReady = activation?.phase === 'completed' && !!expected?.length && expected.every(role => role.ready && actual.some(value => value.role === role.role && value.state === 'ready'))
    const roles = actual.filter(value => value.entries.some(entry => entry.identity.appId === identity.appId))
    return allRolesReady && roles.length && roles.every(value => value.state === 'ready' && value.entries.some(entry => sameIdentity(entry.identity, identity))) ? 'pkgActive' : 'pkgWaiting'
  }
  return installed ? 'pkgBackup' : 'pkgInstalled'
}
function installationRows(installations: readonly InstallationFacts[], actual: readonly ActualCatalog[], activations: readonly Activation[], operations: readonly Operation[], allowRemoval: boolean): InstalledApplication[] {
  const rows: InstalledApplication[] = []
  for (const facts of installations) {
    if (!facts || typeof facts.appId !== 'string' || !Array.isArray(facts.installed)) continue
    const installed = facts.installed.filter(item => item.state !== 'removed' && typeof item.identity?.version === 'string')
    if (!installed.length) continue
    const versions: InstalledApplication['versions'] = installed.map(({ identity }) => ({ version: identity.version, status: installationLabel(identity, installations, actual, activations) }))
    // A newly installed app may not have a product entry until activation.
    const preferred = facts.selected ?? facts.pending ?? installed[0].identity
    const displayName = operations.find(item => item.catalog?.appId === facts.appId && item.catalog.version === preferred.version && sameIdentity(item.identity, preferred))?.catalog?.displayName
    const removing = activations.some(value => value.kind === 'remove' && !['completed', 'cancelled'].includes(value.phase) && value.targets?.some(target => target.identity.appId === facts.appId))
    rows.push({ appId: facts.appId, displayName, versions, canRemove: allowRemoval && !removing && !installed.some(item => item.state === 'reclaiming') })
  }
  return rows
}
function operationLabel(value: Operation, installations: readonly InstallationFacts[], actual: readonly ActualCatalog[], activations: readonly Activation[]): HostPlainMessageKey {
  if (value.fromCatalog && (value.phase === 'accepted' || value.phase === 'receiving')) return 'pkgDownloading'
  return ['installed', 'awaiting-activation', 'completed'].includes(value.phase) && value.identity ? installationLabel(value.identity, installations, actual, activations) : phaseNames[value.phase] ?? 'pkgCheckingStatus'
}
function operationMessage(value: Operation, installations: readonly InstallationFacts[], actual: readonly ActualCatalog[], activations: readonly Activation[]): HostPlainMessageKey {
  if (value.phase === 'failed' || value.phase === 'recovery-required') return failureMessage(receiptError(value))
  if (value.phase === 'cancelled') return 'pkgInstallCancelled'
  if (['installed', 'awaiting-activation', 'completed'].includes(value.phase)) return value.identity ? installationLabel(value.identity, installations, actual, activations) : 'pkgCheckVersion'
  return 'pkgAccepted'
}
export function validateLocalApplicationArchive(file: Pick<File, 'name' | 'size'>): HostPlainMessageKey | undefined {
  if (!file.name || file.name.length > 255 || /[/\\\0]/.test(file.name) || !/\.anybox-app$/i.test(file.name)) return 'pkgArchiveRequired'
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > maximumLocalApplicationArchiveSize) return 'pkgArchiveSize'
  return undefined
}
async function archiveDigest(file: File): Promise<string> {
  const bytes = await file.arrayBuffer()
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('')
}

/** Disposal stops observations, clears local file references immediately and joins accepted browser work. */
export function setupPackageManagement(container: HTMLElement, options: Options = {}) {
  const locale = options.locale ?? (() => 'zh-CN'), t = createHostI18n(locale)
  const fetcher = options.fetch ?? fetch, hash = options.hash ?? archiveDigest, nextRequestId = options.requestId ?? (() => crypto.randomUUID())
  const root = document.createElement('section'); root.className = 'package-management'
  const installPanel = document.createElement('div'); installPanel.className = 'package-install-panel'; installPanel.id = `package-install-panel-${++installationPanelSequence}`
  const installEntry = document.createElement('div'); installEntry.className = 'package-install-entry'
  const installToggle = makeButton('', () => { toggleInstallation() }); installToggle.className = 'package-install-toggle'; installToggle.setAttribute('aria-controls', installPanel.id); installEntry.append(installToggle)
  const center = document.createElement('section'); center.className = 'package-catalog'
  const catalogHeader = document.createElement('div'); catalogHeader.className = 'package-catalog-header'
  const catalogHeading = document.createElement('h3')
  const catalogRefresh = makeButton('', () => { void loadCatalog(true) }); catalogRefresh.className = 'package-refresh'
  const catalogStatus = document.createElement('p'); catalogStatus.setAttribute('role', 'status')
  const catalogList = document.createElement('div'); catalogList.className = 'package-catalog-list'
  catalogHeader.append(catalogHeading, catalogRefresh); center.append(catalogHeader, catalogStatus, catalogList)
  const heading = document.createElement('h3')
  const help = document.createElement('p')
  const sectionHeading = document.createElement('div'); sectionHeading.className = 'package-section-heading'; sectionHeading.append(heading, help)
  const sources = document.createElement('div'); sources.className = 'package-source-options'
  const directoryLabel = document.createElement('div'); directoryLabel.className = 'package-source-option'
  const directoryTitle = document.createElement('span'); directoryTitle.className = 'package-source-title'
  const directoryDescription = document.createElement('span'); directoryDescription.className = 'package-source-description'
  const directoryInput = document.createElement('input'); directoryInput.type = 'file'; directoryInput.multiple = true; directoryInput.hidden = true; directoryInput.setAttribute('webkitdirectory', '')
  const directoryButton = makeButton('', () => { directoryInput.click() }); directoryButton.className = 'package-source-button'; directoryLabel.append(directoryTitle, directoryDescription, directoryButton, directoryInput)
  const label = document.createElement('div'); label.className = 'package-source-option'
  const archiveTitle = document.createElement('span'); archiveTitle.className = 'package-source-title'
  const archiveDescription = document.createElement('span'); archiveDescription.className = 'package-source-description'
  const input = document.createElement('input'); input.type = 'file'; input.hidden = true; input.accept = '.anybox-app'
  const archiveButton = makeButton('', () => { input.click() }); archiveButton.className = 'package-source-button'; label.append(archiveTitle, archiveDescription, archiveButton, input)
  sources.append(directoryLabel, label)
  const trustLabel = document.createElement('label'); trustLabel.className = 'package-trust'
  const trustInput = document.createElement('input'); trustInput.type = 'checkbox'
  const trustCopy = document.createElement('span'); trustCopy.className = 'package-trust-copy'
  trustLabel.append(trustInput, trustCopy)
  const chosen = document.createElement('p'); chosen.className = 'package-file'
  const clearButton = makeButton('', () => { select(null) }); clearButton.className = 'package-clear'
  const selectionMeta = document.createElement('div'); selectionMeta.className = 'package-selection-meta'; selectionMeta.append(chosen, clearButton)
  const selection = document.createElement('div'); selection.className = 'package-selection'; selection.append(selectionMeta, trustLabel)
  const controls = document.createElement('div'); controls.className = 'package-controls'
  const installButton = makeButton('', () => { void install() }), applyButton = makeButton('', () => { void applyChanges() })
  const refreshButton = makeButton('', () => { options.refreshProducts?.(); void refresh() })
  installButton.className = 'primary'; refreshButton.className = 'package-refresh'; applyButton.className = 'primary'
  controls.append(installButton)
  const sourceNotice = document.createElement('p'); sourceNotice.className = 'package-source-notice'
  installPanel.append(center, sectionHeading, sources, selection, controls, sourceNotice)
  const notice = document.createElement('p'); notice.className = 'package-notice'; notice.setAttribute('role', 'status'); notice.setAttribute('aria-live', 'polite')
  const pendingBanner = document.createElement('div'); pendingBanner.className = 'package-pending-banner'
  const pendingCopy = document.createElement('p'); pendingBanner.append(pendingCopy, applyButton)
  const activity = document.createElement('div'); activity.className = 'package-activity'
  const activationList = document.createElement('div')
  const operationsList = document.createElement('div'); activity.append(activationList, operationsList)
  const history = document.createElement('details'); history.className = 'package-history'
  const historySummary = document.createElement('summary')
  const historyContent = document.createElement('div'); historyContent.className = 'package-history-content'; history.append(historySummary, historyContent)
  const footer = document.createElement('footer'); footer.className = 'package-footer'; footer.append(history, refreshButton)
  ;(options.installationActions ?? root).append(installEntry)
  root.append(installPanel, notice, pendingBanner, activity)
  if (options.applicationList) container.insertBefore(root, options.applicationList)
  else container.append(root)
  container.append(footer)
  let closed = false, installationExpanded = false, selected: LocalApplicationSource | null = null, trustedDirectory = false, busy = false, available: boolean | undefined, trustedPublisherCount: number | undefined, revision = 0
  // Store keys so an in-flight or completed operation can change language without resubmission.
  let message: HostPlainMessageKey | '' | [HostPlainMessageKey, HostPlainMessageKey] = ''
  const messageText = () => Array.isArray(message) ? message.map(key => t(key)).join(' ') : message && t(message)
  let registryRevision: number | undefined, lifecycleAvailable = false, actual: readonly ActualCatalog[] = [], activations: readonly Activation[] = [], preparingActivation = false
  let activationAttempt: { requestId: string; lease: ApplicationInterfaceLease; id?: string; commitSent: boolean; driving: boolean; recovery?: boolean; recoveryRequested?: boolean; aborted?: boolean } | undefined, activationRead: Promise<void> | undefined
  let installations: readonly InstallationFacts[] = [], operations: readonly Operation[] = [], read: Promise<void> | undefined, disposal: Promise<void> | undefined
  let catalogAvailable = false, loadingCatalog = false, catalogError: HostPlainMessageKey | '' = '', catalog: Catalog | undefined
  const catalogRows = new Map<CatalogEntry, { button: HTMLButtonElement; summary?: HTMLElement; hint?: HTMLElement }>()
  const catalogRequests = new Map<string, string>()
  const observations = new AbortController(), work = new Set<Promise<unknown>>(), uncertain = new Set<string>(), controlling = new Map<string, Set<ControlAction>>()
  function makeButton(text: string, action: () => void) { const element = document.createElement('button'); element.type = 'button'; element.textContent = text; element.addEventListener('click', action); return element }
  function track<T>(task: Promise<T>): Promise<T> { work.add(task); void task.then(() => work.delete(task), () => work.delete(task)); return task }
  function refreshLocale() {
    if (closed) return
    root.setAttribute('lang', locale())
    root.setAttribute('aria-label', t('pkgManagement'))
    center.setAttribute('aria-label', t('pkgCenter'))
    catalogHeading.textContent = t('pkgCenter')
    catalogRefresh.textContent = t('pkgRefreshCatalog')
    help.textContent = t('pkgLocalHelp')
    directoryTitle.textContent = t('pkgDirectory')
    directoryDescription.textContent = t('pkgDirectoryHelp')
    directoryInput.setAttribute('aria-label', t('pkgChooseLocalDirectory'))
    directoryButton.setAttribute('aria-label', t('pkgChooseLocalDirectory'))
    directoryButton.textContent = t('pkgChooseDirectory')
    archiveTitle.textContent = t('pkgArchive')
    archiveDescription.textContent = t('pkgArchiveHelp')
    input.setAttribute('aria-label', t('pkgChooseLocalArchive'))
    archiveButton.setAttribute('aria-label', t('pkgChooseLocalArchive'))
    archiveButton.textContent = t('pkgChooseArchive')
    trustInput.setAttribute('aria-label', t('pkgTrustLabel'))
    trustCopy.textContent = t('pkgTrustCopy')
    clearButton.textContent = t('pkgClear')
    installButton.textContent = t('pkgInstallArchive')
    applyButton.textContent = t('pkgApply')
    refreshButton.textContent = t('pkgRefresh')
    activationList.setAttribute('aria-label', t('pkgActivationStatus'))
    operationsList.setAttribute('aria-label', t('pkgOperations'))
    historySummary.textContent = t('pkgHistory')
    render()
  }
  function showCatalog(value?: Catalog) {
    catalog = value; catalogRows.clear(); catalogList.replaceChildren()
    for (const entry of value?.entries ?? []) {
      const row = document.createElement('article'); row.className = 'package-catalog-app'
      const details = document.createElement('div')
      const name = document.createElement('strong'); name.textContent = entry.displayName
      const version = document.createElement('span'); version.textContent = entry.version
      const meta = document.createElement('p')
      const size = entry.archiveSize < 1024 * 1024 ? `${Math.ceil(entry.archiveSize / 1024)} KiB` : `${(entry.archiveSize / (1024 * 1024)).toFixed(1)} MiB`
      meta.textContent = `${entry.appId} · ${entry.target.os}/${entry.target.arch} · ${size}`
      details.append(name, version, meta)
      let summary: HTMLElement | undefined, hint: HTMLElement | undefined
      if (entry.releaseNotes) {
        const notes = document.createElement('details'), text = document.createElement('p')
        summary = document.createElement('summary'); text.textContent = entry.releaseNotes
        notes.append(summary, text); details.append(notes)
      }
      if (!entry.compatible) {
        hint = document.createElement('p'); hint.className = 'package-catalog-warning'
        details.append(hint)
      }
      const button = makeButton('', () => { void installFromCatalog(entry) })
      catalogRows.set(entry, { button, summary, hint }); row.append(details, button); catalogList.append(row)
    }
  }
  function renderCatalog(blocked: boolean) {
    center.hidden = !catalogAvailable
    heading.textContent = t(catalogAvailable ? 'pkgInstallLocal' : 'pkgInstallApp')
    if (!catalogAvailable) return
    catalogRefresh.disabled = blocked || loadingCatalog
    catalogList.setAttribute('aria-busy', String(loadingCatalog))
    catalogStatus.className = catalogError ? 'package-catalog-warning' : ''
    const time = catalog ? new Date(catalog.cachedAt).toLocaleString(locale()) : ''
    catalogStatus.textContent = loadingCatalog ? t('pkgCatalogLoading') : catalogError
      ? t(catalogError) + ' ' + (catalog ? t('pkgCatalogCached', { time }) : t('pkgLocalAvailable'))
      : catalog?.entries.length ? t('pkgCatalogUpdated', { time }) : t('pkgCatalogEmpty')
    const installedApps = new Map(installations.map(item => [item.appId, item]))
    const lastJobs = new Map<string, Operation>(), activeJobs = new Map<string, Operation>()
    for (const job of operations) {
      if (!job.fromCatalog || !job.archiveDigest) continue
      lastJobs.set(job.archiveDigest, job)
      if (!finished(job.phase) || job.phase === 'recovery-required') activeJobs.set(job.archiveDigest, job)
    }
    for (const [entry, { button, summary, hint }] of catalogRows) {
      if (summary) summary.textContent = t('pkgReleaseNotes')
      if (hint) hint.textContent = t('pkgRequiredApi', { api: entry.applicationApi })
      const requestId = catalogRequests.get(entry.archiveDigest)
      const state = catalogEntryState(entry, installedApps.get(entry.appId), activeJobs.get(entry.archiveDigest), !!requestId && uncertain.has(requestId))
      button.disabled = blocked || loadingCatalog || !!catalogError || !!state
      button.className = state ? '' : 'primary'
      button.textContent = t(state || (lastJobs.get(entry.archiveDigest)?.phase === 'failed' ? 'pkgRetry' : 'pkgInstall'))
      button.setAttribute('aria-label', `${button.textContent} ${entry.displayName} ${entry.version}`)
    }
  }
  function render() {
    if (closed) return
    const changing = preparingActivation || !!activationAttempt
    installPanel.hidden = !installationExpanded
    installToggle.textContent = t(installationExpanded ? 'pkgCollapse' : 'pkgInstallApp')
    installToggle.setAttribute('aria-expanded', String(installationExpanded)); installToggle.disabled = changing || busy || (!installationExpanded && available === false)
    renderCatalog(changing || busy || available !== true)
    input.disabled = changing || busy || available !== true || trustedPublisherCount === 0
    directoryInput.disabled = changing || busy || available !== true
    archiveButton.disabled = input.disabled; directoryButton.disabled = directoryInput.disabled
    selection.hidden = controls.hidden = clearButton.hidden = !selected
    clearButton.disabled = changing || busy
    trustLabel.hidden = selected?.sourceFormat !== 'directory'
    trustInput.disabled = changing || busy || selected?.sourceFormat !== 'directory'; trustInput.checked = trustedDirectory
    installButton.disabled = changing || busy || !selected || available !== true || (selected.sourceFormat === 'directory' ? !trustedDirectory : trustedPublisherCount === 0)
    refreshButton.disabled = !!read
    applyButton.disabled = changing || busy || !options.activation || !lifecycleAvailable || !installations.some(facts => facts.pending) || registryRevision === undefined
    directoryLabel.className = `package-source-option${selected?.sourceFormat === 'directory' ? ' selected' : ''}`
    label.className = `package-source-option${selected?.sourceFormat === 'archive' ? ' selected' : ''}`
    chosen.textContent = selected ? `${selected.name}${selected.sourceFormat === 'directory' ? ` · ${t('pkgFileCount', { count: selected.files.length })}` : ''} · ${(selected.size / (1024 * 1024)).toFixed(1)} MiB` : ''
    sourceNotice.textContent = trustedPublisherCount === 0 && selected?.sourceFormat !== 'directory' ? t('pkgNoPublishers') : ''
    sourceNotice.hidden = !sourceNotice.textContent
    notice.textContent = messageText() || (available === false ? t('pkgDisabled') : available === undefined ? t('pkgStatusLoading') : '')
    notice.hidden = !notice.textContent
    const pendingCount = installations.filter(facts => facts.pending).length
    pendingBanner.hidden = !pendingCount && !changing
    pendingCopy.textContent = changing ? t('pkgApplying') : t('pkgPendingChanges', { count: pendingCount })
    options.onInstallations?.(installationRows(installations, actual, activations, operations,
      !changing && !busy && !!options.activation && lifecycleAvailable && registryRevision !== undefined))
    activationList.replaceChildren(); operationsList.replaceChildren(); historyContent.replaceChildren()
    if (pendingCount && !lifecycleAvailable) { const hint = document.createElement('p'); hint.textContent = t('pkgExternalManager'); activationList.append(hint) }
    for (const catalog of actual) {
      if (!catalog || typeof catalog.role !== 'string' || typeof catalog.generation !== 'string' || !Array.isArray(catalog.entries)) continue
      const row = document.createElement('p'); row.className = 'package-actual'
      row.textContent = `${catalog.role} · ${t('pkgGeneration', { generation: catalog.generation })} · ${t(catalog.state === 'ready' ? 'ready' : 'pkgChecking')} · ${catalog.entries.map(entry => `${entry.identity.appId} ${entry.identity.version}`).join(locale() === 'en' ? ', ' : '、')}`; historyContent.append(row)
    }
    for (const value of activations) {
      const row = document.createElement('article'); row.className = 'package-activation'; row.dataset.activationId = value.id
      row.dataset.phase = value.phase
      const removing = value.kind === 'remove'
      const phases: Record<string, HostPlainMessageKey> = {
        prepared: 'pkgProtected', handoff: 'pkgHandoff', loading: 'pkgLoading', reclaiming: 'pkgRemovingFiles',
        completed: removing ? 'pkgRemovedKept' : 'pkgActivated', cancelled: removing ? 'pkgRemovalCancelled' : 'pkgActivationCancelled',
        'recovery-required': removing ? 'pkgRemovalRecovery' : 'pkgActivationRecovery',
      }
      const text = document.createElement('p')
      text.textContent = t(removing ? 'pkgRemoval' : 'pkgActivation') + ' · ' + t(phases[value.phase] ?? 'pkgChecking')
      row.append(text)
      if (value.phase === 'recovery-required') { const reason = document.createElement('p'); reason.className = 'package-operation-reason'; reason.textContent = removing ? t(failureMessage(value.error)) + ' ' + t('pkgIncompleteRemoval') : t('pkgIncompleteActivation'); row.append(reason) }
      if (value.phase === 'recovery-required') { const resume = makeButton(t(removing ? 'pkgResumeRemoval' : 'pkgResumeActivation'), () => { void recoverActivation(value.id) }); resume.disabled = preparingActivation || !!activationAttempt && (activationAttempt.id !== value.id || activationAttempt.driving) || !lifecycleAvailable || !options.activation; row.append(resume) }
      ;(['completed', 'cancelled'].includes(value.phase) ? historyContent : activationList).append(row)
    }
    const latestByApplication = new Map<string, Operation>()
    for (const item of operations) {
      const key = operationKey(item), previous = latestByApplication.get(key)
      if (!previous || !previous.updatedAt || !item.updatedAt || item.updatedAt >= previous.updatedAt) latestByApplication.set(key, item)
    }
    for (const item of operations) {
      const row = document.createElement('article'); row.className = 'package-operation'; row.dataset.operationId = item.id; row.dataset.phase = item.phase
      const source = item.catalog ? `${item.catalog.displayName} ${item.catalog.version}` : item.identity ? `${item.identity.appId} ${item.identity.version}` : undefined
      const text = document.createElement('p'); text.textContent = `${source ? `${source} · ` : ''}${t(operationLabel(item, installations, actual, activations))}`; row.append(text)
      if (item.phase === 'failed' || item.phase === 'recovery-required') { const reason = document.createElement('p'); reason.className = 'package-operation-reason'; reason.textContent = t(failureMessage(receiptError(item))); row.append(reason) }
      if (!finished(item.phase)) { const cancelButton = makeButton(t('pkgCancel'), () => { void control(item.id, 'cancel') }); cancelButton.disabled = controlling.get(item.id)?.has('cancel') ?? false; row.append(cancelButton) }
      if (item.phase === 'recovery-required') { const recoverButton = makeButton(t('pkgResumeInstall'), () => { void control(item.id, 'recover') }); recoverButton.disabled = controlling.has(item.id); row.append(recoverButton)
        const discardButton = makeButton(t('pkgDiscard'), () => { void control(item.id, 'discard') }); discardButton.disabled = controlling.has(item.id); row.append(discardButton) }
      if (controlling.has(item.id)) { const waiting = document.createElement('p'); waiting.textContent = t(controlling.get(item.id)?.has('cancel') ? 'pkgAwaitingExit' : 'pkgCheckingInstallation'); row.append(waiting) }
      const key = operationKey(item)
      const needsAttention = !finished(item.phase) || item.phase === 'recovery-required' || controlling.has(item.id) || item.phase === 'failed' && latestByApplication.get(key)?.id === item.id
      ;(needsAttention ? operationsList : historyContent).append(row)
    }
    history.hidden = !historyContent.children.length
    if (uncertain.size) { const pending = document.createElement('p'); pending.textContent = t('pkgUncertain'); operationsList.append(pending) }
    activity.hidden = !activationList.children.length && !operationsList.children.length
    root.hidden = !!options.installationActions && installPanel.hidden && notice.hidden && pendingBanner.hidden && activity.hidden
  }
  async function request(path: string, init: RequestInit = {}): Promise<unknown> {
    const response = await fetcher(path, { method: 'GET', credentials: 'same-origin', ...init })
    const value: unknown = await response.json()
    if (!response.ok) throw object(value) && value.error ? value.error : { code: 'request-failed' }
    return value
  }
  function loadCatalog(force = false): Promise<void> {
    if (closed || !catalogAvailable || !installationExpanded || loadingCatalog || !force && (catalog || catalogError)) return Promise.resolve()
    loadingCatalog = true; render()
    return track((async () => {
      try {
        const value = await request(`${api}/catalog`, { signal: observations.signal, cache: 'no-store' })
        if (closed || !catalogAvailable) return
        if (!catalogResponse(value)) throw { code: 'catalog-invalid' }
        showCatalog(value)
        catalogError = value.stale ? catalogFailure(value.error) : ''
      } catch (error) {
        if (!closed && catalogAvailable) catalogError = catalogFailure(error)
      } finally { loadingCatalog = false; render() }
    })())
  }
  function catalogFailure(error: unknown) {
    return failureMessage(code(error)?.startsWith('catalog-') ? error : { code: 'catalog-unavailable' })
  }
  function installFromCatalog(entry: CatalogEntry): Promise<void> {
    if (closed || !installationExpanded || !catalogAvailable || catalogRows.get(entry)?.button.disabled !== false) return Promise.resolve()
    const requestId = nextRequestId(), { appId, version, archiveDigest } = entry
    catalogRequests.set(archiveDigest, requestId)
    busy = true; revision++; message = 'pkgSubmitting'; render()
    return track((async () => {
      try {
        const value = await request(`${api}/catalog/install`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId, appId, version, archiveDigest }) })
        if (closed) return
        if (!operation(value) || value.requestId !== requestId || value.archiveDigest !== archiveDigest || !value.fromCatalog) throw { code: 'invalid-response' }
        remember(value); message = ''
      } catch (error) {
        if (closed) return
        const reason = code(error)
        if (reason === 'catalog-stale') {
          catalogError = failureMessage(error); message = ''
        } else if (reason?.startsWith('catalog-') || reason === 'request-conflict' || reason === 'operation-conflict' || reason === 'service-closing' || reason === 'archive-size-limit') {
          message = failureMessage(error)
        } else {
          // A dropped response may follow durable acceptance. Only observe the
          // original request, even when the directory is refreshed or folded.
          if (!operations.some(job => job.requestId === requestId)) uncertain.add(requestId)
          message = ''
        }
      } finally {
        busy = false
        if (!closed) { render(); void refresh(true) }
      }
    })())
  }
  function latestOperation(value: Operation): Operation {
    const previous = operations.find(item => item.id === value.id)
    return typeof previous?.revision === 'number' && typeof value.revision === 'number' && previous.revision > value.revision ? previous : value
  }
  function remember(value: Operation): Operation {
    const latest = latestOperation(value)
    operations = [...operations.filter(item => item.id !== latest.id), latest]
    uncertain.delete(value.requestId)
    return latest
  }
  function toggleInstallation() {
    if (closed || busy || preparingActivation || activationAttempt) return
    installationExpanded = !installationExpanded
    if (installationExpanded) container.scrollTop = 0
    if (!installationExpanded) { selected = null; trustedDirectory = false; input.value = ''; directoryInput.value = '' }
    render(); void loadCatalog()
  }
  function select(file: File | null) {
    if (closed || busy) return
    if (file) installationExpanded = true
    selected = null; trustedDirectory = false; input.value = ''; directoryInput.value = ''; message = ''
    if (file) { const issue = validateLocalApplicationArchive(file); if (issue) message = issue; else selected = { sourceFormat: 'archive', file, name: file.name, size: file.size } }
    render()
  }
  function selectDirectory(files: readonly File[]) {
    if (closed || busy) return
    if (files.length) installationExpanded = true
    selected = null; trustedDirectory = false; input.value = ''; directoryInput.value = ''; message = ''
    if (files.length) { try { selected = { sourceFormat: 'directory', ...browserApplicationDirectory(files) } } catch (error) { message = failureMessage(error) } }
    render()
  }
  function trustDirectory(trusted: boolean) { if (closed || busy || selected?.sourceFormat !== 'directory') return; trustedDirectory = trusted; render() }
  input.addEventListener('change', () => { select(input.files?.item(0) ?? null) })
  directoryInput.addEventListener('change', () => { selectDirectory(Array.from(directoryInput.files ?? [])) })
  trustInput.addEventListener('change', () => { trustDirectory(trustInput.checked) })
  function refresh(fresh = false): Promise<void> {
    if (closed) return Promise.resolve()
    if (read) return fresh ? read.then(() => refresh()) : read
    const observed = revision
    let task!: Promise<void>
    task = (async () => {
      try {
        const value = await request(api, { signal: observations.signal })
        if (closed || observed !== revision) return
        if (!status(value)) throw { code: 'invalid-response' }
        registryRevision = value.registryRevision; lifecycleAvailable = value.lifecycleAvailable === true; actual = value.actual ?? []; activations = (value.activations ?? []).filter(activation)
        available = value.available; trustedPublisherCount = value.trustedPublisherCount; installations = value.installations
        catalogAvailable = value.catalogAvailable === true
        if (!catalogAvailable && (catalog || catalogError)) { showCatalog(); catalogError = '' }
        if (catalogAvailable && installationExpanded) void loadCatalog()
        const seen = new Set(value.operations.map(item => item.id))
        // File jobs remain durable in the ledger. A delayed list cannot remove
        // a newly accepted job or replace its newer mutation receipt.
        operations = [...value.operations.map(latestOperation), ...operations.filter(item => !seen.has(item.id))]
        for (const item of operations) uncertain.delete(item.requestId)
        const currentActivation = activationAttempt && activations.find(item => item.requestId === activationAttempt!.requestId)
        if (currentActivation) { activationAttempt!.id = currentActivation.id; void continueActivation(currentActivation) }
        if (message === 'pkgStatusUnavailable') message = ''
      } catch { if (!closed && observed === revision) { available = undefined; message = 'pkgStatusUnavailable' } }
      finally { if (read === task) read = undefined; render() }
    })()
    read = task; render(); return track(task)
  }
  function rememberActivation(value: Activation) {
    const previous = activations.find(item => item.id === value.id)
    if (previous && previous.revision > value.revision) return previous
    activations = [...activations.filter(item => item.id !== value.id), value]; return value
  }
  function finishActivation(value: Activation) {
    const attempt = activationAttempt; if (!attempt || value.requestId !== attempt.requestId) return
    if (value.phase === 'completed' && (value.roles ?? []).every(role => role.ready)) {
      message = value.kind === 'remove' ? 'pkgRemovalReload' : 'pkgReadyReload'; render()
      activationAttempt = undefined
      if (closed && timer !== undefined) clearInterval(timer)
      ;(options.reload ?? (() => location.reload()))(removedApplicationIds(value)); return
    }
    if (value.phase === 'cancelled') { attempt.lease.release(); activationAttempt = undefined; message = value.kind === 'remove' ? 'pkgRemovalAborted' : 'pkgActivationAborted'; if (closed && timer !== undefined) clearInterval(timer) }
    else if (value.phase === 'recovery-required') { message = value.kind === 'remove' ? 'pkgRemovalPaused' : 'pkgActivationPaused'; if (closed && timer !== undefined) clearInterval(timer) }
    render()
  }
  function continueActivation(value: Activation): Promise<void> {
    const attempt = activationAttempt
    if (!attempt || attempt.requestId !== value.requestId) return Promise.resolve()
    value = rememberActivation(value); if (attempt.recoveryRequested && value.protected === true) attempt.recovery = true; finishActivation(value)
    if (value.protected !== true || value.phase !== 'prepared' && !(value.phase === 'recovery-required' && attempt.recovery) || attempt.commitSent || attempt.driving || attempt.aborted || activationAttempt !== attempt) return Promise.resolve()
    attempt.driving = true
    return track((async () => {
      try {
        // The backend has frozen activity; recheck and join every interface's
        // real disposal before granting permission to restart any process.
        await attempt.lease.disposeForRestart()
      } catch (error) {
        const issue = failureMessage(error); message = issue; render(); attempt.aborted = true
        let confirmed = false
        try {
          const cancelled = await request(`${api}/activations/${encodeURIComponent(value.id)}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
          if (!activation(cancelled)) throw { code: 'invalid-response' }
          finishActivation(rememberActivation(cancelled)); confirmed = true
        } catch { /* Unknown release remains protected and is never automatically replayed. */ }
        message = confirmed ? issue : [issue, 'pkgReleaseUnconfirmed']
        render(); if (confirmed) attempt.lease.release(); attempt.driving = false; return
      }
      attempt.commitSent = true; message = 'pkgRestarting'; render()
      try {
        const committed = await request(`${api}/activations/${encodeURIComponent(value.id)}/commit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
        if (!activation(committed)) throw { code: 'invalid-response' }
        finishActivation(rememberActivation(committed))
      } catch { message = 'pkgRestartUnconfirmed'; render() }
      finally { attempt.driving = false }
    })())
  }
  function pollActivation(): Promise<void> {
    const attempt = activationAttempt
    if (!attempt || activationRead || attempt.driving) return activationRead ?? Promise.resolve()
    const task = (async () => {
      try { const result = await request(attempt.id ? `${api}/activations/${encodeURIComponent(attempt.id)}` : `${api}?requestId=${encodeURIComponent(attempt.requestId)}`); const value = attempt.id ? result : object(result) && Array.isArray(result.activations) ? result.activations.find(activation) : undefined; if (activation(value)) { attempt.id = value.id; await continueActivation(value) } }
      catch { if (!closed) { message = 'pkgReconnecting'; render() } }
    })().finally(() => { if (activationRead === task) activationRead = undefined })
    activationRead = task; return track(task)
  }
  function applyChanges(): Promise<void> { return beginChange('activate') }
  function removeApplication(appId: string): Promise<void> {
    if (activations.some(value => value.kind === 'remove' && !['completed', 'cancelled'].includes(value.phase) && value.targets?.some(target => target.identity.appId === appId))) return Promise.resolve()
    if (!installations.some(facts => facts.appId === appId && facts.installed.some(item => item.state !== 'removed' && item.state !== 'reclaiming'))) return Promise.resolve()
    return beginChange('remove', [appId])
  }
  function beginChange(kind: 'activate' | 'remove', appIds?: readonly string[]): Promise<void> {
    if (closed || busy || preparingActivation || activationAttempt || !options.activation || !lifecycleAvailable || registryRevision === undefined || kind === 'activate' && !installations.some(facts => facts.pending)) return Promise.resolve()
    const expectedRegistryRevision = registryRevision, requestId = nextRequestId(); preparingActivation = true; message = 'pkgCheckingViews'; render()
    return track((async () => {
      let lease: ApplicationInterfaceLease | undefined
      try {
        lease = await options.activation!.prepare()
        if (closed) { lease.release(); return }
        activationAttempt = { requestId, lease, commitSent: false, driving: false }
        message = 'pkgProtecting'; render()
        const value = await request(`${api}/activations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId, expectedRegistryRevision, ...(kind === 'remove' ? { kind, appIds } : {}) }) })
        if (!activation(value)) throw { code: 'invalid-response' }
        activationAttempt.id = value.id; await continueActivation(value)
      } catch (error) {
        if (code(error) && code(error) !== 'invalid-response') { lease?.release(); activationAttempt = undefined; message = failureMessage(error) }
        else message = 'pkgRequestUnconfirmed'
      } finally { preparingActivation = false; render(); if (!closed) void refresh(true) }
    })())
  }
  function recoverActivation(id: string): Promise<void> {
    const prior = activations.find(value => value.id === id)
    if (closed || busy || preparingActivation || activationAttempt && (activationAttempt.id !== id || activationAttempt.driving) || !options.activation || !lifecycleAvailable || prior?.phase !== 'recovery-required') return Promise.resolve()
    preparingActivation = true; message = 'pkgCheckingRecovery'; render()
    return track((async () => {
      let lease: ApplicationInterfaceLease | undefined
      try {
        lease = await options.activation!.prepare()
        if (closed) { lease.release(); return }
        const attempt = { requestId: prior.requestId, id, lease, commitSent: false, driving: false, recovery: false, recoveryRequested: true }; activationAttempt = attempt
        const value = await request(`${api}/activations/${encodeURIComponent(id)}/resume`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
        if (!activation(value)) throw { code: 'invalid-response' }
        attempt.recovery = true; await continueActivation(value)
      } catch (error) {
        if (code(error) && code(error) !== 'invalid-response') { lease?.release(); activationAttempt = undefined; message = failureMessage(error) }
        else message = 'pkgRecoveryUnconfirmed'
      } finally { preparingActivation = false; render(); if (!closed) void refresh(true) }
    })())
  }
  function install(): Promise<void> {
    if (closed || busy || preparingActivation || activationAttempt || !selected || available !== true || (selected.sourceFormat === 'directory' ? !trustedDirectory : trustedPublisherCount === 0)) return Promise.resolve()
    const source = selected, requestId = nextRequestId()
    busy = true; revision++; message = source.sourceFormat === 'directory' ? 'pkgReadingDirectory' : 'pkgHashing'; render()
    return track((async () => {
      let accepted = false
      try {
        const file = source.sourceFormat === 'directory' ? await readBrowserApplicationDirectory(source, observations.signal) : source.file
        if (closed) return
        const digest = await hash(file)
        if (closed) return
        if (!/^[a-f0-9]{64}$/.test(digest)) throw { code: 'digest-invalid' }
        message = 'pkgSubmitting'; uncertain.add(requestId); render()
        // Accepted mutations are joined on disposal; closing the panel never cancels a server job.
        const value = await request(`${api}/operations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId, filename: file.name, archiveDigest: digest, archiveSize: file.size, ...(source.sourceFormat === 'directory' ? { sourceFormat: 'directory', localTrust: true } : {}) }) })
        accepted = true
        if (closed) return
        if (!operation(value)) throw { code: 'invalid-response' }
        const acceptedJob = remember(value)
        if (acceptedJob.phase !== 'accepted' && acceptedJob.phase !== 'receiving') { message = operationMessage(acceptedJob, installations, actual, activations); return }
        message = 'pkgUploading'; render()
        const uploaded = await request(`${api}/operations/${encodeURIComponent(value.id)}/archive`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: file })
        if (closed) return
        if (!operation(uploaded)) throw { code: 'invalid-response' }
        message = operationMessage(remember(uploaded), installations, actual, activations)
      } catch (error) {
        if (!closed) { message = uncertain.has(requestId) || accepted ? 'pkgUploadUnconfirmed' : failureMessage(error) }
      } finally {
        selected = null; trustedDirectory = false; input.value = ''; directoryInput.value = ''; busy = false
        if (!closed) { render(); void refresh(true) }
      }
    })())
  }
  function control(id: string, action: ControlAction): Promise<void> {
    const previous = controlling.get(id)
    if (closed || previous?.has(action) || action !== 'cancel' && previous?.size) return Promise.resolve()
    const actions = previous ?? new Set<ControlAction>(); actions.add(action); controlling.set(id, actions)
    revision++; message = ''; render()
    return track((async () => {
      try {
        const value = await request(`${api}/operations/${encodeURIComponent(id)}/${action === 'cancel' ? 'cancel' : 'recover'}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action === 'cancel' ? {} : { action: action === 'discard' ? 'discard' : 'resume' }) })
        if (closed) return
        if (!operation(value)) throw { code: 'invalid-response' }
        remember(value); message = action === 'cancel' ? 'pkgCancelConfirmed' : action === 'discard' ? 'pkgDiscarded' : 'pkgChecked'
      } catch { if (!closed) message = 'pkgResultUnconfirmed' }
      finally { actions.delete(action); if (!actions.size) controlling.delete(id); if (!closed) { render(); void refresh(true) } }
    })())
  }
  const pollMs = options.pollMs ?? 2000
  const timer = pollMs > 0 ? setInterval(() => { if (activationAttempt) void pollActivation(); if (!closed && !document.hidden && (uncertain.size || operations.some(item => !finished(item.phase)))) void refresh() }, pollMs) : undefined
  function dispose(): Promise<void> {
    if (disposal) return disposal
    closed = true; observations.abort(); if (!activationAttempt && timer !== undefined) clearInterval(timer)
    selected = null; trustedDirectory = false; input.value = ''; directoryInput.value = ''; installEntry.remove(); root.remove(); footer.remove()
    disposal = Promise.allSettled([...work]).then(() => undefined); return disposal
  }
  refreshLocale(); void refresh()
  return { refreshLocale, select, selectDirectory, trustDirectory, install, applyChanges, removeApplication, recoverActivation, refresh: async (fresh = false) => { await refresh(fresh); await pollActivation() }, cancel: (id: string) => control(id, 'cancel'), recover: (id: string) => control(id, 'recover'), discard: (id: string) => control(id, 'discard'), dispose,
    snapshot: () => ({ closed, busy, available, installationExpanded, selectedFilename: selected?.name ?? null, selectedSourceFormat: selected?.sourceFormat ?? null, trustedDirectory, message: messageText(), installations, operations, registryRevision, lifecycleAvailable, actual, activations, activationPending: preparingActivation || !!activationAttempt, uncertainRequestIds: [...uncertain] }) }
}
