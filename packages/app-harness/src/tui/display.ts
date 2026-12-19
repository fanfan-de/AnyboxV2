import { stripVTControlCharacters } from 'node:util'

// Remote data never contributes terminal control sequences, including OSC clipboard writes.
export function plain(text: string): string {
  return stripVTControlCharacters(text.replace(/\r\n/g, '\n'))
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').replaceAll('\t', '    ')
}

const style = (code: string, text: string) => `\x1b[${code}m${text}\x1b[0m`
export function markdown(text: string, color: boolean): string {
  const safe = plain(text)
  if (!color) return safe
  let code = false
  return safe.split('\n').map(line => {
    if (/^\s*```/.test(line)) { code = !code; return style('2', line) }
    if (code) return style('36', line)
    if (/^#{1,6} /.test(line)) return style('1', line)
    return line.replace(/`([^`]+)`|\*\*([^*]+)\*\*/g, (_, inline, bold) =>
      inline ? style('36', inline) : style('1', bold))
      .replace(/^([✓✗◐]) /, (_, mark) => style(mark === '✓' ? '32' : mark === '✗' ? '31' : '33', mark) + ' ')
  }).join('\n')
}

export const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
function cellWidth(character: string): number {
  if (/^\p{Mark}/u.test(character)) return 0
  return /[\p{Emoji_Presentation}\uFE0F\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]/u.test(character) ? 2 : 1
}

// Explicit soft wraps leave the last column free so the terminal never auto-wraps a frame.
function wrap(text: string, width: number, cursor = -1) {
  const lines = ['']
  let column = 0, cursorRow = 0, cursorColumn = 0
  for (const { segment, index } of graphemes.segment(text)) {
    const cells = cellWidth(segment)
    if (segment !== '\n' && column + cells > width) { lines.push(''); column = 0 }
    if (index === cursor) { cursorRow = lines.length - 1; cursorColumn = column }
    if (segment === '\n') { lines.push(''); column = 0 }
    else { lines[lines.length - 1] += segment; column += cells }
  }
  if (cursor === text.length) { cursorRow = lines.length - 1; cursorColumn = column }
  return { lines, cursorRow, cursorColumn }
}

const up = (rows: number) => rows ? `\x1b[${rows}A` : ''
export function overlay(live: string, prompt: string | undefined, draft: string, cursor: number,
  columns: number, rows: number, color: boolean) {
  const width = Math.max(2, columns - 1), height = Math.max(1, rows - 1)
  const entry = wrap(prompt === undefined ? '' : prompt + draft, width, (prompt?.length ?? 0) + cursor)
  const count = Math.min(height, 6)
  const start = Math.max(0, entry.cursorRow - count + 1)
  const lines = entry.lines.slice(start, start + count)
  const space = Math.min(8, height - lines.length)
  // Keep the run controls visible even after the reply has scrolled beyond the preview.
  const status: string[] = []
  if (live && space) {
    const safe = plain(live)
    const newline = safe.indexOf('\n')
    if (safe.startsWith('◐ ') && newline !== -1) {
      status.push(...wrap(safe.slice(0, newline), width).lines.slice(0, space))
    }
    const remaining = space - status.length
    const body = status.length ? safe.slice(newline + 1) : safe
    if (remaining) status.push(...wrap(body.slice(-remaining * width * 2), width).lines.slice(-remaining))
  }
  const above = status.length + entry.cursorRow - start
  const below = lines.length + status.length - above - 1
  const text = [...status.map(line => color ? style('36', line) : line), ...lines].join('\r\n')
  return { draw: text + up(below) + `\x1b[${entry.cursorColumn + 1}G`, erase: '\r' + up(above) + '\x1b[J' }
}
