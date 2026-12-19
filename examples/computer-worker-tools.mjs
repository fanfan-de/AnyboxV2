import { availableParallelism } from 'node:os'

/** @type {readonly import('@anybox/tool-api/computer').ComputerWorkerTool[]} */
export const tools = [{
  toolId: 'example.machine_status',
  version: '1',
  definition: {
    name: 'machine_status',
    description: 'Read the worker operating system, CPU architecture and available parallelism.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  execute({ signal }) {
    signal.throwIfAborted()
    const result = { platform: process.platform, architecture: process.arch, parallelism: availableParallelism() }
    // This synchronous read has no remaining resources when it returns.
    return { result: Promise.resolve({ result }), done: Promise.resolve(), cancel() {} }
  },
}]
