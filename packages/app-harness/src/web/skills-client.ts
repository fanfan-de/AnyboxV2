import type { SkillDescriptor, SkillDocument } from '../core/skill/port.js'
import type { Api } from './client-types.js'
import { createPageRequests } from './page-lifecycle.js'

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (className) node.className = className
  return node
}

function button(label: string, action: () => void, style = 'secondary-button') {
  const node = el('button', label, style)
  node.type = 'button'
  node.addEventListener('click', action)
  return node
}

const skillPath = (name: string) => `/skills/${encodeURIComponent(name)}`
const fetchList = async (api: Api, signal?: AbortSignal) =>
  (await api<{ skills: readonly SkillDescriptor[] }>('/skills', undefined, signal)).skills

/** One editor per service. Unsubmitted Markdown never enters browser storage. */
export function setupSkillsSettings(source: Api, messageFor: (error: unknown) => string, panel: HTMLElement) {
  const owned = createPageRequests(source), { api } = owned
  const header = el('header', undefined, 'settings-panel-heading')
  const title = el('h3', 'Skill 管理'); title.id = 'agent--skills-title'
  header.append(title, el('p', '当前服务的所有 Agent 和项目共享已启用的 Skill。模型可按需读取，也可在消息开头输入 / 选择。'))
  const notice = el('p', undefined, 'session-defaults-notice')
  notice.setAttribute('role', 'status'); notice.hidden = true
  const controls = el('fieldset', undefined, 'skill-controls')
  const toolbar = el('div', undefined, 'settings-title-row')
  const count = el('h4'), actions = el('div', undefined, 'settings-actions')
  const add = button('导入 Skill', () => edit(), 'primary-button')
  add.disabled = true
  actions.append(button('刷新', () => void refresh()), add)
  toolbar.append(count, actions)
  const list = el('div', undefined, 'skill-list')
  const editor = el('form', undefined, 'settings-card skill-editor')
  const heading = el('h4'), file = el('input'), input = el('textarea')
  file.type = 'file'; file.accept = '.md,text/markdown'; file.setAttribute('aria-label', '选择本地 SKILL.md')
  input.rows = 12; input.spellcheck = false; input.required = true
  input.placeholder = '---\nname: code-review\ndescription: 审查代码变更时使用\n---\n\n在这里填写操作步骤。'
  input.setAttribute('aria-label', 'SKILL.md 原文')
  const save = el('button'); save.type = 'submit'
  const back = button('返回列表', () => showList())
  const editButtons = el('div', undefined, 'settings-actions'); editButtons.append(save, back)
  editor.append(heading, el('p', '选择本地 SKILL.md 或粘贴完整内容。仅导入当前文件，请确认内容可信且不含密钥。'), file, input, editButtons)
  editor.hidden = true
  controls.append(toolbar, editor, list)
  panel.replaceChildren(header, notice, controls)

  let skills: readonly SkillDescriptor[] = []
  let target: SkillDescriptor | undefined
  // A textarea normalizes CRLF. Keep the original UTF-8 text until the user edits it.
  let fileSource: string | undefined
  let baseline = '', disposed = false, active: Promise<void> | undefined, confirming = false, writing = false
  const dirty = () => !editor.hidden && baseline !== input.value
  const notify = (text = '', error = false) => {
    notice.textContent = text; notice.hidden = !text; notice.dataset.error = String(error)
  }
  const perform = (task: () => Promise<void>, mode: 'view' | 'edit' = 'edit') => {
    if (active || disposed) return active ?? Promise.resolve()
    writing = mode === 'edit'
    controls.disabled = true; notify()
    active = Promise.resolve().then(task).catch(error => {
      if (!disposed) notify(error?.status === 404 && error?.code !== 'skill-missing'
        ? '当前服务不支持 Skill 管理，请升级 harness server。' : messageFor(error), true)
    }).finally(() => { controls.disabled = false; active = undefined; writing = false })
    return active
  }
  const updateEditor = () => {
    confirming = false
    save.textContent = target ? '更新 Skill' : '导入并启用'
    save.disabled = !input.value.trim() || !dirty()
    back.textContent = dirty() ? '放弃修改' : '返回列表'
  }
  function edit(skill?: SkillDocument) {
    target = skill; fileSource = undefined
    heading.textContent = skill ? `更新 /${skill.name}` : '导入 Skill'
    input.value = skill?.source ?? ''
    baseline = input.value
    file.value = ''
    editor.hidden = false; toolbar.hidden = list.hidden = true
    updateEditor(); notify()
  }
  function showList(message = '') {
    input.value = baseline = file.value = ''; target = undefined; fileSource = undefined
    editor.hidden = true; toolbar.hidden = list.hidden = false
    count.textContent = `已启用 ${skills.filter(skill => skill.enabled).length} / ${skills.length}`
    list.replaceChildren(...skills.map(skill => {
      const row = el('section', undefined, 'settings-card skill-row')
      const status = el('span', skill.enabled ? '已启用' : '已停用')
      status.dataset.enabled = String(skill.enabled)
      const name = el('h4', `/${skill.name}`); name.append(status)
      const buttons = el('div', undefined, 'settings-actions')
      const open = button('查看 / 更新', () => void perform(async () => {
        const { skill: document } = await api<{ skill: SkillDocument }>(skillPath(skill.name))
        edit(document)
      }, 'view'))
      const toggle = button(skill.enabled ? '停用' : '启用', () => void perform(async () => {
        const { skill: saved } = await api<{ skill: SkillDescriptor }>(`${skillPath(skill.name)}/enabled`,
          { enabled: !skill.enabled, expectedDigest: skill.digest })
        skills = skills.map(item => item.name === saved.name ? saved : item)
        showList(`已${saved.enabled ? '启用' : '停用'} /${saved.name}，下次运行生效。`)
      }))
      const remove = button('删除', () => {
        buttons.replaceChildren(el('strong', `确认删除 /${skill.name} 的 SKILL.md？`), button('取消', () => showList()),
          button('确认删除', () => void perform(async () => {
            await api(`${skillPath(skill.name)}/remove`, { expectedDigest: skill.digest })
            skills = skills.filter(item => item.name !== skill.name)
            showList(`已删除 /${skill.name}。`)
          }), 'skill-delete'))
      }, 'secondary-button skill-delete')
      buttons.append(open, toggle, remove)
      row.append(name, el('p', skill.description), buttons)
      return row
    }))
    if (!skills.length) list.append(el('p', '还没有 Skill。导入一个 SKILL.md 即可开始使用。'))
    notify(message)
  }
  function refresh() {
    if (!editor.hidden) return Promise.resolve()
    return perform(async () => {
      skills = await fetchList(api)
      add.disabled = false
      showList()
    }, 'view')
  }
  input.addEventListener('input', () => { fileSource = undefined; notify(); updateEditor() })
  file.addEventListener('change', () => {
    const selection = file.files?.[0]; file.value = ''
    if (!selection) return
    if (selection.size > 65536) return notify('SKILL.md 最多 64 KiB。', true)
    void perform(async () => {
      try {
        fileSource = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await selection.arrayBuffer())
        input.value = fileSource
      }
      catch { return notify('请确认文件可读且采用 UTF-8 编码。', true) }
      updateEditor()
    })
  })
  editor.addEventListener('submit', event => {
    event.preventDefault()
    if (active || !dirty() || save.disabled) return
    const previous = target
    if (previous && !confirming) {
      confirming = true
      save.textContent = '确认覆盖'
      notify(`将替换 /${previous.name} 的 SKILL.md，启用状态保持不变。`)
      return
    }
    const body = { source: fileSource ?? input.value, ...(previous ? { expectedDigest: previous.digest } : {}) }
    updateEditor()
    void perform(async () => {
      const { skill } = await api<{ skill: SkillDescriptor }>('/skills', body)
      skills = [...skills.filter(item => item.name !== skill.name), skill].sort((a, b) => a.name.localeCompare(b.name))
      showList(`已${previous ? '更新' : '导入'} /${skill.name}。`)
    })
  })
  return {
    refresh,
    canLeave: () => !dirty() && !writing,
    async dispose() { disposed = true; await owned.dispose(); await active },
  }
}

/** Commands are meaningful only at the beginning of the message. Never rewrite a path or a selection. */
export function skillQuery(value: string, caret: number) {
  const token = /^\/([^\s/]{0,64})(?=\s|$)/u.exec(value)
  return token && token[0].length === caret ? token[1] : undefined
}

let pickerId = 0
export function createSkillPicker(api: Api, input: HTMLTextAreaElement) {
  const picker = el('div', undefined, 'skill-picker'), list = el('div'), hint = el('div', undefined, 'file-hint')
  picker.hidden = true
  list.id = `agent--skill-options-${++pickerId}`
  list.setAttribute('role', 'listbox'); list.setAttribute('aria-label', '选择 Skill')
  hint.setAttribute('role', 'status')
  picker.append(list, hint)
  input.before(picker)
  const listeners = new AbortController(), options = { signal: listeners.signal }
  let current: AbortController | undefined, catalog: readonly SkillDescriptor[] | undefined
  let matches: readonly SkillDescriptor[] = [], selected = 0, query: string | undefined
  const token = () => input.disabled || input.selectionStart !== input.selectionEnd ? undefined : skillQuery(input.value, input.selectionStart)
  function close() {
    if (picker.hidden) return
    current?.abort(); current = undefined; catalog = undefined; query = undefined; matches = []
    picker.hidden = true; list.replaceChildren()
    input.removeAttribute('aria-controls'); input.removeAttribute('aria-activedescendant')
    input.setAttribute('aria-expanded', 'false')
  }
  function choose(skill: SkillDescriptor) {
    if (query === undefined || token() !== query || !matches.includes(skill)) return close()
    const end = query.length + 1
    input.setRangeText(`/${skill.name} `, 0, end + (input.value[end] === ' ' ? 1 : 0), 'end')
    close()
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.focus()
  }
  const highlight = () => {
    for (const [index, option] of Array.from(list.children).entries()) option.setAttribute('aria-selected', String(index === selected))
    const active = list.children[selected]
    if (active) input.setAttribute('aria-activedescendant', active.id)
    else input.removeAttribute('aria-activedescendant')
    active?.scrollIntoView({ block: 'nearest' })
  }
  function render() {
    if (!catalog || query === undefined) return
    selected = 0
    const fragment = query.toLowerCase()
    matches = catalog.filter(skill => skill.name.includes(fragment) || skill.description.toLowerCase().includes(fragment))
      .sort((a, b) => Number(b.name.startsWith(fragment)) - Number(a.name.startsWith(fragment)))
    list.replaceChildren(...matches.map((skill, index) => {
      const item = button('/' + skill.name, () => choose(skill))
      item.append(el('small', skill.description))
      item.id = `${list.id}-${index}`; item.tabIndex = -1
      item.setAttribute('role', 'option')
      return item
    }))
    hint.textContent = matches.length ? '↑ ↓ 选择 · Enter 插入 · Esc 关闭'
      : catalog.length ? '没有匹配的 Skill。' : '请先在设置的「Skill 管理」中导入或启用 Skill。'
    highlight()
  }
  input.addEventListener('input', event => {
    query = token()
    if (query === undefined || (event as InputEvent).isComposing) return close()
    picker.hidden = false
    input.setAttribute('aria-controls', list.id); input.setAttribute('aria-expanded', 'true')
    if (current) return render()
    const request = new AbortController(); current = request
    hint.textContent = '正在读取 Skill…'
    void fetchList(api, request.signal).then(skills => {
      if (request.signal.aborted) return
      if (query !== token()) return close()
      catalog = skills.filter(skill => skill.enabled)
      render()
    }).catch(error => {
      if (request.signal.aborted) return
      if (error?.status === 404) return close()
      catalog = []
      hint.textContent = '当前服务无法读取 Skill。'
    })
  }, options)
  picker.addEventListener('mousedown', event => event.preventDefault(), options)
  input.addEventListener('blur', close, options)
  input.addEventListener('click', () => { if (query !== token()) close() }, options)
  return {
    close,
    keydown(event: KeyboardEvent) {
      if (picker.hidden || event.isComposing) return false
      if (query !== token()) { close(); return false }
      if (event.key === 'Escape') close()
      else if (matches.length && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        selected = (selected + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length
        highlight()
      } else if (!event.shiftKey && (event.key === 'Enter' || event.key === 'Tab') && matches[selected]) choose(matches[selected])
      else {
        if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) close()
        if (event.key !== 'Enter' || event.shiftKey || catalog || !current) return false
      }
      event.preventDefault()
      return true
    },
    dispose() { listeners.abort(); close() },
  }
}
