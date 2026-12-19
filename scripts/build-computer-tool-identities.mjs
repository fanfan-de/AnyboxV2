import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { computerGrantDescriptor, computerToolContracts, historicalContracts } from '@anybox/computer-tools/contracts'
import { functionVersion } from '@anybox/execution-environments/bindings'

/** The browser needs the public grant identities, not the full schemas or worker implementation. */
export async function buildComputerToolIdentities(directory) {
  const identities = [...computerToolContracts, ...historicalContracts]
    .filter(tool => tool.name !== 'bash' && tool.name !== 'apply_patch')
    .map(tool => ({ name: tool.name, toolId: tool.toolId, version: functionVersion(computerGrantDescriptor(tool)) }))
  await writeFile(join(directory, 'computer-tool-identities.js'), `export const computerToolIdentities = ${JSON.stringify(identities)}\n`)
}
