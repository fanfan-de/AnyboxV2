// Stands in for the Agent service: runs one script and stays alive until the test kills this process.
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createScriptEngine, probeScriptRuntime } from '../../packages/app-harness/dist/core/script/engine.js'

const library = createRequire(new URL('../../packages/app-harness/dist/core/script/engine.js', import.meta.url)).resolve('ses')
const runtime = { executable: process.env.ANYBOX_SCRIPT_TEST_NODE ?? process.execPath, prefixArgs: [] }
const identity = await probeScriptRuntime(runtime, JSON.parse(readFileSync(join(dirname(library), '..', 'package.json'), 'utf8')).version)
const engine = createScriptEngine({ runtime, sesSource: readFileSync(library, 'utf8'), identity, limits: { runMs: 600_000 } })
const code = process.argv[2] === 'waiting' ? 'await tools.wait({}); return 1' : 'await tools.started({}); for (;;) {}'
engine.run({ code, tools: ['wait', 'started'], call: name => {
  // The program is running by the time it reaches the host.
  console.log('RUNNING')
  return name === 'started' ? Promise.resolve(null) : new Promise(() => {})
} })
setInterval(() => {}, 1000)
