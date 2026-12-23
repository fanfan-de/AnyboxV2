import { resolve } from 'node:path'
import { modelsConfigStoragePaths } from '@anybox/models/config-paths'
import type { HarnessServerConfig } from '@anybox/app-harness/server-config'

/** Check paths known only when independent applications or roles run together. */
export function assertSeparateStoragePaths(...owners: readonly (HarnessServerConfig | string)[]) {
  const paths = owners.flatMap(owner => typeof owner === 'string' ? [owner] : [
    owner.harnessDatabasePath, owner.imageAssetsDirectory, owner.modelsDatabasePath, owner.modelsCatalogDatabasePath,
    ...modelsConfigStoragePaths(owner.modelsConfigPath),
  ])
  if (new Set(paths.map(path => resolve(path))).size !== paths.length) {
    throw new TypeError('Client and application storage paths must be distinct')
  }
}
