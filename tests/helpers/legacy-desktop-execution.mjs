// Use the original desktop composition with one Nya root in its own process.
import { startDesktopExecution } from '../../packages/distribution/dist/entrypoints/desktop-execution.js'
import { installDesktopWorkerRpc } from '../../packages/host/dist/desktop/worker-runtime.js'
import { createPrivateRpc } from '../../packages/host/dist/desktop/rpc.js'

const rpc = createPrivateRpc(message => process.send(message))
installDesktopWorkerRpc(rpc, 'execution', startDesktopExecution, () => process.disconnect())
process.on('message', rpc.receive)
