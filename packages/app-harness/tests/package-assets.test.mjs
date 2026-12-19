import test from 'node:test'
import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { harnessDefinition } from '@anybox/app-harness/definition'
import { parseHarnessServerConfig } from '@anybox/app-harness/server-config'
import { harnessAssets } from '@anybox/app-harness/assets'

test('the independent Harness package keeps application identity and resolves every browser asset', async () => {
  assert.equal(harnessDefinition.id, 'agent')
  assert.equal(new Set(harnessAssets.map(asset => asset.path)).size, harnessAssets.length)
  await Promise.all(harnessAssets.map(asset => access(asset.file)))
  const template = harnessAssets.find(asset => asset.path === '/apps/agent/template.html')
  const html = await readFile(template.file, 'utf8')
  assert.match(html, /agent-product-template/)
  assert.doesNotMatch(html, /id="agent--harness-select"/)
  assert.match(html, /id="agent--open-settings"/)
  const sidebar = html.match(/<nav [^>]*id="agent--environment-settings"[^>]*>([\s\S]*?)<\/nav>/)?.[1]
  assert.match(sidebar, /客户端[\s\S]*?这台电脑[\s\S]*?Agent 服务[\s\S]*?工作电脑[\s\S]*?已归档会话/)
  for (const owner of ['client', 'service', 'workstation']) {
    assert.ok(sidebar.includes(`data-settings-module="${owner}" aria-expanded="false" aria-controls="agent--${owner}-pages"`))
    assert.ok(sidebar.includes(`id="agent--${owner}-pages" class="settings-pages" data-settings-group="${owner}"`))
  }
  assert.deepEqual([...sidebar.matchAll(/data-settings-module="([^"]+)"/g)].map(match => match[1]), ['client', 'service', 'workstation'])
  assert.deepEqual([...sidebar.matchAll(/<select id="([^"]+)"/g)].map(match => match[1]), ['agent--settings-device', 'agent--settings-computer'])
  assert.match(html, /id="agent--set-default-computer" hidden>设为默认/)
  assert.doesNotMatch(html, /environment-path|settings-topbar/)
  const categories = [...sidebar.matchAll(/data-settings-section="([^"]+)" aria-controls="([^"]+)"/g)]
  assert.deepEqual(categories.map(match => match[1]), ['connections', 'computer', 'unavailable', 'general', 'models', 'tools', 'prompts', 'skills', 'units', 'workstation', 'archive'])
  for (const [, category, panel] of categories) {
    assert.ok(html.includes('id="' + panel + '"'))
    assert.ok(html.includes('data-settings-panel="' + category + '"'))
  }
})

test('source packaging preserves existing configured data and credential locations', () => {
  const defaults = parseHarnessServerConfig({})
  assert.equal(defaults.harnessDatabasePath, './data/harness.sqlite')
  assert.equal(defaults.modelsDatabasePath, './data/models.sqlite')
  assert.equal(defaults.modelsConfigPath, './data/models.json')
  assert.equal(defaults.credentialNamespace, 'anybox.models')
  const configured = parseHarnessServerConfig({ ANYBOX_HARNESS_DATABASE: '/existing/harness.db', ANYBOX_MODELS_DATABASE: '/existing/models.db', ANYBOX_MODELS_NAMESPACE: 'existing.models' })
  assert.equal(configured.harnessDatabasePath, '/existing/harness.db')
  assert.equal(configured.imageAssetsDirectory, '/existing/harness.db.images')
  assert.equal(configured.modelsConfigPath, '/existing/models.json')
  assert.equal(configured.credentialNamespace, 'existing.models')
})
