import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { nativeHarness } from './native-harness.mjs'

// A harness server process whose model calls run_tool_script once. The parent test owns the Computer worker,
// kills this process while the program waits in a tool call, then opens a successor on the same databases.
const { directory, workerDirectory, code } = JSON.parse(process.argv[2])
const state = { responses: [{ choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: '',
  tool_calls: [{ id: 'script', type: 'function', function: { name: 'run_tool_script', arguments: JSON.stringify({ code }) } }] } }] }] }
const f = await nativeHarness(directory, state, { workerDirectory, scripts: true })
// The successor needs the provider key this process stored in its in-memory vault.
writeFileSync(join(directory, 'secrets.json'), JSON.stringify([...state.secrets]))
const session = await f.createSession('default')
const accepted = await f.harness.startRun({ sessionId: session.id, parentNodeId: null, input: 'Interrupted', idempotencyKey: 'interrupted' })
while (!existsSync(join(directory, 'marker'))) await delay(10)
const scriptProcess = execFileSync('ps', ['-o', 'pid=,args=', '--ppid', String(process.pid)], { encoding: 'utf8' })
  .split('\n').find(line => line.includes('--allow-worker'))
process.send({ runId: accepted.id, scriptProcessId: Number(scriptProcess?.trim().split(/\s+/)[0]) })
