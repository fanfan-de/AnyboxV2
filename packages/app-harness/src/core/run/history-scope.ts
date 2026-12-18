import type { ModelsSettingsService, NativeModelSnapshot } from '@anybox/models'
import { treeError } from '../session/domain.js'

/**
 * History produced under one provider definition may be sent to that provider again only on the same account
 * scope and endpoint. A Run that re-encodes its parent's history and a summary generated from it share this rule.
 */
export function validateApplicationHistoryScope(settings: ModelsSettingsService, prior: readonly NativeModelSnapshot[], current: NativeModelSnapshot): void {
  const versions = new Set<string>()
  for (const snapshot of prior) {
    if (snapshot.providerDefinitionId !== current.providerDefinitionId) continue
    if (snapshot.providerId !== current.providerId) throw treeError('history-incompatible')
    if (snapshot.providerVersionId !== current.providerVersionId) versions.add(snapshot.providerVersionId)
  }
  if (versions.size === 0) return
  // Compare the exact settings versions used by the ancestor and this execution. Rotating a Key
  // can change the credential epoch; changing the endpoint or auth must not redirect history.
  const history = new Map(settings.providerSettingsHistory(current.providerDefinitionId).map(revision => [revision.versionId, revision]))
  const selected = history.get(current.providerVersionId)
  if (!selected || [...versions].some(version => {
    const original = history.get(version)
    return !original || original.baseUrl !== selected.baseUrl || original.auth !== selected.auth
  })) throw treeError('history-incompatible')
}
