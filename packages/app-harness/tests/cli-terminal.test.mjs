import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { markdown, overlay, plain } from '../dist/tui/display.js'
import { createTerminal } from '../dist/tui/terminal.js'

function fixture(t) {
  const input = new PassThrough(), lifetime = new AbortController()
  const writes = []
  const terminal = createTerminal({ stdin: input, stdout: async value => { writes.push(value) }, env: {}, signal: lifetime.signal })
  t.after(() => terminal.close())
  return { input, lifetime, terminal, writes }
}

test('terminal strips remote escape sequences before applying local Markdown styles', () => {
  const attack = '\x1b[2J# Answer\r\n\x1b]52;c;SECRET\x07**bold** and `file`\x1b[0m\n```ts\nx()\n```\u202e'
  const clean = '# Answer\n**bold** and `file`\n```ts\nx()\n```'
  assert.equal(markdown(attack, false), clean)
  const styled = markdown(attack, true)
  assert.equal(plain(styled), clean.replace('**bold** and `file`', 'bold and file'))
  assert.match(styled, /\x1b\[36mx\(\)/)
  assert.doesNotMatch(styled, /SECRET|\x1b\[2J|\u202e/)
})

test('terminal overlay bounds visible output and preserves CJK grapheme cursor width on resize', () => {
  const live = 'omitted\n' + '12345\n'.repeat(50) + 'tail'
  const large = overlay(live, '> ', '中文', 1, 40, 8, false)
  assert.match(large.draw, /tail\r\n> 中文\x1b\[5G$/)
  assert.doesNotMatch(large.draw, /omitted/)
  const small = overlay(live, '> ', '中文', 1, 5, 5, false)
  assert.match(small.draw, /> 中\r\n文\x1b\[1G$/)
  assert.ok(small.draw.split('\n').length < 5)
  assert.equal(small.erase, '\r\x1b[3A\x1b[J')
  const busy = overlay('◐ /cancel  /exit\n' + live, '> ', 'foo', 3, 40, 8, false)
  assert.match(busy.draw, /^◐ \/cancel  \/exit\r\n/)
  assert.match(busy.draw, /tail\r\n> foo/)
})

test('terminal input survives preview, a withdrawn prompt and a split UTF-8 character', async t => {
  const { input, terminal, writes } = fixture(t)
  const pending = terminal.read('Run> ')
  const first = Buffer.from('中文')
  input.write(first.subarray(0, 2))
  await terminal.preview('stream')
  input.write(first.subarray(2))
  await terminal.write('✓ tool')
  terminal.cancelRead()
  assert.equal(await pending, null)
  const resumed = terminal.read()
  input.write('\x1b[D!\x1b[F\\\rline 2\r')
  assert.equal(await resumed, '中!文\nline 2')
  input.write('\x1b[A\r\n')
  assert.equal(await terminal.read(), '中!文\nline 2')
  input.write('e\u0301\x7f💻\x7fOK\r')
  assert.equal(await terminal.read(), 'OK')
  assert.doesNotMatch(writes.join(''), /\x1b|stream/)
})

test('queued and partially edited lines retain the prompt where typing began', async t => {
  const { input, terminal } = fixture(t)
  const first = terminal.beginInput()
  input.write('SQLite\rPostgre')
  const second = terminal.beginInput()
  input.write('SQL\r东京\r')
  assert.deepEqual(await terminal.readLine(), { text: 'SQLite', version: first })
  assert.deepEqual(await terminal.readLine(), { text: 'PostgreSQL', version: first })
  assert.deepEqual(await terminal.readLine(), { text: '东京', version: second })
})

test('bracketed paste is a single draft, including lines that look like commands', async t => {
  const { input, terminal } = fixture(t)
  const pending = terminal.read()
  input.write('\x1b[200~one\r\n/exit\r/cancel\x1b[201~')
  input.write('\x1b\rmore\r')
  assert.equal(await pending, 'one\n/exit\n/cancel\nmore')
  input.end('final')
  assert.equal(await terminal.read(), 'final')
  assert.equal(await terminal.read(), null)
})

test('terminal close, SIGINT and raw Ctrl+C settle pending input and detach stdin', async t => {
  for (const mode of ['close', 'abort', 'ctrl', 'eof']) {
    const { input, lifetime, terminal } = fixture(t)
    const pending = terminal.read()
    if (mode === 'close') await terminal.close()
    if (mode === 'eof') input.write('\x04')
    if (mode === 'abort') lifetime.abort()
    if (mode === 'ctrl') input.write('\x03')
    if (mode === 'close' || mode === 'eof') assert.equal(await pending, null)
    else {
      await assert.rejects(pending, { code: 'cancelled', exitCode: 130 })
      assert.equal(terminal.signal.aborted, true)
    }
    await terminal.close()
    assert.equal(input.listenerCount('data'), 0)
  }
})

const hasPty = process.platform !== 'win32' && spawnSync('python3', ['-c', 'import pty, termios']).status === 0
test('real PTY restores echo and raw mode after secret input, resize, history and interrupts', {
  skip: hasPty ? false : 'POSIX PTY and Python 3 required',
}, () => {
  const child = `
    import assert from 'node:assert/strict'
    import { once } from 'node:events'
    import { createNodeCliIo } from '@anybox/application-api/cli-node'
    import { createTerminal } from '${new URL('../dist/tui/terminal.js', import.meta.url)}'
    const controller = new AbortController()
    const io = createNodeCliIo(controller.signal)
    assert.equal(await io.readSecret('TOKEN> '), 'fake-secret')
    assert.ok(!process.stdin.isRaw)
    const terminal = createTerminal(io)
    const first = terminal.read('INPUT> ')
    await once(process.stdin, 'data')
    const resized = once(process.stdout, 'resize')
    await terminal.preview('RUNNING')
    await resized
    await terminal.preview('RESIZED')
    await terminal.write('✓ tool')
    assert.equal(await first, '中文!')
    assert.equal(await terminal.read('HISTORY> '), '中文!')
    await assert.rejects(terminal.read('INTERRUPT> '), { exitCode: 130 })
    await terminal.close()
    assert.ok(!process.stdin.isRaw)
    process.once('SIGINT', () => controller.abort())
    await assert.rejects(io.readSecret('CANCEL> '), { exitCode: 130 })
    assert.ok(!process.stdin.isRaw)
  `
  const driver = String.raw`
import fcntl, os, pty, select, signal, struct, subprocess, sys, termios, time
master, slave = pty.openpty()
flags = termios.tcgetattr(slave)[3]
def resize(cols):
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, cols, 0, 0))
resize(80)
env = dict(os.environ, TERM="xterm-256color")
p = subprocess.Popen([sys.argv[1], "--input-type=module", "-e", sys.argv[2]],
                     stdin=slave, stdout=slave, stderr=slave, env=env)
seen = bytearray()
def wait_for(marker):
    limit = time.monotonic() + 4
    while marker not in seen:
        assert time.monotonic() < limit, marker
        if select.select([master], [], [], 0.1)[0]:
            seen.extend(os.read(master, 4096))
        elif p.poll() is not None:
            raise RuntimeError("child exited before " + str(marker))
try:
    wait_for(b"TOKEN> ")
    os.write(master, b"fake-secret\r")
    wait_for(b"INPUT> ")
    os.write(master, "中文".encode())
    wait_for(b"RUNNING")
    resize(36)
    p.send_signal(signal.SIGWINCH)
    wait_for(b"RESIZED")
    os.write(master, b"!\r")
    wait_for(b"HISTORY> ")
    os.write(master, b"\x1b[A\r")
    wait_for(b"INTERRUPT> ")
    os.write(master, b"\x03")
    wait_for(b"CANCEL> ")
    os.write(master, b"hidden-input")
    p.send_signal(signal.SIGINT)
    assert p.wait(timeout=4) == 0
    while select.select([master], [], [], 0)[0]:
        seen.extend(os.read(master, 4096))
    assert b"fake-secret" not in seen and b"hidden-input" not in seen
    assert b"\x1b[?2004l" in seen
    assert termios.tcgetattr(slave)[3] == flags
finally:
    if p.poll() is None:
        p.kill()
        p.wait()
    os.close(master)
    os.close(slave)
`
  const result = spawnSync('python3', ['-c', driver, process.execPath, child], {
    cwd: new URL('../', import.meta.url), timeout: 20000, encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
})

test('terminal waits for its input adapter to exit and reports a failed write', async () => {
  let exited = false, release
  const gate = new Promise(resolve => { release = resolve })
  const stdin = (async function* () {
    try { yield 'first\n'; await gate }
    finally { exited = true }
  })()
  const terminal = createTerminal({ stdin, stdout: async () => {}, env: {}, signal: new AbortController().signal })
  assert.equal(await terminal.read(), 'first')
  const close = terminal.close()
  assert.equal(exited, false)
  release()
  await close
  assert.equal(exited, true)
  const broken = createTerminal({ stdin: new PassThrough(), stdout: async () => { throw new Error('failed write') },
    env: {}, signal: new AbortController().signal })
  await assert.rejects(broken.write('result'), /failed write/)
  await assert.rejects(broken.close(), /failed write/)
})
