import type { InboxMessage, InboxView } from '../core/run/inbox.js'
import type { SessionController, SessionSnapshot } from './session-client.js'
import { choiceTarget, exitWarning, type InboxChoice } from './inbox-client.js'

function label(choice: InboxChoice): string {
  return choice.run ? (choice.run.input.trim().slice(0, 38) || '附件消息') + ' · ' + choice.run.id.slice(-6)
    : (choice.inbox?.paused ? '已暂停' : '准备下一轮') + ' · ' + choice.inbox?.id.slice(-6)
}

/** Verify what the user saw, even when a server update arrived before the pane repainted. */
export function destinationKey(state: SessionSnapshot) {
  const target = state.destination
  return JSON.stringify([state.position.viewNodeId, state.pending?.idempotencyKey, target?.mode, target?.selected?.run?.id,
    target?.selected?.inbox?.id, target?.previous?.id, target?.choices.map(choiceTarget)])
}

function button(text: string, name: string, disabled = false) {
  const control = document.createElement('button')
  control.type = 'button'; control.textContent = text; control.dataset.inboxAction = name; control.disabled = disabled
  return control
}

const attachments = (message: InboxMessage) => [
  message.images?.length ? `${message.images.length} 张图片` : '', message.files?.length ? `${message.files.length} 个文件` : '',
].filter(Boolean).join(' · ')

/** Edits belong to a specific server revision and never replace the main composer draft. */
export function createInboxView(root: HTMLElement, controller: SessionController, signal: AbortSignal, redraw: () => void) {
  root.innerHTML = `<div class="inbox-toolbar">
    <span class="inbox-hint" role="status"></span><select aria-label="选择排队或引导的任务"></select>
    <button type="button" data-inbox-action="continue">接着回答发送</button>
    <button type="button" data-inbox-action="parallel" title="从当前对话位置另开分支">并行发送</button>
    <button type="button" data-inbox-action="steer" title="立即引导 · ⌘/Ctrl + Enter" aria-keyshortcuts="Control+Enter Meta+Enter">立即引导</button>
    <button type="button" data-inbox-action="refresh">刷新</button>
  </div>
  <div class="inbox-other"></div>
  <div class="inbox-messages" aria-label="待处理消息"></div>
  <div class="inbox-editor" hidden><textarea rows="2" aria-label="编辑排队消息"></textarea>
    <button type="button" data-inbox-action="save">保存</button><button type="button" data-inbox-action="discard">取消编辑</button>
  </div>`
  const get = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!
  const action = (name: string) => get<HTMLButtonElement>(`[data-inbox-action="${name}"]`)
  const toolbar = get<HTMLElement>('.inbox-toolbar'), hint = get<HTMLElement>('.inbox-hint')
  const select = get<HTMLSelectElement>('select'), list = get<HTMLElement>('.inbox-messages')
  const other = get<HTMLElement>('.inbox-other')
  const editor = get<HTMLElement>('.inbox-editor'), text = get<HTMLTextAreaElement>('textarea')
  const parallel = action('parallel'), steer = action('steer'), next = action('continue'), retry = action('refresh')
  let rendered = '', optionsKey = '', listKey = '', otherKey = '', editing: InboxMessage | undefined, parent: string | null | undefined
  const current = () => {
    if (rendered === destinationKey(controller.snapshot())) return true
    redraw(); return false
  }
  const save = () => {
    if (!editing || action('save').disabled) return
    const source = editing
    void controller.inboxAction({ action: 'edit', id: source.id, revision: source.revision, input: text.value.trim() }).then(updated => {
      if (updated && source === editing) { editing = undefined; editor.hidden = true; redraw() }
    })
  }
  text.addEventListener('keydown', event => {
    if (event.isComposing) return
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); save() }
    if (event.key === 'Escape') { event.preventDefault(); editing = undefined; redraw() }
  }, { signal })
  select.addEventListener('change', () => {
    if (!current() || !select.value) return
    const selected = controller.snapshot().destination.choices[Number(select.value)]
    if (selected) controller.selectTarget(choiceTarget(selected))
  }, { signal })
  root.addEventListener('click', event => {
    const control = (event.target as Element).closest<HTMLButtonElement>('[data-inbox-action]')
    if (!control || control.disabled || !root.contains(control)) return
    const type = control.dataset.inboxAction
    if (type === 'discard') { editing = undefined; redraw(); return }
    if (type === 'save') { save(); return }
    if (type === 'refresh') { void controller.refresh(); return }
    if (!current()) return
    if (type === 'steer' || type === 'parallel' || type === 'continue') { void controller.submit(type); return }
    const row = control.closest<HTMLElement>('[data-message-id]')
    const snapshot = controller.snapshot().inbox
    const message = snapshot?.messages.find(value => value.id === row?.dataset.messageId)
    const owner = snapshot?.inboxes.find(value => value.id === message?.inboxId)
    if (!message || !owner || String(message.revision) !== row?.dataset.messageRevision ||
      String(owner.revision) !== row.dataset.inboxRevision) { redraw(); return }
    if (type === 'locate') { void controller.navigate(owner.currentNodeId); return }
    if (type === 'edit') {
      editing = message; editor.hidden = false; text.value = message.input; text.focus()
    } else if (type === 'resume') void controller.inboxAction({ action: type, id: owner.id, revision: owner.revision })
    else if (type === 'withdraw' || type === 'promote') {
      void controller.inboxAction({ action: type, id: message.id, revision: message.revision,
        ...(type === 'promote' ? { runId: owner.activeRunId } : {}) })
    }
  }, { signal })

  const rowFor = (message: InboxMessage, owner: InboxView, showOwner: boolean, busy: boolean, resume: boolean, steerable: boolean) => {
    const row = document.createElement('div'), body = document.createElement('span')
    row.className = 'inbox-row'
    row.dataset.messageId = message.id; row.dataset.messageRevision = String(message.revision); row.dataset.inboxRevision = String(owner.revision)
    const blocked = owner.paused === 'exit-unconfirmed'
    const status = blocked ? '退出未确认' : owner.paused ? '已暂停'
      : message.status === 'preparing' ? '准备中' : '排队中'
    const title = [status, showOwner ? (owner.activeRunId ?? owner.id).slice(-6) : '', message.input, attachments(message)].filter(Boolean).join(' · ')
    body.textContent = title; body.title = title; row.append(body)
    if (resume && !blocked) row.append(button('继续队列', 'resume', busy))
    if (message.status === 'pending') {
      if (!blocked) row.append(button('编辑', 'edit', busy))
      if (!blocked && steerable && !attachments(message) && message.input.trim()) {
        row.append(button('立即引导', 'promote', busy))
      }
      row.append(button('撤回', 'withdraw', busy))
    }
    return row
  }
  return {
    current,
    steer() { if (!steer.hidden && !steer.disabled && current()) void controller.submit('steer') },
    render(state: SessionSnapshot, ready: boolean) {
      const target = state.destination
      rendered = destinationKey(state)
      if (!target || !state.session || state.session.archivedAt || state.session.historyMode === 'dialogue-v1') { root.hidden = true; return }
      const { mode, choices, selected } = target
      const busy = state.busy || state.loading || Boolean(state.pending)
      const pending = state.pending?.destination
      const running = selected?.run?.status === 'running'
      if (parent !== state.position.viewNodeId) { editing = undefined; parent = state.position.viewNodeId }
      const owners = new Map((state.inbox?.inboxes ?? []).filter(item => item.currentNodeId === parent).map(item => [item.id, item]))
      const queued = (state.inbox?.messages ?? []).filter(item => item.delivery === 'queue' &&
        (item.status === 'pending' || item.status === 'preparing'))
      const messages = queued.filter(item => owners.has(item.inboxId)).sort((a, b) => a.sequence - b.sequence)
      const elsewhere = new Map<string, InboxMessage>()
      for (const item of queued) if (!owners.has(item.inboxId) && !elsewhere.has(item.inboxId)) elsewhere.set(item.inboxId, item)
      const links = (state.inbox?.inboxes ?? []).filter(item => elsewhere.has(item.id))
      const branches = JSON.stringify(links.map(owner => [owner.id, owner.revision]))
      if (otherKey !== branches) {
        otherKey = branches
        other.replaceChildren(...links.map(owner => {
          const item = elsewhere.get(owner.id)!
          const link = button((owner.paused ? '查看已暂停的队列' : '查看其他分支队列') + ' · ' + (item.input.slice(0, 24) || attachments(item)), 'locate')
          link.dataset.messageId = item.id; link.dataset.messageRevision = String(item.revision); link.dataset.inboxRevision = String(owner.revision)
          return link
        }))
      }
      const steerable = choices.filter(item => item.run?.status === 'running' && item.run.id !== state.question?.runId).map(item => item.run!.id)
      const rowsKey = JSON.stringify([busy, steerable, messages.map(item => [item.id, item.revision, owners.get(item.inboxId)?.revision]), choices.length])
      if (listKey !== rowsKey) {
        listKey = rowsKey
        const resumed = new Set<string>()
        list.replaceChildren(...messages.map(message => {
          const owner = owners.get(message.inboxId)!
          const resume = Boolean(owner.paused) && !resumed.has(owner.id)
          resumed.add(owner.id)
          return rowFor(message, owner, choices.length > 1, busy, resume, !!owner.activeRunId && steerable.includes(owner.activeRunId))
        }))
      }
      if (editing && owners.get(editing.inboxId)?.paused === 'exit-unconfirmed') editing = undefined
      editor.hidden = !editing
      text.disabled = busy
      action('save').disabled = busy
      const selection = JSON.stringify([rendered, choices.map(label)])
      if (optionsKey !== selection) {
        optionsKey = selection
        select.replaceChildren(...['选择任务', ...choices.map(label)].map((name, index) => {
          const option = document.createElement('option')
          option.value = index ? String(index - 1) : ''; option.textContent = name
          return option
        }))
        select.value = selected ? String(choices.indexOf(selected)) : ''
      }
      select.hidden = !choices.length || mode === 'legacy' || mode === 'unavailable' || (choices.length === 1 && Boolean(selected))
      select.disabled = busy
      const blocked = selected?.inbox?.paused === 'exit-unconfirmed'
      const info = blocked ? exitWarning : pending ? (pending.delivery === 'steer' ? '正在确认引导' : '正在确认排队消息')
        : mode === 'unavailable' ? '无法确认队列状态' : mode === 'legacy' ? '设备不支持排队，发送会新开并行分支'
        : mode === 'stale' ? '原目标已结束或已变更' : mode === 'choose' ? '请选择发送目标'
        : mode === 'idle' ? '' : selected?.run?.status === 'cancelling' ? '正在取消'
        : selected?.inbox?.paused ? '队列已暂停' : 'Enter 排到下一轮'
      hint.textContent = info
      hint.title = selected ? label(selected) : info
      toolbar.hidden = !info
      retry.hidden = mode !== 'unavailable'
      next.hidden = mode !== 'stale' || !target.previous?.resultNodeId
      parallel.hidden = blocked || !['stale', 'queue', 'choose'].includes(mode)
      next.disabled = parallel.disabled = busy || !ready
      steer.hidden = blocked || !running
      const answering = running && selected.run.id === state.question?.runId
      steer.disabled = busy || answering || !state.draft.trim() || Boolean(state.images.length || state.files.length)
      steer.title = answering ? '请先回答当前提问，再发送引导。' : state.images.length || state.files.length ? '立即引导仅支持纯文本，含附件的消息可以排队' : '立即引导 · ⌘/Ctrl + Enter'
      root.hidden = toolbar.hidden && !messages.length && !links.length && !editing
    },
  }
}
