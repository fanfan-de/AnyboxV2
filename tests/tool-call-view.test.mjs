import assert from 'node:assert/strict'
import test from 'node:test'
import { getToolByName } from '@anybox/computer-tools/contracts'
import { functionVersion } from '@anybox/execution-environments/bindings'
import { summarizeToolRequest } from '../packages/app-harness/dist/web/tool-call-view.js'
import { toolTrace } from '../packages/app-harness/dist/web/tool-trace.js'
import { summarizeToolRequest as personalSummary } from '../packages/app-personal-agent/dist/web/tool-call-view.js'
import { toolTrace as personalTrace } from '../packages/app-personal-agent/dist/web/tool-trace.js'

const request = (name = 'bash', arguments_ = '{"command":"requested-command"}') => ({ id: 'request', name, arguments: arguments_ })
const bash = (state, extra = {}) => ({ id: 'call', name: 'bash', state, command: 'real-command', ...extra })
const patch = (state, extra = {}) => ({ id: 'call', name: 'apply_patch', state, patch: 'not a source of file-count facts', patchTruncated: false, ...extra })

for (const [app, trace, summarize] of [['Harness', toolTrace, summarizeToolRequest], ['Personal Agent', personalTrace, personalSummary]]) {
  test(`${app} joins process exits only to matching built-in exec_command and write_stdin grants`, () => {
    const calls = [
      ['exec', 'exec_command', { cmd: 'npm test' }, 'computer'],
      ['poll', 'write_stdin', { session_id: 9 }, 'computer'],
      ['other', 'exec_command', { cmd: 'opaque' }, 'notes'],
      ['custom', 'exec_command', { cmd: 'opaque' }, 'computer', { toolId: 'custom.exec' }],
      ['changed', 'exec_command', { cmd: 'opaque' }, 'computer', { version: 'changed' }],
    ]
    const events = calls.flatMap(([requestId, name, args, environmentId, override]) => {
      const tool = getToolByName(name)
      const environmentTool = { environmentId, targetId: 'local', toolId: tool.toolId, version: functionVersion(tool), ...override }
      return [
        { kind: 'tool-started', requestId, name, arguments: args, environmentTool },
        { kind: 'tool-observed', requestId, name, result: { session_id: 9, exit_code: null, output: 'begin', ...(override ? { error: 'business data' } : {}) } },
      ]
    })
    const active = trace({ status: 'running' }, events)
    const summary = call => summarize(request(call.name, JSON.stringify(call.arguments)), call)
    assert.equal(summary(active[0]).preview, 'npm test')
    assert.equal(summary(active[0]).statusLabel, '进程运行中')
    const exited = trace({ status: 'completed' }, [...events,
      { kind: 'operation-observed', processes: [{ sessionId: 9, exitCode: 2, signal: null, output: 'end', timedOut: false, terminated: false }] }])
    for (const command of exited.slice(0, 2)) {
      assert.equal(command.result.output, 'beginend')
      assert.equal(summary(command).statusLabel, '非零退出')
    }
    for (const other of exited.slice(2)) {
      assert.equal(other.result.output, 'begin')
      assert.equal(summary(other).statusLabel, '已完成')
      assert.equal(summary(other).preview, '工具请求')
    }
  })

  test(`${app} uses the exact Computer contract before interpreting file changes or command arguments`, () => {
    for (const name of ['bash', 'apply_patch', 'edit_file']) {
      const args = { command: 'opaque', patch: 'data', file_path: '/custom' }
      const environmentTool = { environmentId: 'computer', targetId: 'local', toolId: name, version: 'custom' }
      const [call] = trace({ status: 'completed' }, [
        { kind: 'tool-started', requestId: 'custom', name, arguments: args, environmentTool },
        { kind: 'tool-observed', requestId: 'custom', name, result: { status: 'partial', changes: [{ kind: 'added', path: '/business' }] } },
      ])
      const summary = summarize(request(name, JSON.stringify(args)), call)
      assert.equal(summary.preview, '工具请求')
      assert.equal(summary.statusLabel, '已完成')
    }
  })

  test(`${app} previews file and search inputs, and recognizes observed errors for current names`, () => {
    for (const [name, field] of [['read_file', 'file_path'], ['write_file', 'file_path'], ['edit_file', 'file_path'],
      ['view_image', 'path'], ['glob', 'pattern'], ['grep', 'pattern']]) {
      const args = { [field]: 'config', content: 'private file content' }
      const [call] = trace({ status: 'completed' }, [
        { kind: 'tool-started', requestId: 'f', name, arguments: args },
        { kind: 'tool-observed', requestId: 'f', name, result: { status: 'error', message: 'unavailable' } },
      ])
      const summary = summarize(request(name, JSON.stringify(args)), call)
      assert.equal(summary.title, name)
      assert.equal(summary.preview, 'config')
      assert.equal(summary.shortReason, 'unavailable')
      assert.equal(summary.attention, true)
    }
  })
}

test('Harness previews built-in questions and answers without interpreting same-name environment tools', () => {
  const ask = request('ask_user', '{"question":"Which file?"}')
  const fact = { id: 'call', name: 'ask_user', arguments: { question: 'Which file?' }, state: 'running' }
  assert.equal(summarizeToolRequest(ask, fact).preview, 'Which file?')
  const answered = { ...fact, state: 'completed', result: { answer: 'README.md' } }
  assert.equal(summarizeToolRequest(ask, answered).preview, '回答：README.md')
  const environmentTool = { environmentId: 'computer', targetId: 'local', toolId: 'ask_user', version: 'custom' }
  assert.equal(summarizeToolRequest(ask, { ...answered, environmentTool }).preview, '工具请求')
})

test('library tool summaries show functional names, observed facts and input previews', () => {
  const requested = request('read_file', '{"file_path":"/project/file.txt"}')
  const fact = { id: 'call', name: 'read_file', state: 'completed', arguments: { file_path: '/project/file.txt' }, result: 'hello' }
  const summary = summarizeToolRequest(requested, fact, 'ready', 'completed')
  assert.equal(summary.title, 'read_file')
  assert.equal(summary.preview, '/project/file.txt')
  assert.equal(summary.success, true)
  assert.equal(summarizeToolRequest(request('exec_command', '{"cmd":"pwd"}')).preview, 'pwd')
})

test('environment tool summaries accept arbitrary names and generic records that reuse a built-in display name', () => {
  for (const name of ['notes_lookup', 'bash', 'apply_patch']) for (const result of [null, false, 0, '', 'a note']) {
    const fact = { id: 'lookup', name, arguments: { key: 'a' }, state: 'completed', result }
    const summary = summarizeToolRequest(request(name, '{"key":"a"}'), fact, 'ready', 'completed')
    assert.equal(summary.success, true)
    assert.equal(summary.statusLabel, '已完成')
    assert.equal(summary.attention, false)
  }
})

test('library cards summarize observed process exits and actual partial file changes', () => {
  const command = { id: 'exec', name: 'exec_command', arguments: { cmd: 'printf output' }, state: 'failed',
    result: { session_id: 4, output: 'output', exit_code: 7, signal: null, closed: true } }
  const failed = summarizeToolRequest(request(command.name, JSON.stringify(command.arguments)), command, 'ready', 'failed')
  assert.equal(failed.statusLabel, '非零退出'); assert.equal(failed.shortReason, '退出码：7')
  assert.equal(summarizeToolRequest(request(command.name), { ...command, state: 'completed', result: { session_id: 4, exit_code: null } }).statusLabel, '进程运行中')
  assert.equal(summarizeToolRequest(request(command.name), { ...command, result: { terminated: true, exit_code: null, signal: 'SIGTERM' } }).statusLabel, '进程已终止')
  const partial = { id: 'edit', name: 'edit_file', arguments: { file_path: '/p/a' }, state: 'partial',
    result: { status: 'partial', changes: [{ kind: 'updated', path: '/p/a' }], pending: [{ kind: 'update', path: '/p/b' }], diagnostic: { code: 'commit-failed', message: 'Write failed' } } }
  const summary = summarizeToolRequest(request(partial.name), partial)
  assert.equal(summary.preview, '已变更 1 个文件，1 项未完成'); assert.equal(summary.shortReason, 'commit-failed：Write failed')
})

test('tool summaries use durable execution facts and valid real timing', () => {
  const result = summarizeToolRequest(request(), bash('completed', { exitCode: 0, startedAt: '2026-10-04T00:00:00Z', finishedAt: '2026-10-04T00:00:02.300Z' }))
  assert.equal(result.title, 'Bash'); assert.equal(result.preview, 'real-command')
  assert.equal(result.statusLabel, '已完成'); assert.equal(result.success, true)
  assert.equal(result.attention, false); assert.equal(result.busy, false); assert.equal(result.elapsedMs, 2300)
  for (const extra of [{}, { startedAt: 'invalid', finishedAt: '2026-10-04T00:00:02Z' },
    { startedAt: '2026-10-04T00:00:02Z', finishedAt: '2026-10-04T00:00:01Z' }]) {
    assert.equal(summarizeToolRequest(request(), bash('completed', extra)).elapsedMs, undefined)
  }
  assert.equal(summarizeToolRequest(request(), bash('running', { startedAt: '2026-10-04T00:00:00Z', finishedAt: '2026-10-04T00:00:02Z' })).elapsedMs, undefined)
})

test('tool summaries distinguish in-flight, failed and unresolved execution states', () => {
  const cases = [
    ['queued', {}, /等待/, false, true], ['running', {}, /执行中/, false, true],
    ['failed', { exitCode: 1 }, /非零退出/, true, false], ['failed', { signal: 'SIGTERM' }, /信号终止/, true, false],
    ['failed', { category: 'start-failed' }, /执行失败/, true, false],
    ['skipped', {}, /未执行/, true, false], ['cancelled', {}, /已取消/, true, false], ['interrupted', {}, /中断/, true, false],
  ]
  for (const [state, extra, label, attention, busy] of cases) {
    const result = summarizeToolRequest(request(), bash(state, extra))
    assert.match(result.statusLabel, label, state); assert.equal(result.attention, attention, state); assert.equal(result.busy, busy, state)
    assert.equal(result.success, false, state)
  }
  assert.match(summarizeToolRequest(request(), bash('failed', { exitCode: 1, stderr: 'Invented root cause' })).shortReason, /退出码：1/)
  assert.doesNotMatch(summarizeToolRequest(request(), bash('failed', { exitCode: 1, stderr: 'Invented root cause' })).shortReason, /Invented/)
  assert.match(summarizeToolRequest(request(), bash('failed', { signal: 'SIGTERM' })).shortReason, /SIGTERM/)
  assert.match(summarizeToolRequest(request(), bash('failed', { category: 'start-failed', exitCode: 2 })).shortReason, /start-failed/)
  for (const [readiness, label, attention, awaiting] of [['loading', '执行事实待同步', false, true], ['ready', '执行结果未记录', true, false], ['failed', '执行记录读取失败', true, false]]) {
    const result = summarizeToolRequest(request(), undefined, readiness)
    assert.equal(result.statusLabel, label); assert.equal(result.attention, attention); assert.equal(result.awaitingFacts, awaiting)
    assert.equal(result.success, false)
  }
})

test('request-only summaries expose known complete fields without guessing partial arguments', () => {
  assert.equal(summarizeToolRequest(request()).preview, 'requested-command')
  assert.match(summarizeToolRequest(request('bash', '{"command":')).preview, /参数生成中/)
  assert.match(summarizeToolRequest(request('bash', '{"other":"ignore"}')).preview, /参数|请求/)
  const unknown = summarizeToolRequest(request('<unknown-tool>', '{"command":"do not guess","secret":"hidden"}'))
  assert.equal(unknown.title, '<unknown-tool>'); assert.doesNotMatch(unknown.preview, /do not guess|hidden/)
  assert.equal(summarizeToolRequest(request('apply_patch', '{"patch":"*** Add File: guessed.txt"}')).preview, '补丁请求')
})

test('loaded events without a tool fact remain pending during an active Run and become missing only after it exits', () => {
  for (const runStatus of ['running', 'cancelling']) {
    const pending = summarizeToolRequest(request(), undefined, 'ready', runStatus)
    assert.equal(pending.statusLabel, '执行事实待同步'); assert.equal(pending.awaitingFacts, true)
    assert.equal(pending.attention, false); assert.equal(pending.tone, 'neutral'); assert.equal(pending.shortReason, undefined)
    const failedRead = summarizeToolRequest(request(), undefined, 'failed', runStatus)
    assert.equal(failedRead.statusLabel, '执行记录读取失败'); assert.equal(failedRead.attention, true); assert.equal(failedRead.tone, 'warning')
  }
  for (const runStatus of ['completed', 'failed', 'cancelled', 'interrupted']) {
    const missing = summarizeToolRequest(request(), undefined, 'ready', runStatus)
    assert.equal(missing.statusLabel, '执行结果未记录'); assert.equal(missing.awaitingFacts, false)
    assert.equal(missing.attention, true); assert.equal(missing.tone, 'warning')
  }
})

test('patch summaries count actual changes and pending operations and prioritize diagnostics', () => {
  const result = { status: 'partial', changes: [{ kind: 'updated', path: '/p/a' }], pending: [{ kind: 'delete', path: '/p/b' }, { kind: 'update', path: '/p/c' }],
    diagnostic: { code: 'commit-failed', message: 'Permission denied', path: '/p/c' } }
  const summary = summarizeToolRequest(request('apply_patch'), patch('partial', { result, category: 'cleanup-failed' }))
  assert.equal(summary.title, 'Apply Patch'); assert.equal(summary.statusLabel, '部分完成')
  assert.match(summary.preview, /已变更 1 个文件/); assert.match(summary.preview, /2 项未完成/)
  assert.match(summary.shortReason, /commit-failed.*Permission denied/); assert.equal(summary.attention, true)
  const success = summarizeToolRequest(request('apply_patch'), patch('applied', { result: { status: 'applied', changes: [{ kind: 'added', path: '/p/a' }, { kind: 'deleted', path: '/p/b' }], pending: [] } }))
  assert.equal(success.statusLabel, '已应用'); assert.match(success.preview, /2 个文件/); assert.equal(success.success, true)
  for (const status of ['rejected', 'cancelled']) assert.equal(summarizeToolRequest(request('apply_patch'), patch(status, { result: { status, changes: [], pending: [] } })).attention, true)
})

test('workspace calls show the device label and preserve the original command preview and exit status', () => {
  const name = 'workspace2__exec_command'
  const fact = { id: 'deploy', name, state: 'failed', arguments: { cmd: 'release' }, result: { exit_code: 2 },
    workspace: { name: '预发布', path: '/srv/shop', originalName: 'exec_command' } }
  const view = summarizeToolRequest(request(name, '{"cmd":"release"}'), fact, 'ready', 'failed')
  assert.match(view.title, /^预发布 · /)
  assert.equal(view.preview, 'release')
  assert.equal(view.statusLabel, '非零退出')
})
