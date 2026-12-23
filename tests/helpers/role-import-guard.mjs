/** Reject accidental runtime imports in a real child process, including dynamic imports. */
let mode, mockKeyring
export function initialize(data) { mode = data.mode; mockKeyring = data.mockKeyring }
export async function resolve(specifier, context, next) {
  if (mockKeyring && specifier === '@napi-rs/keyring') return { url: new URL('./role-test-keyring.mjs', import.meta.url).href, shortCircuit: true }
  const result = await next(specifier, context)
  const url = result.url.replaceAll('\\', '/')
  // The client checks reserved filenames through a standalone, dependency-free path helper.
  const configPaths = '/packages/models/dist/config-paths.js'
  if (context.parentURL?.endsWith(configPaths)) throw new Error(`Unexpected dependency of Models path helper: ${url}`)
  if (mode === 'client' && specifier === '@anybox/models/config-paths' && url.endsWith(configPaths)) return result
  const server = /\/packages\/app-(?:harness|personal-agent)\/dist\/(?:registration|server|server-runtime|server-models)\.js$/.test(url) ||
    /\/packages\/app-(?:harness|personal-agent)\/dist\/core\/(?:run|session|protocol-agents)\//.test(url) ||
    /\/packages\/app-(?:harness|personal-agent)\/dist\/core\/computer\/(?!worker-(?:client|port|build)\.js$)/.test(url) || /\/packages\/app-(?:harness|personal-agent)\/dist\/core\/index\.js$/.test(url) ||
    /\/packages\/host\/dist\/execution\.js$/.test(url) || /\/packages\/models\/dist\//.test(url)
  const nativeSmoke = /\/(?:desktop\/native-smoke\.js|sharp\/)/.test(url)
  const role = /\/entrypoints\/(?:client-main|harness-server-main|desktop-client|desktop-execution)\.js$/.test(url)
  if (mode === 'help' ? role || server || nativeSmoke : server || nativeSmoke) throw new Error(`Unexpected runtime import in ${mode} role: ${url}`)
  return result
}
