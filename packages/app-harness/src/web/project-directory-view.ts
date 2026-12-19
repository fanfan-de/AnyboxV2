import type { ProjectView } from './client-types.js'
import type { ProjectDirectoryTarget } from './harness-client.js'
import { createDirectoryPositions, createProjectDirectoryController, createProjectDirectoryLauncher, createProjectEnvironmentController, environmentLabel, environmentStateLabel } from './project-directory-client.js'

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
  'directory-browse-unsupported': '该 harness server 暂不支持目录浏览，请升级远端 harness server 后重新打开。',
  'directory-browse-cleanup-failed': '目录句柄未能正常关闭，请重启目标 harness server 后重试。',
  'directory-browse-cancelled': '目录读取已取消，可以重试。',
  'directory-name-invalid': '请输入有效的单个文件夹名称，不能包含路径分隔符，也不能使用“.”或“..”。',
  'directory-exists': '当前位置已存在同名文件或文件夹。请换一个名称，或取消新建后重新读取。',
  'directory-create-unsupported': '该 harness server 暂不支持新建文件夹，请升级目标 harness server 后重新打开。',
  'computer-environments-unavailable': '无法读取工作电脑列表，请重试。',
  'computer-environment-unavailable': '所选工作电脑暂不可用，请检查连接或重新选择。',
  'connection-changed': '此连接的配置已改变。为避免提交到错误设备，请刷新页面后重新选择。',
  'instance-mismatch': '此地址的实例身份已改变，已阻止浏览和提交。请关闭窗口并检查连接。',
}
export function directoryMessageFor(error: unknown, fallback: (error: unknown) => string): string {
  const code = error instanceof Error && 'code' in error ? String(error.code) : ''
  return messages[code] ?? fallback(error)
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
    dialog.className = 'settings-dialog project-directory-dialog'
    dialog.setAttribute('aria-labelledby', 'agent--project-directory-title')
    dialog.innerHTML = `<header class="settings-heading"><h2 id="agent--project-directory-title"></h2><button type="button" class="close-settings" data-cancel aria-label="取消选择项目目录">×</button></header>
      <div class="project-directory-body">
        <label class="project-environment-label">工作电脑<select data-environment aria-describedby="agent--project-computer-hint"></select></label>
        <p class="settings-hint" id="agent--project-computer-hint" data-environment-hint role="status"></p><button type="button" class="secondary-button" data-environments-retry hidden>重新读取工作电脑</button>
        <button type="button" class="secondary-button" data-native hidden>使用本机系统目录窗口</button>
        <p class="project-directory-compat" data-compat hidden>此 harness server 版本不支持浏览目录。升级远端 harness server 后即可逐层选择；当前可以填写目标设备上已有文件夹的绝对路径。</p>
        <div class="project-directory-toolbar"><button type="button" class="secondary-button" data-parent>上一级</button><button type="button" class="secondary-button" data-home>主目录</button><button type="button" class="secondary-button" data-new hidden>新建文件夹</button></div>
        <nav class="project-directory-breadcrumbs" aria-label="当前目录层级" data-breadcrumbs></nav>
        <form class="project-directory-create" data-create-form hidden><p data-create-parent></p><label for="agent--project-directory-name">新文件夹名称</label><input id="agent--project-directory-name" data-create-name autocomplete="off" spellcheck="false" aria-describedby="agent--project-directory-create-help"><p class="settings-hint" id="agent--project-directory-create-help">在当前浏览目录中创建，创建后会进入新文件夹。</p><p class="project-directory-create-error" data-create-error role="alert" hidden></p><div class="project-directory-create-actions"><button type="button" class="secondary-button" data-create-cancel>取消新建</button><button type="submit" data-create-submit>创建并进入</button></div></form>
        <form class="project-directory-path" data-path-form><label for="agent--project-directory-path">目标设备上的路径</label><div><input id="agent--project-directory-path" data-path autocomplete="off" spellcheck="false" placeholder="由目标设备提供主目录"><button type="submit" class="secondary-button" data-jump>前往</button></div></form>
        <div class="project-directory-filters" data-filters><label>筛选当前目录<input data-filter type="search" placeholder="子目录名称" autocomplete="off"></label><label class="project-directory-hidden"><input data-hidden type="checkbox">显示隐藏目录</label></div>
        <p class="project-directory-status" data-status role="status" aria-live="polite"></p>
        <div class="project-directory-error" data-error hidden><p data-error-message role="alert"></p><button type="button" class="secondary-button" data-retry>重试</button></div>
        <ul class="project-directory-list" data-list aria-label="子目录" aria-describedby="agent--project-directory-help" tabindex="0"></ul>
        <div class="project-directory-pagination" data-pagination><span data-page></span><button type="button" class="secondary-button" data-restart>重新读取</button><button type="button" class="secondary-button" data-next hidden>下一页</button></div>
        <p class="settings-hint" id="agent--project-directory-help">双击或按 Enter 进入文件夹，↑↓ 移动焦点，Alt+↑ 返回上一级。选择按钮会登记当前路径。</p>
      </div><footer class="project-directory-footer"><button type="button" class="secondary-button" data-cancel>取消</button><button type="button" data-select>选择当前文件夹</button></footer>`
    root.appendChild(dialog)
    const get = <T extends HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!
    get('h2').textContent = `选择项目目录 · ${target.connection.name}`
    const path = get<HTMLInputElement>('[data-path]'), filter = get<HTMLInputElement>('[data-filter]'), hidden = get<HTMLInputElement>('[data-hidden]'), directoryName = get<HTMLInputElement>('[data-create-name]')
    const list = get<HTMLUListElement>('[data-list]'), breadcrumbs = get<HTMLElement>('[data-breadcrumbs]')
    const listeners = new AbortController(), options = { signal: listeners.signal }
    let lastPage: unknown, rowFocus = '', closing = false, focusAfterLoad = false
    let currentTarget: ProjectDirectoryTarget | undefined, switching = false, nativeBusy = false, nativeAvailable = false, nativeError: unknown, switchingGeneration = 0
    let nativeCheck: AbortController | undefined
    const nativeChecks = new Set<Promise<void>>()
    const environmentSelect = get<HTMLSelectElement>('[data-environment]')
    const environments = createProjectEnvironmentController(target, { changed: render })
    const makeController = (value: ProjectDirectoryTarget) => createProjectDirectoryController(value, { positions, changed: render, selected(project) { void close(); selected(project) } })
    let controller = makeController(target)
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
      switching = false; lastPage = undefined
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
      }
      else render()
    }
    function rows(): HTMLButtonElement[] { return [...list.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')] }
    function render(): void {
      if (closing) return
      const state = controller.snapshot(), environmentState = environments.snapshot()
      const unavailable = switching || environmentState.loading || !!environmentState.error || !currentTarget
      const busy = unavailable || nativeBusy || state.loading || state.submitting || state.creating, browsing = !unavailable && state.mode === 'browse'
      const failure = environmentState.error ?? nativeError ?? state.error
      const error = failure ? directoryMessageFor(failure, messageFor) : ''
      const needsSelection = !environmentState.loading && environmentState.environments.length > 0 && environmentState.selectedEnvironmentId === undefined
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
      environmentSelect.value = environmentState.selectedEnvironmentId ?? ''
      environmentSelect.disabled = environmentState.loading || !!environmentState.error || switching || nativeBusy || state.submitting || state.creating
      get('[data-environments-retry]').hidden = !environmentState.error && !needsSelection
      get<HTMLButtonElement>('[data-environments-retry]').disabled = environmentState.loading
      const environment = currentTarget?.environment, remote = environment?.origin === 'remote'
      get('[data-environment-hint]').textContent = environmentState.loading ? '正在读取工作电脑…'
        : needsSelection ? '默认工作电脑不可用，请为这个项目选择其他电脑。'
        : switching ? '正在切换工作电脑…'
        : environment?.connectionState === 'offline' ? '这台工作电脑已离线。请在恢复连接后重试，或临时选择其他电脑。'
        : environment ? '在这里改选只影响本次添加的项目，不会更改默认工作电脑。' : ''
      get('[data-native]').hidden = unavailable || remote || !environment || !nativeAvailable
      get<HTMLButtonElement>('[data-native]').disabled = busy || state.blocked
      get('[data-path-form]').hidden = unavailable
      get<HTMLLabelElement>('label[for="agent--project-directory-path"]').textContent = remote ? '工作电脑上的绝对路径' : '服务所在电脑上的路径'
      path.placeholder = remote ? '例如 /home/me/project 或 C:\\Projects\\example' : '由服务所在电脑提供主目录'
      path.value = state.pathInput; filter.value = state.query; hidden.checked = state.showHidden
      path.disabled = unavailable || nativeBusy || state.submitting || state.creating || state.blocked; filter.disabled = state.submitting || state.creating || state.blocked
      hidden.disabled = state.submitting || state.creating || state.blocked
      get('[data-new]').hidden = !browsing || state.creationSupported !== true
      get<HTMLButtonElement>('[data-new]').disabled = !state.canStartCreate || state.createFormOpen
      get('[data-create-form]').hidden = !state.createFormOpen
      directoryName.value = state.directoryName; directoryName.disabled = state.creating || state.blocked
      get('[data-create-parent]').textContent = state.createPath ? `在 ${state.createPath} 中创建` : ''
      get<HTMLButtonElement>('[data-create-submit]').disabled = !state.canCreate
      get('[data-create-submit]').textContent = state.creating ? '正在创建…' : '创建并进入'
      get<HTMLButtonElement>('[data-create-cancel]').disabled = state.creating
      get('[data-create-error]').hidden = !state.createError
      get('[data-create-error]').textContent = state.createError ? directoryMessageFor(state.createError, messageFor) + (state.createNeedsRead && !state.blocked ? ' 请先重新读取当前位置，检查文件夹后再继续。' : '') : ''
      get('[data-compat]').hidden = unavailable || remote || state.mode !== 'manual'
      get('#agent--project-directory-help').hidden = unavailable
      get('#agent--project-directory-help').textContent = state.mode === 'manual'
        ? '填写工作电脑上已有文件夹的绝对路径，点击“选择当前文件夹”后校验并登记。'
        : '双击或按 Enter 进入文件夹，↑↓ 移动焦点，Alt+↑ 返回上一级。选择按钮会登记当前路径。'
      get('[data-filters]').hidden = !browsing
      list.hidden = !browsing; get('[data-pagination]').hidden = !browsing
      breadcrumbs.hidden = !browsing
      get('[data-home]').hidden = !browsing; get('[data-parent]').hidden = !browsing
      get('[data-jump]').hidden = !browsing
      get<HTMLButtonElement>('[data-jump]').disabled = state.submitting || state.creating || state.blocked || !state.pathInput
      get<HTMLButtonElement>('[data-home]').disabled = state.submitting || state.creating || state.blocked
      get<HTMLButtonElement>('[data-parent]').disabled = !state.page?.parentPath || state.submitting || state.creating || state.blocked
      get<HTMLButtonElement>('[data-select]').disabled = busy || !state.canSelect
      get('[data-select]').textContent = state.submitting ? '正在添加…' : '选择当前文件夹'
      for (const button of dialog.querySelectorAll<HTMLButtonElement>('[data-cancel]')) button.disabled = state.submitting
      get('[data-error]').hidden = !error; get('[data-error-message]').textContent = error
      get<HTMLButtonElement>('[data-retry]').hidden = unavailable || state.blocked || !state.hasRetry
      get<HTMLButtonElement>('[data-retry]').disabled = busy
      const dirty = !!state.page && state.pathInput !== state.page.path
      get('[data-status]').textContent = unavailable ? '' : nativeBusy ? '正在等待系统目录窗口…' : state.creating ? '正在目标设备创建文件夹…' : state.submitting ? '正在目标设备登记项目…' : state.loading ? '正在读取目标设备目录…'
        : error ? (state.page ? `保留上次浏览位置：${state.page.path}` : '')
        : state.createNeedsRead && !state.createFormOpen ? '请重新读取当前位置，检查文件夹后再继续新建。'
        : state.mode === 'manual' ? '确认后将在上述目标设备校验并登记该路径。'
        : dirty ? '路径已编辑，按 Enter 或点击“前往”读取后再选择。'
        : state.page?.entries.length === 0 ? (state.page.nextPage !== null ? '这一页没有匹配的子目录，可以继续下一页。' : state.page.page > 0 ? '已读完此目录，没有更多匹配的子目录。' : state.query ? '没有匹配的子目录。' : state.showHidden ? '当前目录没有子目录。' : '当前目录没有可见子目录，可以尝试显示隐藏目录。') : state.page ? `当前位置：${state.page.path}` : ''
      list.setAttribute('aria-busy', String(busy)); list.setAttribute('aria-disabled', String(busy || !!error || state.blocked))
      get('[data-page]').textContent = state.page ? `第 ${state.page.page + 1} 页 · ${state.page.entries.length} 个目录` : ''
      get('[data-next]').hidden = state.page?.nextPage === null || state.page?.nextPage === undefined
      get<HTMLButtonElement>('[data-next]').disabled = busy || !!error || state.blocked
      get<HTMLButtonElement>('[data-restart]').disabled = busy || state.blocked
      if (state.page !== lastPage) {
        const hadListFocus = list.contains(document.activeElement) || focusAfterLoad
        lastPage = state.page
        breadcrumbs.replaceChildren(...(state.page?.breadcrumbs ?? []).map((part, index, all) => {
          const button = document.createElement('button'); button.type = 'button'; button.className = 'secondary-button'
          button.textContent = part.name; button.dataset.directoryPath = part.path
          if (index === all.length - 1) button.setAttribute('aria-current', 'location')
          button.addEventListener('click', () => { void controller.navigate(part.path) }, options)
          return button
        }))
        list.replaceChildren(...(state.page?.entries ?? []).map(entry => {
          const item = document.createElement('li'), button = document.createElement('button')
          button.type = 'button'; button.dataset.directoryPath = entry.path; button.dataset.unavailable = String(!!entry.reason)
          button.disabled = !!entry.reason
          button.className = 'project-directory-entry'; button.tabIndex = -1
          const name = document.createElement('span'), detail = document.createElement('small')
          name.textContent = entry.name; detail.textContent = entry.reason ? (messages[entry.reason] ?? '此目录暂不可用') : entry.kind === 'symlink' ? '符号链接' : '文件夹'
          button.append(name, detail)
          button.addEventListener('focus', () => { rowFocus = entry.path; for (const row of rows()) row.tabIndex = row === button ? 0 : -1 }, options)
          button.addEventListener('dblclick', () => { if (!button.disabled) void controller.navigate(entry.path) }, options)
          button.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); void controller.navigate(entry.path) } }, options)
          item.append(button); return item
        }))
        const focus = rows().find(row => row.dataset.directoryPath === rowFocus) ?? rows()[0]
        if (focus) focus.tabIndex = 0
        if (hadListFocus) { (focus ?? list).focus({ preventScroll: true }); focusAfterLoad = false }
      }
      if (busy && list.contains(document.activeElement) && document.activeElement !== list) { focusAfterLoad = true; list.focus({ preventScroll: true }) }
      for (const button of list.querySelectorAll<HTMLButtonElement>('button')) button.disabled = busy || !!error || state.blocked || button.dataset.unavailable === 'true'
      if (!busy && !error) {
        const values = rows(), focus = values.find(row => row.dataset.directoryPath === rowFocus) ?? values[0]
        for (const button of values) button.tabIndex = button === focus ? 0 : -1
        if (focusAfterLoad && document.activeElement === list) { (focus ?? list).focus({ preventScroll: true }); focusAfterLoad = false }
      }
      for (const button of breadcrumbs.querySelectorAll<HTMLButtonElement>('button')) button.disabled = state.submitting || state.creating || state.blocked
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
    get<HTMLFormElement>('[data-path-form]').addEventListener('submit', event => { event.preventDefault(); if (controller.snapshot().mode === 'browse' && path.value) void controller.navigate(path.value) }, options)
    path.addEventListener('input', () => controller.setPath(path.value), options)
    filter.addEventListener('input', () => controller.filter(filter.value, hidden.checked), options)
    hidden.addEventListener('change', () => controller.filter(filter.value, hidden.checked), options)
    get('[data-home]').addEventListener('click', () => { void controller.navigate() }, options)
    get('[data-parent]').addEventListener('click', () => { const parent = controller.snapshot().page?.parentPath; if (parent) void controller.navigate(parent) }, options)
    get('[data-retry]').addEventListener('click', () => { void controller.retry() }, options)
    get('[data-next]').addEventListener('click', () => { void controller.next() }, options)
    get('[data-restart]').addEventListener('click', () => { void controller.restart() }, options)
    get('[data-select]').addEventListener('click', () => { void controller.submit() }, options)
    for (const button of dialog.querySelectorAll('[data-cancel]')) button.addEventListener('click', close, options)
    dialog.addEventListener('cancel', event => {
      event.preventDefault(); const state = controller.snapshot()
      if (state.createFormOpen && !state.creating) cancelCreate()
      else if (!state.submitting) close()
    }, options)
    dialog.addEventListener('close', close, options)
    dialog.addEventListener('keydown', event => {
      if (event.altKey && event.key === 'ArrowUp') {
        event.preventDefault(); const parent = controller.snapshot().page?.parentPath; if (parent) void controller.navigate(parent)
      }
      if (!list.contains(event.target as Node) || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      event.preventDefault(); const values = rows(), index = values.indexOf(document.activeElement as HTMLButtonElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? values.length - 1 : event.key === 'ArrowDown' ? Math.min(values.length - 1, index + 1) : Math.max(0, index - 1)
      values[next]?.focus()
    }, options)
    active = { close }; render(); dialog.showModal(); environmentSelect.focus(); void environments.initialize().then(() => selectEnvironment())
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
