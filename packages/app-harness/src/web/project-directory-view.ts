import type { DirectoryPage, ProjectView } from './client-types.js'
import type { ProjectDirectoryTarget } from './harness-client.js'
import { type DirectorySnapshot, createDirectoryPositions, createProjectDirectoryController, createProjectDirectoryLauncher, createProjectEnvironmentController, environmentLabel, environmentStateLabel } from './project-directory-client.js'

const messages: Readonly<Record<string, string>> = {
  'directory-permission-denied': '目标 harness server 的运行账户没有访问此目录的权限。请选择可访问的目录，或返回主目录。',
  'directory-missing': '此目录已删除或路径不存在。保留了输入，你可以重试、修改路径或返回主目录。',
  'directory-not-directory': '此路径不是目录。请输入已有文件夹的绝对路径。',
  'directory-link-loop': '此符号链接形成循环，无法进入。',
  'directory-unavailable': '目标目录暂时无法读取，请重试。',
  'directory-browse-invalid': '目录路径或浏览参数无效，请检查后重试。',
  'directory-browse-expired': '目录浏览已过期，请重试重新读取当前位置。',
  'directory-browse-conflict': '目录页已改变，请重新读取当前位置。',
  'directory-browse-busy': '目标设备正在处理其他目录请求，请稍后重试。',
  'directory-browse-unsupported': '当前服务无法浏览目录，请重新打开目录选择窗口，或检查服务配置。',
  'directory-browse-cleanup-failed': '目录句柄未能正常关闭，请重启目标 harness server 后重试。',
  'directory-browse-cancelled': '目录读取已取消，可以重试。',
  'directory-name-invalid': '请输入有效的单个文件夹名称，不能包含路径分隔符，也不能使用“.”或“..”。',
  'directory-exists': '当前位置已存在同名文件或文件夹。请换一个名称，或取消新建后重新读取。',
  'directory-create-unsupported': '当前服务无法新建文件夹，请选择已有的文件夹。',
  'computer-environments-unavailable': '无法读取工作电脑列表，请重试。',
  'computer-environment-unavailable': '所选工作电脑暂不可用，请检查连接或重新选择。',
  'connection-changed': '此连接的配置已改变。为避免提交到错误设备，请刷新页面后重新选择。',
  'instance-mismatch': '此地址的实例身份已改变，已阻止浏览和提交。请关闭窗口并检查连接。',
}
export function directoryMessageFor(error: unknown, fallback: (error: unknown) => string): string {
  const code = error instanceof Error && 'code' in error ? String(error.code) : ''
  return messages[code] ?? fallback(error)
}


const icons = {
  computer: 'M5 4h14q2 0 2 2v9q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM12 17v3m-4 0h8',
  close: 'M6 6l12 12M6 18 18 6',
  back: 'm15 5-7 7 7 7',
  forward: 'm9 5 7 7-7 7',
  up: 'M12 20V4m-7 7 7-7 7 7',
  refresh: 'M20 10a8 8 0 1 0-.7 6M20 4v6h-6',
  edit: 'm15 5 4 4M4 16 16.5 3.5a2.8 2.8 0 0 1 4 4L8 20l-5 1Z',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0Zm-2 4.7 5.5 5.3',
  home: 'M3 10 12 3l9 7M5 9v11h5v-6h4v6h5V9',
  check: 'm5 12 4.5 4.5L19 7',
  folder: 'M2.5 6q0-2 2-2H10l2.5 3h7q2 0 2 2v9q0 2-2 2h-15q-2 0-2-2Z',
  create: 'M2.5 6q0-2 2-2H10l2.5 3h7q2 0 2 2v9q0 2-2 2h-15q-2 0-2-2ZM9 13.5h6m-3-3v6',
  sort: 'm6 15 6-6 6 6',
}
function icon(name: keyof typeof icons) {
  return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[name]}"/></svg>`
}
const folder = icon('folder')
const pickerMarkup = `
  <header class="directory-heading">
    <h2 id="agent--project-directory-title">选择项目目录</h2><span data-connection></span>
    <label title="改选工作电脑只影响本次添加的项目，不会更改默认工作电脑。">${icon('computer')}
      <span data-computer-name></span>${icon('sort')}
      <select data-environment aria-label="工作电脑" aria-describedby="agent--project-computer-hint"></select>
    </label>
    <button type="button" data-cancel aria-label="取消选择项目目录">${icon('close')}</button>
  </header>
  <div class="directory-notice" data-environment-notice hidden>
    <span id="agent--project-computer-hint" data-environment-hint role="status"></span>
    <button type="button" data-environments-retry hidden>重新读取工作电脑</button>
  </div>
  <div class="directory-notice" data-compat hidden>当前服务未提供目录浏览。请填写服务所在电脑上已有文件夹的绝对路径。</div>
  <div class="project-directory-toolbar" data-toolbar>
    <div class="directory-actions" data-navigation>
      <button type="button" data-back title="后退 (Alt + ←)" aria-label="后退">${icon('back')}</button>
      <button type="button" data-forward title="前进 (Alt + →)" aria-label="前进">${icon('forward')}</button>
      <button type="button" data-parent title="上一级 (Alt + ↑)" aria-label="上一级">${icon('up')}</button>
      <button type="button" data-home title="主目录" aria-label="主目录">${icon('home')}</button>
    </div>
    <div class="directory-address" data-address>
      <nav aria-label="当前目录层级" data-breadcrumbs></nav>
      <button type="button" data-edit title="编辑路径 (⌘ / Ctrl + L)" aria-label="编辑路径">${icon('edit')}</button>
      <form data-path-form hidden>
        <label for="agent--project-directory-path" data-path-label></label>
        <input id="agent--project-directory-path" data-path autocomplete="off" spellcheck="false">
        <button type="submit" data-jump>前往</button>
      </form>
    </div>
    <label data-filters>${icon('search')}<input data-filter type="search" placeholder="筛选当前目录" aria-label="筛选当前目录" autocomplete="off"></label>
  </div>
  <div class="directory-notice" data-error hidden><span data-error-message role="alert"></span><button type="button" data-retry>重试</button></div>
  <div class="directory-notice" data-status role="status"></div>
  <section class="directory-browser" data-browser aria-label="文件夹">
    <div class="directory-columns">
      <button type="button" data-sort><span data-page>文件夹</span>${icon('sort')}</button>
      <button type="button" data-next hidden>下一页</button>
      <label><input data-hidden type="checkbox">显示隐藏目录</label>
      <button type="button" data-restart title="重新读取" aria-label="重新读取">${icon('refresh')}</button>
      <button type="button" data-new hidden>${icon('create')}新建文件夹</button>
    </div>
    <form class="project-directory-create" data-create-form hidden>
      <div>${folder}<input data-create-name aria-label="新文件夹名称" placeholder="新文件夹名称" autocomplete="off" spellcheck="false" aria-describedby="agent--directory-parent">
        <button type="button" data-create-cancel>取消</button><button type="submit" data-create-submit>创建并进入</button></div>
      <p id="agent--directory-parent" data-create-parent></p><p data-create-error role="alert" hidden></p>
    </form>
    <p class="sr-only" id="agent--project-directory-help">单击选择，双击或按 Enter 打开文件夹。方向键移动选择，Alt + ↑ 返回上一级。</p>
    <ul class="project-directory-list" data-list aria-label="子目录" aria-describedby="agent--project-directory-help" tabindex="0"></ul>
    <div class="directory-empty" data-empty hidden>${icon('folder')}<span></span></div>
  </section>
  <footer class="project-directory-footer">
    <div class="directory-target" aria-live="polite" data-target>${folder}<span></span></div>
    <button type="button" data-native hidden title="使用本机系统目录窗口" aria-label="使用本机系统目录窗口">${icon('computer')}<span>系统选择文件夹</span></button>
    <button type="button" data-cancel>取消</button><button type="button" data-select>选择当前文件夹</button>
  </footer>`

function locationButton(part: { name: string; path: string }, current: boolean, root: boolean) {
  const button = document.createElement('button')
  button.type = 'button'; button.dataset.directoryPath = part.path; button.title = part.path
  const name = document.createElement('span')
  name.textContent = root && part.name === '/' ? '根目录' : part.name
  button.append(name)
  if (current) button.setAttribute('aria-current', 'location')
  return button
}

function directoryRow(entry: DirectoryPage['entries'][number]) {
  const item = document.createElement('li'), button = document.createElement('button')
  button.type = 'button'; button.dataset.directoryPath = entry.path; button.dataset.unavailable = String(!!entry.reason)
  button.className = 'project-directory-entry'; button.tabIndex = -1; button.innerHTML = folder
  const name = document.createElement('span')
  name.textContent = entry.name; button.append(name)
  if (entry.reason || entry.kind === 'symlink') {
    const detail = document.createElement('small')
    detail.textContent = entry.reason ? '无法打开' : '符号链接'
    button.append(detail)
  }
  button.title = entry.reason ? (messages[entry.reason] ?? '此目录暂不可用') : entry.name
  button.insertAdjacentHTML('beforeend', icon('check'))
  const open = document.createElement('button')
  open.type = 'button'; open.tabIndex = -1; open.dataset.openFolder = entry.path; open.innerHTML = icon('forward')
  open.setAttribute('aria-label', `打开 ${entry.name}`)
  item.append(button, open)
  return item
}

/** Owns one selection flow and its captured device until cancellation has exited. */
export function setupProjectDirectoryPicker(messageFor: (error: unknown) => string, selected: (project: ProjectView) => void, root: ParentNode) {
  const positions = createDirectoryPositions({ getItem: key => localStorage.getItem(key), setItem: (key, value) => localStorage.setItem(key, value) })
  const launcher = createProjectDirectoryLauncher()
  let active: { close(): Promise<void> } | undefined, disposed = false
  function restoreFocus(trigger: HTMLElement): void {
    if (disposed) return
    const restore = trigger.isConnected && trigger.getClientRects().length ? trigger : root.querySelector<HTMLElement>('#agent--toggle-sidebar')
    restore?.focus({ preventScroll: true })
  }
  function openBrowser(target: ProjectDirectoryTarget, trigger: HTMLElement): void {
    if (disposed || active) return
    const dialog = document.createElement('dialog')
    dialog.className = 'project-directory-dialog'
    dialog.setAttribute('aria-labelledby', 'agent--project-directory-title')
    dialog.innerHTML = pickerMarkup
    root.appendChild(dialog)
    const get = <T extends HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!
    get('[data-connection]').textContent = target.connection.name
    const path = get<HTMLInputElement>('[data-path]'), filter = get<HTMLInputElement>('[data-filter]'), hidden = get<HTMLInputElement>('[data-hidden]'), directoryName = get<HTMLInputElement>('[data-create-name]')
    const list = get<HTMLUListElement>('[data-list]'), breadcrumbs = get<HTMLElement>('[data-breadcrumbs]')
    const listeners = new AbortController(), options = { signal: listeners.signal }
    let editing = false, descending = false, lastPage: DirectoryPage | undefined, rowFocus = '', closing = false, focusAfterLoad = false
    let currentTarget: ProjectDirectoryTarget | undefined, switching = false, nativeBusy = false, nativeAvailable = false, nativeError: unknown, switchingGeneration = 0
    let nativeCheck: AbortController | undefined
    const nativeChecks = new Set<Promise<void>>()
    const environmentSelect = get<HTMLSelectElement>('[data-environment]')
    const environments = createProjectEnvironmentController(target, { changed: render })
    const makeController = (value: ProjectDirectoryTarget) => createProjectDirectoryController(value, { positions, changed: render, selected(project) { void close(); selected(project) } })
    let controller = makeController(target)
    let displayedEnvironments: ReturnType<typeof environments.snapshot>['environments'] | undefined
    let closingPromise: Promise<void> | undefined
    function close(): Promise<void> {
      if (closingPromise) return closingPromise
      closing = true; switchingGeneration++; nativeCheck?.abort(); listeners.abort(); dialog.close(); dialog.remove()
      const old = active
      closingPromise = Promise.allSettled([controller.close(), environments.close(), launcher.close(), ...nativeChecks]).then(() => {
        if (active === old) active = undefined
        restoreFocus(trigger)
      })
      return closingPromise
    }
    async function selectEnvironment(id?: string): Promise<void> {
      if (closing || nativeBusy || controller.snapshot().submitting || controller.snapshot().creating) return
      if (id !== undefined && !environments.select(id)) return
      const token = ++switchingGeneration
      nativeCheck?.abort(); nativeAvailable = false
      switching = true; currentTarget = undefined; nativeError = undefined; render()
      await Promise.allSettled([controller.close(), ...nativeChecks])
      if (closing || token !== switchingGeneration) return
      currentTarget = environments.target()
      switching = false; editing = false; rowFocus = ''; focusAfterLoad = false
      if (currentTarget) {
        controller = makeController(currentTarget); render()
        if (currentTarget.environment?.origin === 'local') {
          const captured = currentTarget, observation = new AbortController(); nativeCheck = observation
          const check = captured.nativeAvailable(observation.signal).then(value => {
            if (!closing && !observation.signal.aborted && token === switchingGeneration) { nativeAvailable = value; render() }
          }).catch(() => { /* A failed capability check keeps the optional system picker hidden. */ })
            .finally(() => nativeChecks.delete(check))
          nativeChecks.add(check)
        }
        await controller.initialize()
        if (!closing && token === switchingGeneration && (!dialog.contains(document.activeElement) || document.activeElement === get('[data-cancel]'))) {
          if (controller.snapshot().mode === 'manual') path.focus()
          else if (controller.snapshot().page) list.focus({ preventScroll: true })
        }
      }
      else render()
    }
    function rows() { return [...list.querySelectorAll<HTMLButtonElement>('.project-directory-entry:not(:disabled)')] }
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
    function renderPage(page?: DirectoryPage): void {
      const parts = page?.breadcrumbs ?? []
      breadcrumbs.replaceChildren(...parts.map((part, index) => locationButton(part, index === parts.length - 1, index === 0)))
      const entries = [...(page?.entries ?? [])].sort((a, b) => (descending ? -1 : 1) * collator.compare(a.name, b.name))
      list.replaceChildren(...entries.map(directoryRow))
      list.scrollTop = 0
      breadcrumbs.scrollLeft = breadcrumbs.scrollWidth
      get('[data-sort]').title = descending ? '本页按名称降序，点击改为升序' : '本页按名称升序，点击改为降序'
      get('[data-sort]').setAttribute('aria-label', get('[data-sort]').title)
      get('[data-sort]').classList.toggle('descending', descending)
    }
    function renderList(state: DirectorySnapshot, disabled: boolean): void {
      const page = state.page
      if (page !== lastPage) {
        if (lastPage?.path !== page?.path) rowFocus = ''
        lastPage = page
        renderPage(page)
      }
      if (disabled && list.contains(document.activeElement) && document.activeElement !== list) {
        focusAfterLoad = true; list.focus({ preventScroll: true })
      }
      list.setAttribute('aria-disabled', String(disabled))
      for (const button of list.querySelectorAll<HTMLButtonElement>('.project-directory-entry')) {
        button.disabled = disabled || button.dataset.unavailable === 'true'
        button.setAttribute('aria-pressed', String(button.dataset.directoryPath === state.selectedPath))
        button.tabIndex = -1
        ;(button.nextElementSibling as HTMLButtonElement).disabled = button.disabled
      }
      const values = rows(), focus = values.find(row => row.dataset.directoryPath === (state.selectedPath ?? rowFocus)) ?? values[0]
      if (focus) focus.tabIndex = 0
      if (!disabled) {
        // Navigation can disable the initiating button or replace the focused breadcrumb.
        // Keep keyboard shortcuts inside the dialog without stealing focus from an input.
        if (focusAfterLoad && document.activeElement === list) (focus ?? list).focus({ preventScroll: true })
        else if (dialog.open && (!dialog.contains(document.activeElement) || document.activeElement?.matches(':disabled'))) list.focus({ preventScroll: true })
        focusAfterLoad = false
      }
      const empty = !!page && page.entries.length === 0 && !state.loading && !state.error && !state.createFormOpen
      get('[data-empty]').hidden = !empty
      if (empty) get('[data-empty] span').textContent = page.nextPage !== null ? '本页没有匹配的文件夹，可查看下一页'
        : page.page > 0 ? '没有更多匹配的文件夹' : state.query ? '没有匹配的文件夹' : state.showHidden ? '没有子文件夹' : '没有可见的子文件夹'
      get('[data-page]').textContent = page ? `${page.page || page.nextPage !== null ? '第 ' + (page.page + 1) + ' 页 · ' : ''}${page.entries.length} 个文件夹` : ''
      const selected = page?.entries.find(entry => entry.path === state.selectedPath)
      const target = get('[data-target]')
      target.hidden = !page
      get('[data-target] span').textContent = selected?.name ?? page?.breadcrumbs.at(-1)?.name ?? ''
      target.title = selected?.path ?? page?.path ?? ''
      target.setAttribute('aria-label', `将选择 ${target.title}`)
    }
    function render(): void {
      if (closing) return
      const state = controller.snapshot(), environmentState = environments.snapshot()
      const unavailable = switching || environmentState.loading || !!environmentState.error || !currentTarget
      const busy = unavailable || nativeBusy || state.loading || state.submitting || state.creating, browsing = !unavailable && state.mode === 'browse'
      const failure = environmentState.error ?? nativeError ?? state.error
      const error = failure ? directoryMessageFor(failure, messageFor) : ''
      const needsSelection = !environmentState.loading && environmentState.environments.length > 0 && environmentState.selectedEnvironmentId === undefined
      if (displayedEnvironments !== environmentState.environments) {
        displayedEnvironments = environmentState.environments
        const choices = environmentState.environments.map(environment => {
          const option = document.createElement('option'); option.value = environment.environmentId
          const isDefault = environment.environmentId === environmentState.defaultEnvironmentId && environment.state === 'approved'
          option.textContent = `${environmentLabel(environment)}${isDefault ? '（默认）' : ''} · ${environmentStateLabel(environment)}`
          option.title = `${environment.environmentId}${environment.unitId ? ` · ${environment.unitId}` : ''}`
          option.disabled = environment.state !== 'approved'; return option
        })
        if (needsSelection) {
          const placeholder = document.createElement('option')
          placeholder.value = ''; placeholder.disabled = true; placeholder.textContent = '请选择工作电脑'
          choices.unshift(placeholder)
        }
        environmentSelect.replaceChildren(...choices)
      }
      environmentSelect.value = environmentState.selectedEnvironmentId ?? ''
      environmentSelect.disabled = environmentState.loading || !!environmentState.error || switching || nativeBusy || state.submitting || state.creating
      get('[data-environments-retry]').hidden = !environmentState.error && !needsSelection
      get<HTMLButtonElement>('[data-environments-retry]').disabled = environmentState.loading
      const environment = currentTarget?.environment, remote = environment?.origin === 'remote'
      get('[data-connection]').hidden = !remote
      get('[data-computer-name]').textContent = !environment ? '工作电脑' : remote ? environmentLabel(environment) : target.connection.name
      get('[data-environment-hint]').textContent = environmentState.loading ? '正在读取工作电脑…'
        : needsSelection ? '默认工作电脑不可用，请为这个项目选择其他电脑。'
        : switching ? '正在切换工作电脑…'
        : environment?.connectionState === 'offline' ? '这台工作电脑已离线。请在恢复连接后重试，或临时选择其他电脑。'
        : ''
      get('[data-environment-notice]').hidden = !get('[data-environment-hint]').textContent && get('[data-environments-retry]').hidden
      get('[data-native]').hidden = unavailable || remote || !environment || !nativeAvailable
      get<HTMLButtonElement>('[data-native]').disabled = busy || state.blocked || state.createFormOpen
      const locked = unavailable || nativeBusy || state.submitting || state.creating || state.blocked
      const manual = !unavailable && state.mode === 'manual'
      const dirty = !!state.page && state.pathInput !== state.page.path
      const addressing = manual || editing || !state.page || (dirty && !state.loading)
      dialog.classList.toggle('manual', manual)
      get('[data-toolbar]').hidden = !browsing && !manual
      get('[data-navigation]').hidden = get('[data-filters]').hidden = get('[data-browser]').hidden = !browsing
      get('[data-compat]').hidden = !manual || remote
      get('[data-path-form]').hidden = !addressing
      breadcrumbs.hidden = get('[data-edit]').hidden = addressing
      get('[data-path-label]').textContent = remote ? '工作电脑上的绝对路径' : '服务所在电脑上的路径'
      path.placeholder = remote ? '例如 /home/me/project 或 C:\\Projects\\example' : '输入文件夹的绝对路径'
      path.value = state.pathInput; filter.value = state.query; hidden.checked = state.showHidden
      path.disabled = locked; filter.disabled = hidden.disabled = locked || state.createFormOpen
      get('[data-jump]').hidden = !browsing
      get<HTMLButtonElement>('[data-jump]').disabled = locked || !state.pathInput
      get<HTMLButtonElement>('[data-edit]').disabled = locked
      get<HTMLButtonElement>('[data-back]').disabled = locked || !state.canBack
      get<HTMLButtonElement>('[data-forward]').disabled = locked || !state.canForward
      get<HTMLButtonElement>('[data-parent]').disabled = locked || !state.page?.parentPath
      for (const button of dialog.querySelectorAll<HTMLButtonElement>('[data-home], [data-breadcrumbs] button')) button.disabled = locked
      get('[data-new]').hidden = !browsing || state.creationSupported !== true
      get<HTMLButtonElement>('[data-new]').disabled = locked || !state.canStartCreate || state.createFormOpen
      get('[data-create-form]').hidden = !state.createFormOpen
      directoryName.value = state.directoryName; directoryName.disabled = state.creating || state.blocked
      get('[data-create-parent]').textContent = state.createPath ? `在 ${state.createPath} 中创建` : ''
      get<HTMLButtonElement>('[data-create-submit]').disabled = !state.canCreate
      get('[data-create-submit]').textContent = state.creating ? '正在创建…' : '创建并进入'
      get<HTMLButtonElement>('[data-create-cancel]').disabled = state.creating
      get('[data-create-error]').hidden = !state.createError
      get('[data-create-error]').textContent = state.createError ? directoryMessageFor(state.createError, messageFor) + (state.createNeedsRead && !state.blocked ? ' 请先重新读取当前位置，检查文件夹后再继续。' : '') : ''
      get<HTMLButtonElement>('[data-select]').disabled = busy || !state.canSelect
      get('[data-select]').textContent = state.submitting ? '正在添加…' : state.selectedPath || manual ? '选择文件夹' : '选择当前文件夹'
      for (const button of dialog.querySelectorAll<HTMLButtonElement>('[data-cancel]')) button.disabled = state.submitting
      get('[data-error]').hidden = !error; get('[data-error-message]').textContent = error
      get<HTMLButtonElement>('[data-retry]').hidden = unavailable || state.blocked || !state.hasRetry
      get<HTMLButtonElement>('[data-retry]').disabled = busy
      get('[data-status]').textContent = unavailable ? '' : nativeBusy ? '正在等待系统目录窗口…' : state.creating ? '正在目标设备创建文件夹…' : state.submitting ? '正在目标设备登记项目…' : state.loading && !state.page ? '正在读取目录…'
        : error ? (state.page ? `保留上次浏览位置：${state.page.path}` : '')
        : state.createNeedsRead && !state.createFormOpen ? '请重新读取当前位置，检查文件夹后再继续新建。'
        : manual ? '确认后将在所选电脑上校验并登记该路径。'
        : dirty && !state.loading ? '按 Enter 前往指定路径，或按 Esc 取消编辑。' : ''
      list.setAttribute('aria-busy', String(busy))
      get('[data-next]').hidden = state.page?.nextPage == null
      get<HTMLButtonElement>('[data-next]').disabled = busy || !state.canSelect
      get<HTMLButtonElement>('[data-restart]').disabled = busy || state.blocked
      get<HTMLButtonElement>('[data-sort]').disabled = busy || !state.canSelect
      if (browsing) renderList(state, busy || !state.canSelect)
      else {
        if (lastPage) { lastPage = undefined; renderPage() }
        get('[data-target]').hidden = true
      }
    }
    environmentSelect.addEventListener('change', () => { void selectEnvironment(environmentSelect.value) }, options)
    get('[data-environments-retry]').addEventListener('click', () => { void environments.initialize().then(() => selectEnvironment()) }, options)
    get('[data-native]').addEventListener('click', () => {
      if (!currentTarget || nativeBusy || switching || controller.snapshot().submitting) return
      const captured = currentTarget
      nativeBusy = true; nativeError = undefined; render()
      const done = launcher.open(captured, {
        browse() {},
        selected(project) { positions.set(captured.connection.instanceId, project.path, captured.environment?.environmentId); void close(); selected(project) },
        failed(error) { nativeError = error },
      })
      if (done) void done.finally(() => { if (!closing) { nativeBusy = false; render() } })
      else { nativeBusy = false; render() }
    }, options)
    function cancelCreate(): void {
      controller.cancelCreate()
      const button = get<HTMLButtonElement>('[data-new]')
      ;(button.disabled ? get(controller.snapshot().blocked ? '[data-cancel]' : '[data-restart]') : button).focus({ preventScroll: true })
    }
    get('[data-new]').addEventListener('click', () => { controller.beginCreate(); if (controller.snapshot().createFormOpen) directoryName.focus({ preventScroll: true }) }, options)
    directoryName.addEventListener('input', () => controller.setDirectoryName(directoryName.value), options)
    get<HTMLFormElement>('[data-create-form]').addEventListener('submit', event => {
      event.preventDefault()
      if (!controller.snapshot().canCreate) return
      void controller.createDirectory().then(() => {
        if (closing) return
        const state = controller.snapshot()
        if (state.closed || state.blocked || state.loading || state.creating || state.submitting) return
        if (state.createFormOpen && state.createError) directoryName.focus({ preventScroll: true })
        else if (!state.createFormOpen) {
          const destination = state.canSelect ? get('[data-select]') : path
          destination.focus({ preventScroll: true })
        }
      })
    }, options)
    get('[data-create-cancel]').addEventListener('click', cancelCreate, options)
    function editPath(): void {
      if (path.disabled || controller.snapshot().mode !== 'browse') return
      editing = true; render(); path.focus(); path.select()
    }
    function openFolder(value?: string) {
      editing = false
      void controller.navigate(value)
    }
    get('[data-edit]').addEventListener('click', editPath, options)
    get('[data-address]').addEventListener('click', event => {
      if (event.target === breadcrumbs || event.target === get('[data-address]')) editPath()
    }, options)
    breadcrumbs.addEventListener('click', event => {
      const button = (event.target as Element).closest<HTMLButtonElement>('button[data-directory-path]')
      if (!button || button.disabled) return
      if (button.hasAttribute('aria-current')) editPath()
      else openFolder(button.dataset.directoryPath)
    }, options)
    get<HTMLFormElement>('[data-path-form]').addEventListener('submit', event => {
      event.preventDefault()
      const state = controller.snapshot()
      if (state.mode === 'browse' && path.value) {
        openFolder(path.value)
        list.focus({ preventScroll: true })
      } else if (state.mode === 'manual' && state.canSelect) void controller.submit()
    }, options)
    path.addEventListener('input', () => controller.setPath(path.value), options)
    path.addEventListener('blur', () => {
      if (editing && path.value === controller.snapshot().page?.path) { editing = false; render() }
    }, options)
    filter.addEventListener('input', () => controller.filter(filter.value, hidden.checked), options)
    hidden.addEventListener('change', () => controller.filter(filter.value, hidden.checked), options)
    get('[data-home]').addEventListener('click', () => openFolder(), options)
    get('[data-back]').addEventListener('click', () => { editing = false; void controller.back() }, options)
    get('[data-forward]').addEventListener('click', () => { editing = false; void controller.forward() }, options)
    get('[data-parent]').addEventListener('click', () => { const parent = controller.snapshot().page?.parentPath; if (parent) openFolder(parent) }, options)
    get('[data-retry]').addEventListener('click', () => { editing = false; void controller.retry() }, options)
    get('[data-next]').addEventListener('click', () => { void controller.next() }, options)
    get('[data-restart]').addEventListener('click', () => { void controller.restart() }, options)
    get('[data-sort]').addEventListener('click', () => { descending = !descending; lastPage = undefined; render() }, options)
    get('[data-select]').addEventListener('click', () => { void controller.submit() }, options)
    list.addEventListener('click', event => {
      const button = (event.target as Element).closest<HTMLButtonElement>('button')
      if (button?.disabled) return
      if (button?.dataset.openFolder) openFolder(button.dataset.openFolder)
      else controller.selectEntry(button?.dataset.directoryPath)
    }, options)
    list.addEventListener('dblclick', event => {
      const button = (event.target as Element).closest<HTMLButtonElement>('.project-directory-entry')
      if (button && !button.disabled) openFolder(button.dataset.directoryPath)
    }, options)
    list.addEventListener('focusin', event => {
      const row = event.target as HTMLButtonElement
      if (row.dataset.directoryPath) rowFocus = row.dataset.directoryPath
    }, options)
    for (const button of dialog.querySelectorAll('[data-cancel]')) button.addEventListener('click', close, options)
    dialog.addEventListener('cancel', event => {
      event.preventDefault(); const state = controller.snapshot()
      if (state.createFormOpen && !state.creating) cancelCreate()
      else if (state.mode === 'browse' && state.page && (editing || !state.loading && state.page.path !== state.pathInput)) {
        editing = false
        if (state.pathInput !== state.page.path) controller.setPath(state.page.path)
        else render()
        get('[data-edit]').focus()
      } else if (state.selectedPath) controller.selectEntry()
      else if (!state.submitting) void close()
    }, options)
    dialog.addEventListener('close', close, options)
    dialog.addEventListener('keydown', event => {
      if (event.isComposing || controller.snapshot().mode !== 'browse' || switching || nativeBusy) return
      const key = event.key
      if ((event.metaKey || event.ctrlKey) && (key === 'l' || key === 'f')) {
        event.preventDefault()
        if (key === 'l') editPath()
        else { filter.focus(); filter.select() }
        return
      }
      if (event.altKey && ['ArrowLeft', 'ArrowRight', 'ArrowUp'].includes(key)) {
        event.preventDefault()
        get(key === 'ArrowLeft' ? '[data-back]' : key === 'ArrowRight' ? '[data-forward]' : '[data-parent]').click()
        return
      }
      if (!list.contains(event.target as Node)) return
      const values = rows(), index = values.indexOf(document.activeElement as HTMLButtonElement)
      if (key === 'ArrowLeft') { event.preventDefault(); get('[data-parent]').click(); return }
      if (key === 'Enter' || key === 'ArrowRight') {
        event.preventDefault()
        if (values[index]) openFolder(values[index].dataset.directoryPath)
        return
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return
      event.preventDefault()
      const next = key === 'Home' ? 0 : key === 'End' ? values.length - 1 : key === 'ArrowDown' ? Math.min(values.length - 1, index + 1) : Math.max(0, index - 1)
      if (values[next]) { values[next].focus(); controller.selectEntry(values[next].dataset.directoryPath) }
    }, options)
    active = { close }; render(); dialog.showModal(); void environments.initialize().then(() => selectEnvironment())
  }
  return {
    open(target: ProjectDirectoryTarget, trigger: HTMLElement): void {
      if (disposed || active) return
      openBrowser(target, trigger)
    },
    close() { return active?.close() ?? launcher.close() },
    async dispose() { disposed = true; await active?.close(); await launcher.dispose() },
  }
}
