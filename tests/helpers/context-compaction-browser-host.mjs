/** Disposable, memory-only acceptance surface for context compaction in the real Session controller and panel. */
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { harnessAssets } from '../../packages/app-harness/dist/assets.js'
import { shellAssets } from '../../packages/host/dist/assets.js'
import { projectNativeExchange } from '../../packages/app-harness/dist/core/protocol-agents/projection.js'

const projectId = 'compaction-preview-project', limit = 200_000
const at = minute => new Date(Date.UTC(2026, 11, 16, 1, minute)).toISOString()
const answer = (protocolId, text, inputTokens) => {
  if (protocolId === 'responses') return { status: 'completed', usage: { input_tokens: inputTokens, output_tokens: 420 },
    output: [{ type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text, annotations: [] }] }] }
  if (protocolId === 'anthropic-messages') return { type: 'message', role: 'assistant', stop_reason: 'end_turn', usage: { input_tokens: inputTokens, output_tokens: 420 },
    content: [{ type: 'text', text }] }
  if (protocolId === 'gemini-interactions') return { status: 'completed', usage: { total_input_tokens: inputTokens, total_output_tokens: 420 },
    steps: [{ type: 'model_output', content: [{ type: 'text', text }] }] }
  return { usage: { prompt_tokens: inputTokens, completion_tokens: 420 }, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }] }
}
const turns = [
  ['帮我把导入脚本改成流式读取，文件有 3 GB', '已改为逐行读取：`scripts/import.mjs` 用 `readline` 处理输入，内存占用稳定在 80 MB 左右。', 96_000],
  ['再加上断点续传，进度写到 data/import.cursor', '已加入游标文件：每 5,000 行写一次 `data/import.cursor`，重启后从记录的偏移继续。', 171_000],
  ['失败的行要单独记录，不要中断整个导入', '失败的行写入 `data/import.rejects.jsonl`，包含行号和原因；导入继续执行，结束时汇总数量。', 4_200],
]
const summary = ['用户在把 `scripts/import.mjs` 改造成可处理 3 GB 文件的导入脚本。', '',
  '已完成：', '- 改为 `readline` 流式读取，内存约 80 MB。', '- 断点续传：每 5,000 行写 `data/import.cursor`，重启后从偏移继续。', '',
  '约束：不得一次性读入整个文件；进度文件固定为 `data/import.cursor`。', '', '待办：无。'].join('\n')

/** One session per protocol: two turns, a summary of them, and a third turn that started from the summary. */
const samples = ['responses', 'anthropic-messages', 'chat-completions', 'gemini-interactions'].map(protocolId => {
  const sessionId = `session-${protocolId}`, compactionId = `compaction-${protocolId}`
  const snapshot = { schemaVersion: 3, modelId: protocolId, modelDefinitionVersionId: 'definition', remoteModelId: `${protocolId}-model`, protocolId, limits: { context: limit } }
  const nodes = turns.map(([input, output], index) => ({ id: `${protocolId}-n${index + 1}`, sessionId, parentId: index ? `${protocolId}-n${index}` : null,
    input, output, images: [], files: [], sourceRunId: `${protocolId}-r${index + 1}` }))
  const runs = nodes.map((node, index) => ({ id: node.sourceRunId, sessionId, input: node.input, output: node.output, images: [], files: [], status: 'completed', revision: 2,
    resultNodeId: node.id, history: { kind: 'tree', parentNodeId: node.parentId }, modelId: protocolId, requestedModelId: null, modelSnapshot: snapshot,
    protocolBinding: { protocolId, viewSchemaVersion: 2 }, createdAt: at(index * 3 + 1), updatedAt: at(index * 3 + 2), ...(index === 2 ? { compactionId } : {}) }))
  const views = runs.map((run, index) => ({ envelopeVersion: 1, viewSchemaVersion: 2, protocolId, sessionId, runId: run.id, viewRevision: 2, status: 'committed',
    exchanges: [{ id: `exchange-${run.id}`, inputs: [{ id: 'input-0', role: 'user', text: run.input }], ...projectNativeExchange(protocolId, answer(protocolId, run.output, turns[index][2])) }] }))
  const events = Object.fromEntries(runs.map(run => [run.id, [
    { seq: 1, at: run.createdAt, kind: 'operation-started', operationId: `exchange-${run.id}`, operationKind: 'model' },
    { seq: 2, at: run.updatedAt, kind: 'operation-observed', operationId: `exchange-${run.id}` },
    { seq: 3, at: run.updatedAt, kind: 'terminal', status: 'completed' }]]))
  const compaction = { id: compactionId, sessionId, coveredNodeId: nodes[1].id, instructionVersion: 1, modelId: protocolId, modelRevision: 1, protocolId,
    tokensBefore: 171_420, tokensAfter: 1_240, createdAt: at(6) }
  return { protocolId, session: { id: sessionId, projectId, agentId: 'assistant', modelId: protocolId, protocolId, historyMode: 'native-local-v1', archivedAt: null,
    title: `${protocolId} · 压缩样本`, createdAt: at(0) }, nodes, runs, views, events, compaction, summary }
})
const models = samples.map(sample => ({ id: sample.protocolId, name: `${sample.protocolId} 样本模型`, providerId: 'provider', available: true, enabled: true,
  modelDefinitionVersionId: 'definition', limits: { context: limit }, parameters: { protocolId: sample.protocolId, formatVersion: 1, value: {} },
  effectiveCapabilities: { tools: true, streaming: true, imageInput: false, webSearch: false, reasoning: { support: 'unknown' } } }))

const scriptJson = value => JSON.stringify(value).replaceAll('<', '\\u003c')
const shellPaths = new Set(['/style.css', '/host/web/http-client.js', '/application-api/web.js'])
const assets = new Map([...harnessAssets, ...shellAssets.filter(asset => shellPaths.has(asset.path))].map(asset => [asset.path, asset]))
const page = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>上下文压缩预览</title><script type="importmap">{"imports":{"@anybox/application-api/web":"/application-api/web.js"}}</script><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/apps/agent/style.css">
<style>
html,body{height:auto;min-height:100%;overflow:auto}body{padding:20px;background:var(--canvas)}
.preview-toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:10px;max-width:1280px;margin:0 auto 16px;padding:10px 0}
.preview-toolbar strong{font-size:14px;margin-right:8px}.preview-toolbar button{font-size:12px;padding:6px 10px;border:1px solid var(--line-strong);border-radius:6px;background:var(--panel)}
.preview-toolbar button[aria-pressed=true]{background:var(--selected)}
#preview-panels{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;max-width:1100px;margin:0 auto;width:100%}
#preview-panels[data-layout=narrow]{width:320px;max-width:320px}
#preview-panels[data-layout=four]{grid-template-columns:repeat(4,minmax(0,1fr));width:1280px;max-width:none}
.preview-card{min-width:0;height:720px;border:1px solid var(--line-strong);border-radius:8px;overflow:hidden}.preview-card>.session-pane{height:100%;width:100%}
.preview-description{font-size:12px;line-height:1.8;color:var(--secondary);max-width:1100px;margin:16px auto}
@media(max-width:500px){body{padding:0}.preview-toolbar{padding:8px}}
</style></head><body data-app-id="agent">
<header class="preview-toolbar"><strong>上下文压缩预览</strong><button type="button" data-layout="normal" aria-pressed="true">常规</button><button type="button" data-layout="narrow" aria-pressed="false">窄屏 320px</button><button type="button" data-layout="four" aria-pressed="false">四分屏</button></header>
<main id="preview-panels" data-layout="normal" aria-label="压缩样本"></main>
<p class="preview-description">四个面板分别使用 Responses、Anthropic Messages、Chat Completions 和 Gemini Interactions 的样本。数据保存在当前页面内存中：第三轮从摘要开始；回到第一轮可以手动压缩（约 1.5 秒完成，可取消）；在第二轮发送超过 2,000 字的消息会收到上下文上限提示。</p>
<script type="module">
import { createPendingStore, createSessionController } from '/applications/harness/web/session-client.js';
import { createSessionPanel } from '/applications/harness/web/session-view.js';
import { messageFor } from '/applications/harness/web/client-errors.js';
const samples=${scriptJson(samples)},catalog={snapshot:()=>({models:${scriptJson(models)},providers:[{id:'provider',name:'样本提供方'}],loading:false})};
const fail=(status,code)=>Object.assign(new Error(code),{status,code});
const host=document.getElementById('preview-panels'),bundles=[];
window.previewBundles=bundles;
for(const [index,sample] of samples.entries()){
  const nodes=new Map(sample.nodes.map(node=>[node.id,node])),runs=new Map(sample.runs.map(run=>[run.id,run])),views=new Map(sample.views.map(view=>[view.runId,view]));
  // Completed summaries by covered node; a manual one finishes after a short, cancellable delay.
  const compactions=new Map([[sample.compaction.coveredNodeId,sample.compaction]]),running=new Map();
  let controller;
  const status=nodeId=>compactions.has(nodeId)?{state:'completed',compaction:compactions.get(nodeId)}:running.has(nodeId)?{state:'running',startedAt:running.get(nodeId).startedAt}:{state:'none'};
  const api=async(url,body,signal)=>{
    if(signal?.aborted)throw new DOMException('Aborted','AbortError');
    const request=new URL(url,'http://preview.local'),parts=request.pathname.split('/').map(decodeURIComponent);
    let value;
    if(parts[1]==='sessions'&&parts[2]===sample.session.id){
      if(parts.length===3)value=sample.session;
      else if(parts[3]==='runs'&&parts.length===4&&body===undefined)value=sample.runs;
      else if(parts[3]==='runs'&&parts.length===4){
        // The second turn stands for a context at its limit: a long message is refused before any Run exists.
        if(String(body.input).length>2000)throw fail(413,'context-window-exceeded');
        throw Object.assign(new Error('此样本仅供展示，不会执行或修改任何数据。'),{status:400,code:'preview-only'});
      }
      else if(parts[3]==='runs'&&parts[4]==='by-key')throw fail(404,'not-found');
      else if(parts[3]==='compactions'){ value=[...compactions.values()].find(item=>item.id===parts[4]); if(value)value={...value,summary:sample.summary}; }
      else if(parts[3]==='nodes'&&parts[5]==='compaction'){
        const nodeId=parts[4]; if(!nodes.has(nodeId))throw fail(404,'node-not-found');
        if(body!==undefined&&parts[6]==='cancel'){ const job=running.get(nodeId); if(job){clearTimeout(job.timer);running.delete(nodeId);} }
        else if(body!==undefined&&!compactions.has(nodeId)&&!running.has(nodeId)){
          const timer=setTimeout(()=>{running.delete(nodeId);compactions.set(nodeId,{...sample.compaction,id:'manual-'+nodeId,coveredNodeId:nodeId,tokensBefore:96420,tokensAfter:980});controller.notifyCompaction(nodeId,'completed');},1500);
          running.set(nodeId,{timer,startedAt:new Date().toISOString()});
        }
        value=status(nodeId);
      }
      else if(parts[3]==='nodes'&&parts[5]==='path'){
        if(parts[4]!=='root'&&!nodes.has(parts[4]))throw fail(404,'not-found');
        value=[];let node=nodes.get(parts[4]);while(node){value.unshift(node);node=nodes.get(node.parentId);}
      }else if(parts[3]==='nodes'&&parts.length===4){
        const requested=request.searchParams.get('parentNodeId'),parent=requested==='root'?null:requested;
        value={nodes:sample.nodes.filter(node=>node.parentId===parent)};
      }
    }else if(parts[1]==='runs'){
      const run=runs.get(parts[2]);if(!run)throw fail(404,'not-found');
      if(parts.length===3)value=run;
      else if(parts[3]==='view')value=views.get(run.id);
      else if(parts[3]==='events')value=sample.events[run.id].filter(event=>event.seq>Number(request.searchParams.get('afterSeq')??0));
    }else if(parts[1]==='agents'&&parts[3]==='session-defaults')value={agentId:'assistant',modelId:null,fallbackModelId:null,effectiveModelId:null,revision:0};
    if(value===undefined)throw fail(404,'not-found');
    return structuredClone(value);
  };
  const memory=new Map(),pending=createPendingStore({getItem:key=>memory.get(key)??null,setItem:(key,value)=>memory.set(key,value)});
  const pane={id:'preview-pane-'+index,sessionId:sample.session.id,projectId:sample.session.projectId};
  const card=document.createElement('div');card.className='preview-card';card.dataset.protocol=sample.protocolId;card.hidden=index>0;host.append(card);
  controller=createSessionController(pane,{api,pending,messageFor,newId:()=>crypto.randomUUID(),models:()=>catalog.snapshot().models,
    hidden:()=>document.hidden||card.hidden,position:{viewNodeId:sample.nodes[2].id},schedule:(callback,ms)=>window.setTimeout(callback,ms),clear:timer=>window.clearTimeout(timer),missing:()=>{}});
  const panel=createSessionPanel(pane,'导入脚本 · '+sample.protocolId,controller,()=>{},()=>{},{dialogue:0},catalog);
  card.append(panel.element);bundles.push({card,panel,controller,sample});
  controller.attach(()=>panel.render());panel.resizeInput();
}
for(const button of document.querySelectorAll('.preview-toolbar [data-layout]'))button.addEventListener('click',()=>{
  host.dataset.layout=button.dataset.layout;
  for(const choice of document.querySelectorAll('.preview-toolbar [data-layout]'))choice.setAttribute('aria-pressed',String(choice===button));
  bundles.forEach((bundle,index)=>{bundle.card.hidden=button.dataset.layout!=='four'&&index>0;if(!bundle.card.hidden){void bundle.controller.refresh();bundle.panel.render();bundle.panel.resizeInput();}});
});
window.addEventListener('pagehide',()=>{for(const bundle of bundles){bundle.controller.dispose();bundle.panel.dispose();}},{once:true});
</script></body></html>`
const server = createServer(async (request, response) => {
  try {
    const path = new URL(request.url, 'http://127.0.0.1').pathname
    if (path === '/') { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(page); return }
    const asset = assets.get(path)
    if (!asset) { response.writeHead(404); response.end(); return }
    response.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'no-store' }); response.end(await readFile(asset.file))
  } catch { response.writeHead(500); response.end('Fixture asset unavailable') }
})
await new Promise(resolve => server.listen(Number(process.env.PORT ?? 0), '127.0.0.1', resolve))
process.stdout.write(JSON.stringify({ url: `http://127.0.0.1:${server.address().port}` }) + '\n')
const close = () => server.close()
process.once('SIGINT', close); process.once('SIGTERM', close)
