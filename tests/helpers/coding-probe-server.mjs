import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
const write = value => process.stdout.write(JSON.stringify(value) + '\n')
const lines = createInterface({ input: process.stdin })
let calls = 0, nextApprovalId = 99, descendant
lines.on('line', line => {
  const request = JSON.parse(line)
  if (request.method === 'echo') {
    calls++
    write({ method: 'done', params: { threadId: request.params.threadId, turnId: request.params.turnId } })
    write({ id: request.id, result: { calls, input: request.params } })
  } else if (request.method === 'silent') { calls++ }
  else if (request.method === 'calls') write({ id: request.id, result: { calls } })
  else if (request.method === 'bad') process.stdout.write('native-secret-not-json\n')
  else if (request.method === 'large') process.stdout.write('x'.repeat(2048))
  else if (request.method === 'flood') {
    for (let index = 0; index < 10; index++) write({ method: 'noise', params: { index } })
    write({ id: request.id, result: {} })
  } else if (request.method === 'request-approval') {
    write({ id: nextApprovalId++, method: 'item/fileChange/requestApproval', params: { threadId: 'a', turnId: 'b' } })
    write({ id: request.id, result: {} })
  } else if (request.id >= 99 && !request.method) write({ method: 'approval-result', params: request.result ?? request.error })
  else if (request.method === 'descendant') {
    // Child keeps its pipes open and ignores TERM. Parent exits on EOF.
    descendant = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)"],
      { stdio: ['ignore', 'pipe', 'inherit'] })
    descendant.stdout.once('data', () => write({ id: request.id, result: { ready: true } }))
  }
})
lines.on('close', () => { descendant?.unref(); process.exit(0) })
