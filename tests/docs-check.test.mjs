import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentsLimitBytes, anchors, checkDocs, links, slug } from '../scripts/check-docs.mjs'

async function repository(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'anybox-docs-check-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q'], { cwd: root })
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), content)
  }
  return root
}

test('heading slugs follow GitHub for Chinese, punctuation and duplicate headings', () => {
  assert.equal(slug('D1.5 本机卸载与代码回收'), 'd15-本机卸载与代码回收')
  assert.equal(slug('12. 旧应用退役与旧数据'), '12-旧应用退役与旧数据')
  assert.equal(slug('`npm run check` 与验证'), 'npm-run-check-与验证')
  assert.deepEqual([...anchors('# 验证\n\n## 验证\n\n```md\n# 不是标题\n```\n<a id="custom"></a>\n')], ['验证', '验证-1', 'custom'])
})

test('links inside code are ignored and reference definitions are collected', () => {
  const found = links('[a](a.md) `[b](b.md)`\n\n```\n[c](c.md)\n```\n[d]: d.md#x\n![e](<e f.png> "title")\n')
  assert.deepEqual(found.map(link => link.target), ['a.md', 'd.md#x', 'e f.png'])
})

test('broken files and anchors are reported while frozen decision records and external links are not', async t => {
  const root = await repository(t, {
    'AGENTS.md': '# 说明\n',
    'docs/a.md': '# 甲\n\n## 现状\n\n[ok](b.md#乙) [self](#现状) [web](https://example.com/x.md) [encoded](b%20c.md)\n[missing](gone.md) [anchor](b.md#没有)\n',
    'docs/b.md': '# 乙\n',
    'docs/b c.md': '# 丙\n',
    '.agents/notes/implemented/process/old.md': '[stale](../../../../docs/gone.md)\n',
    '.agents/notes/proposed/process/new.md': '[stale](../../../../docs/gone.md)\n',
  })
  assert.deepEqual(checkDocs(root), [
    '.agents/notes/proposed/process/new.md:1: ../../../../docs/gone.md does not exist',
    'docs/a.md:6: gone.md does not exist',
    'docs/a.md:6: b.md#没有 has no heading #没有 in docs/b.md',
  ])
})

test('an oversized AGENTS.md fails the check', async t => {
  const root = await repository(t, { 'AGENTS.md': 'x'.repeat(agentsLimitBytes + 1) })
  assert.match(checkDocs(root).join('\n'), /AGENTS\.md is \d+ bytes/)
})
