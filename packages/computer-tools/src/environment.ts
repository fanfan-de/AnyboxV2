import type { ToolDescriptor, ToolEnvironment, ToolEnvironmentDescriptor } from '@anybox/tool-api'
import { bindComputerOperations, computerToolEnvironmentId, computerToolEnvironmentVersion, type ComputerEnvironmentExecution } from '@anybox/computer-protocol'
import { computerToolContracts, getToolById, listTools } from './contracts/index.js'

export { computerToolEnvironmentId, computerToolEnvironmentVersion, computerToolTarget, type ComputerEnvironmentExecution } from '@anybox/computer-protocol'

const describeTool = ({ toolId, version, definition }: ToolDescriptor): ToolDescriptor => Object.freeze({ toolId, version, definition })

/** Pure metadata; it cannot open a scope or acquire an execution dependency. */
export const computerToolEnvironmentDescriptor: ToolEnvironmentDescriptor = Object.freeze({
  environmentId: computerToolEnvironmentId, version: computerToolEnvironmentVersion, recovery: 'observe-existing',
  tools: Object.freeze(listTools().map(describeTool)),
})

/** Computer selection and exact retired declarations are explicit catalog policy. */
export const computerToolEnvironmentCatalogEntry = Object.freeze({
  descriptor: computerToolEnvironmentDescriptor,
  historyTools: Object.freeze(computerToolContracts.filter(tool => !tool.selectable).map(describeTool)),
  validateSelection(tools: readonly ToolDescriptor[]) {
    if (tools.some(tool => getToolById(tool.toolId)?.dependencies.some(id => !tools.some(candidate => candidate.toolId === id)))) {
      throw new TypeError('missing tool dependency')
    }
  },
})

export function createComputerToolEnvironment(execution: ComputerEnvironmentExecution): ToolEnvironment {
  return bindComputerOperations(computerToolEnvironmentDescriptor, execution, getToolById)
}
