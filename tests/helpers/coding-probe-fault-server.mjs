import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const write = value => process.stdout.write(JSON.stringify(value) + '\n')
const lines = createInterface({ input: process.stdin })
let requests = 0
lines.on('line', line => {
  const input = JSON.parse(line)
  if (!input.method) {
    if (process.env.ANYBOX_PROBE_REPLY_LOG) appendFileSync(process.env.ANYBOX_PROBE_REPLY_LOG, `${input.id}\n`)
    write({ method: 'reply-observed', params: { id: input.id } })
    return
  }
  if (input.method === 'ping') write({ id: input.id, result: {} })
  else if (input.method === 'emit') {
    write({ id: input.params.id, method: 'probe/approval', params: { privateValue: 'native-secret' } })
    write({ id: input.id, result: {} })
  } else if (input.method === 'flood') {
    for (let id = 1; id <= input.params.count; id++) write({ id: `server-${id}`, method: 'probe/approval', params: {} })
    write({ id: input.id, result: {} })
  } else if (input.method === 'late') {
    requests++
    setTimeout(() => write({ id: input.id, result: { marker: 'late-response' } }), input.params.delayMs)
  } else if (input.method === 'counts') write({ id: input.id, result: { requests } })
  else if (input.method === 'silent') requests++
  else if (input.method === 'crash') { process.stderr.write('native-secret\n'); process.exit(4) }
  else if (input.method === 'invalid-id') write({ id: { secret: 'native-secret' }, method: 'probe/approval', params: {} })
  else if (input.method === 'ambiguous') write({ id: input.id, result: {}, error: { message: 'native-secret' } })
  else if (input.method === 'rpc-error') write({ id: input.id, error: { code: 1, message: 'native-secret' } })
  else if (input.method === 'truncated') { process.stdout.write('{"secret":"native-secret"'); process.exit(5) }
})
lines.on('close', () => process.exit(0))
