#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
const threads = [], mode = process.env.ANYBOX_PROBE_FIXTURE_MODE
const lines = createInterface({ input: process.stdin })
lines.on('line', line => {
  const request = JSON.parse(line), { method, id, params } = request
  if (!method) return
  appendFileSync('methods.txt', `${method}\n`)
  if (method === 'initialize') send({ id, result: { userAgent: 'codex-probe-fixture/0.0.0' } })
  else if (method === 'thread/start') {
    const threadId = mode === 'duplicate-thread' ? 'same' : `fixture-${threads.length}`
    threads.push(threadId)
    send({ id, result: { thread: { id: threadId, cwd: params.cwd } } })
  } else if (method === 'thread/read') send({ id, result: { thread: {
    id: mode === 'wrong-read' ? 'wrong' : params.threadId, cwd: process.cwd(),
  } } })
  else if (method === 'thread/loaded/list') send({ id, result: { data: threads, nextCursor: null } })
  else if (method !== 'initialized') send({ id, error: { code: -32601, message: 'fixture-forbidden-method' } })
})
lines.on('close', () => process.exit(0))
