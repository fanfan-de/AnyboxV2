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
  assert.match(sidebar, /这台电脑[\s\S]*?客户端[\s\S]*?Agent 服务[\s\S]*?工作电脑[\s\S]*?本机工具服务[\s\S]*?远程服务[\s\S]*?已归档会话/)
  assert.match(sidebar, /data-settings-module="service" aria-expanded="false" aria-controls="agent--service-pages"/)
  assert.match(sidebar, /id="agent--remote-services" hidden/)
  assert.doesNotMatch(sidebar, /<select/)
  assert.match(html, /id="agent--workspace-service" aria-label="工作区服务"/)
  assert.match(html, /id="agent--workstation-settings"[\s\S]*?id="agent--settings-computer"[\s\S]*?id="agent--computer-access"/)
  assert.match(html, /id="agent--set-default-computer" hidden>设为默认/)
  assert.doesNotMatch(html, /environment-path|settings-topbar/)
  const categories = [...sidebar.matchAll(/data-settings-section="([^"]+)" aria-controls="([^"]+)"/g)]
  assert.deepEqual(categories.map(match => match[1]), ['connections', 'unavailable', 'general', 'models', 'tools', 'prompts', 'skills', 'workstation', 'units', 'computer', 'archive'])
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
