/** Documentation checks run by `npm run check`: relative Markdown links resolve and AGENTS.md stays small. */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The root instructions are loaded into every agent session; status belongs in docs/, not there. */
export const agentsLimitBytes = 8192
/** Decision records are frozen once implemented or rejected; their links describe the tree they were written against. */
const frozen = ['.agents/notes/implemented/', '.agents/notes/rejected/']

/** GitHub-compatible heading slug: lower case, punctuation removed, spaces become hyphens. */
export function slug(heading) {
  return heading.trim().toLowerCase()
    .replace(/<[^>]*>/g, '')
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-')
}

/** Strip fenced code blocks and inline code so example links inside code are not checked. */
function prose(text) {
  const lines = text.split('\n')
  let fence
  return lines.map(line => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence) { if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = undefined; return '' }
    if (marker) { fence = marker[1]; return '' }
    return line.replace(/(`+)[^`]*?\1/g, '')
  })
}

/** Anchors a Markdown file defines: heading slugs with GitHub's duplicate suffixes, plus explicit HTML ids. */
export function anchors(text) {
  const result = new Set(), seen = new Map()
  for (const line of prose(text)) {
    const heading = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line)
    if (heading) {
      const base = slug(heading[1].replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'))
      const count = seen.get(base) ?? 0
      seen.set(base, count + 1)
      result.add(count ? `${base}-${count}` : base)
    }
    for (const match of line.matchAll(/<a\s[^>]*(?:id|name)="([^"]+)"/g)) result.add(match[1])
  }
  return result
}

/** Link targets written in a Markdown file, with their line numbers. */
export function links(text) {
  const result = []
  prose(text).forEach((line, index) => {
    for (const match of line.matchAll(/!?\[(?:[^\]\\]|\\.)*\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+"[^"]*")?\s*\)/g)) {
      result.push({ target: match[1].replace(/^<|>$/g, ''), line: index + 1 })
    }
    const definition = /^ {0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/.exec(line)
    if (definition) result.push({ target: definition[1].replace(/^<|>$/g, ''), line: index + 1 })
  })
  return result
}

const external = target => /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')

/** Check every tracked or new Markdown file under root and return human-readable problems. */
export function checkDocs(root) {
  const problems = []
  const listed = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '*.md'], { cwd: root, encoding: 'utf8' })
  const files = [...new Set(listed.split('\0').filter(Boolean))].filter(file => existsSync(join(root, file)))
  const anchorCache = new Map()
  const anchorsOf = path => {
    if (!anchorCache.has(path)) anchorCache.set(path, anchors(readFileSync(path, 'utf8')))
    return anchorCache.get(path)
  }
  for (const file of files) {
    if (frozen.some(prefix => file.startsWith(prefix))) continue
    const source = join(root, file)
    for (const { target, line } of links(readFileSync(source, 'utf8'))) {
      if (external(target)) continue
      const [rawPath, rawAnchor] = target.split('#', 2)
      let path, anchor
      try { path = decodeURIComponent(rawPath); anchor = rawAnchor === undefined ? undefined : decodeURIComponent(rawAnchor) }
      catch { problems.push(`${file}:${line}: malformed link ${target}`); continue }
      const resolved = path ? resolve(dirname(source), path) : source
      if (!resolved.startsWith(resolve(root) + '/') && resolved !== resolve(root)) { problems.push(`${file}:${line}: ${target} leaves the repository`); continue }
      if (!existsSync(resolved)) { problems.push(`${file}:${line}: ${target} does not exist`); continue }
      if (!anchor || !resolved.endsWith('.md') || statSync(resolved).isDirectory()) continue
      if (!anchorsOf(resolved).has(anchor)) problems.push(`${file}:${line}: ${target} has no heading #${anchor} in ${relative(root, resolved)}`)
    }
  }
  const agents = join(root, 'AGENTS.md')
  if (existsSync(agents)) {
    const size = statSync(agents).size
    if (size > agentsLimitBytes) problems.push(`AGENTS.md is ${size} bytes; keep it under ${agentsLimitBytes} and move status into docs/`)
  }
  return problems
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = checkDocs(fileURLToPath(new URL('..', import.meta.url)))
  for (const problem of problems) console.error(problem)
  if (problems.length) { console.error(`${problems.length} documentation problem(s)`); process.exit(1) }
  console.log('documentation links and AGENTS.md size are valid')
}
