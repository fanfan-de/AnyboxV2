import { emitKeypressEvents, type Key } from 'node:readline'
import { PassThrough, Readable } from 'node:stream'
import { cliExit, cliFailure, type CliContext } from '@anybox/application-api/cli'
import { graphemes, markdown, overlay, plain } from './display.js'

type InputLine = { text: string; version: symbol }
type Prompt = {
  text: string
  promise: Promise<InputLine | null>
  resolve: (line: InputLine | null) => void
  reject: (error: unknown) => void
}

/** A single editable prompt stays below replaceable live output. No history leaves this invocation. */
export function createTerminal(context: CliContext) {
  context.signal.throwIfAborted()
  const input = context.stdin instanceof Readable ? context.stdin : Readable.from(context.stdin, { objectMode: false })
  const inputDone = input === context.stdin ? undefined : new Promise<void>(resolve => input.once('close', resolve))
  const tty = input === process.stdin && process.stdin.isTTY && process.stdout.isTTY
  const ansi = tty && context.env.TERM !== 'dumb'
  const color = ansi && context.env.NO_COLOR === undefined
  const raw = tty && !!process.stdin.isRaw, flowing = input.readableFlowing
  const controller = new AbortController()
  const signal = AbortSignal.any([context.signal, controller.signal])
  const keys = new PassThrough()
  const history: string[] = [], queued: InputLine[] = []
  let version = Symbol(), draftVersion = version
  let draft = '', cursor = 0, previous = '', index = 0, paste = false, carriage = false
  let ended = input.readableEnded || input.destroyed, closed = false, prompt: Prompt | undefined
  let live = '', erase = '', writes = Promise.resolve(), failure: unknown

  function output(text: string): Promise<void> {
    if (text) writes = writes.then(() => context.stdout(text)).catch(error => {
      failure ??= error
      controller.abort(error)
    })
    return writes
  }
  function paint(message = ''): Promise<void> {
    let frame = erase + message
    erase = ''
    if (ansi && (prompt || live)) {
      const next = overlay(live, prompt?.text, draft, cursor, process.stdout.columns || 80, process.stdout.rows || 24, color)
      frame += next.draw
      erase = next.erase
    }
    return output(frame)
  }
  function resize() { void paint() }
  function cancelRead() {
    if (!prompt) return
    prompt.resolve(null)
    prompt = undefined
    void paint()
  }
  function finish(line: string) {
    const inputLine = { text: line, version: draftVersion }
    if (line.trim() && line !== history.at(-1)) {
      history.push(line)
      if (history.length > 100) history.shift()
    }
    previous = draft = ''; cursor = 0; index = history.length
    if (prompt) {
      const current = prompt
      prompt = undefined
      void paint(ansi ? current.text + plain(line) + '\n' : '')
      current.resolve(inputLine)
    } else queued.push(inputLine)
  }
  function end() {
    ended = true
    // A terminal hangup is never consent to submit a partially typed prompt.
    if (!tty && draft && !paste) finish(draft)
    cancelRead()
  }
  function interrupt() {
    controller.abort(cliFailure('cancelled', 'Terminal closed; accepted runs continue on the server', cliExit.cancelled))
  }
  function inputError() {
    const error = cliFailure('input-unavailable', 'Cannot read terminal input')
    if (closed) failure ??= error
    controller.abort(error)
  }
  function insert(text: string) {
    draft = draft.slice(0, cursor) + text + draft.slice(cursor)
    cursor += text.length
  }
  function keypress(text: string | undefined, key: Key) {
    if (closed || ended) return
    const crlf = carriage && key.name === 'enter'
    carriage = key.name === 'return'
    if (crlf) return
    if (!draft) draftVersion = version
    if (key.name === 'paste-start') { paste = true; return }
    if (key.name === 'paste-end') { paste = false; return }
    if (key.ctrl && key.name === 'c') return interrupt()
    if (key.name === 'return' || key.name === 'enter') {
      if (paste || key.meta || key.shift) insert('\n')
      else if (cursor === draft.length && draft.endsWith('\\')) { draft = draft.slice(0, -1) + '\n' }
      else finish(draft)
    } else if (key.name === 'tab') insert('    ')
    else if (text && !key.meta && !key.ctrl && !/[\x00-\x1f\x7f-\x9f]/.test(text)) insert(text)
    else if (!paste) {
      if (key.ctrl && key.name === 'd' && !draft) return end()
      if (key.name === 'up' || key.name === 'down') {
        if (index === history.length) previous = draft
        index = Math.max(0, Math.min(history.length, index + (key.name === 'up' ? -1 : 1)))
        draft = history[index] ?? previous
        cursor = draft.length
      } else if (key.name === 'home' || key.ctrl && key.name === 'a') cursor = 0
      else if (key.name === 'end' || key.ctrl && key.name === 'e') cursor = draft.length
      else if (key.ctrl && key.name === 'u') { draft = draft.slice(cursor); cursor = 0 }
      else {
        const segments = graphemes.segment(draft)
        const left = segments.containing(cursor - 1)?.index ?? 0
        const right = cursor + (segments.containing(cursor)?.segment.length ?? 0)
        if (key.name === 'left') cursor = left
        if (key.name === 'right') cursor = right
        if (key.name === 'backspace') { draft = draft.slice(0, left) + draft.slice(cursor); cursor = left }
        if (key.name === 'delete' || key.ctrl && key.name === 'd') draft = draft.slice(0, cursor) + draft.slice(right)
      }
    }
    if (draft.length > 65536 || queued.length > 128) {
      controller.abort(cliFailure('input-too-large', 'Terminal input exceeds the CLI limit', cliExit.usage))
    }
  }
  function data(chunk: Uint8Array | string) {
    keys.write(chunk)
    if (prompt && !closed) void paint()
  }
  function cleanup() {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', cleanup)
    process.stdout.off('resize', resize)
    input.off('data', data).off('end', end).off('close', end)
    keys.off('keypress', keypress)
    keys.destroy()
    if (signal.aborted) prompt?.reject(controller.signal.reason ?? cliFailure('cancelled', 'Terminal input cancelled', cliExit.cancelled))
    else prompt?.resolve(null)
    prompt = undefined
    if (flowing !== true) input.pause()
    if (inputDone) input.destroy()
    else input.off('error', inputError)
    if (ansi) void output(erase + '\x1b[?2004l')
    if (tty) process.stdin.setRawMode(raw)
  }

  // Isolate Node's keypress decoder so closing this invocation detaches all stdin listeners.
  emitKeypressEvents(keys)
  keys.on('keypress', keypress)
  signal.addEventListener('abort', cleanup, { once: true })
  if (tty) process.stdin.setRawMode(!!ansi || raw)
  if (ansi) { process.stdout.on('resize', resize); void output('\x1b[?2004h') }
  input.once('end', end).once('close', end).once('error', inputError).on('data', data)
  input.resume() // A preceding hidden credential prompt can leave stdin explicitly paused.

  async function readLine(label = '❯ '): Promise<InputLine | null> {
    signal.throwIfAborted()
    if (closed) return null
    if (queued.length) return queued.shift()!
    if (ended) return null
    if (!prompt) {
      let resolve!: Prompt['resolve'], reject!: Prompt['reject']
      const promise = new Promise<InputLine | null>((yes, no) => { resolve = yes; reject = no })
      prompt = { text: '', promise, resolve, reject }
    }
    prompt.text = plain(label)
    if (ansi) void paint()
    else void output(prompt.text)
    return prompt.promise
  }
  return {
    signal,
    // A new prompt may arrive while a line is being edited or queued behind an earlier write.
    beginInput() { return version = Symbol() },
    isCurrentInput(line: InputLine) { return line.version === version },
    readLine,
    async read(label?: string) { return (await readLine(label))?.text ?? null },
    cancelRead,
    async write(text: string) {
      if (!closed) await paint(markdown(text, color) + '\n')
      signal.throwIfAborted()
    },
    async preview(text: string) {
      if (ansi && !closed && text !== live) { live = text; await paint() }
      signal.throwIfAborted()
    },
    async close() {
      cleanup()
      await Promise.all([writes, inputDone])
      if (failure) throw failure
    },
  }
}
