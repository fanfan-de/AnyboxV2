import { createSystemKeyringStore } from '@anybox/api-key-manager'
import { cliCredentials } from '../dist/cli/credentials.js'

/** No test path can open a platform credential or fall back to the user's Vault. */
export function installCliVault(t, entry) {
  const secrets = new Map()
  t.mock.method(cliCredentials, 'open', async () => createSystemKeyringStore({
    namespace: 'anybox.harness.cli.test',
    openEntry: entry ?? ((_, id) => ({
      getPassword: async () => secrets.get(id),
      setPassword: async value => { secrets.set(id, value) },
      deleteCredential: async () => secrets.delete(id),
    })),
  }))
  return secrets
}
