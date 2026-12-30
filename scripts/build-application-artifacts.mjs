/** Produce the empty host, standalone applications and optional signed distribution catalog. */
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises'
import { createHash, createPublicKey } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolve, join } from 'node:path'
import { stageMinimalHost, buildApplicationDirectory, currentArtifactTarget, mergeCatalogTarget } from './application-artifacts.mjs'
import { buildDesktopNative } from './build-desktop-native.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2), values = new Map(), switches = new Set()
for (let index = 0; index < args.length; index++) {
  const argument = args[index]
  if (['--host-only', '--skip-build', '--archive', '--help', '-h'].includes(argument)) switches.add(argument)
  else if (['--out', '--signing-key', '--key-id', '--catalog-url', '--catalog-revision', '--catalog-base'].includes(argument) &&
    !values.has(argument) && args[index + 1] && !args[index + 1].startsWith('--')) values.set(argument, args[++index])
  else throw new Error(`Unknown or incomplete argument: ${argument}`)
}
if (switches.has('--help') || switches.has('-h')) {
  process.stdout.write(`Usage: node scripts/build-application-artifacts.mjs --out <empty-directory> [--host-only] [--skip-build] [--archive]
  --signing-key <private-pem> --key-id <trusted-id>  Optional directory signing; both required with --archive
  --archive  Also emit signed .anybox-app ZIP files for distribution
  --catalog-url <https://host/path/catalog.json> --catalog-revision <positive integer>
             With --archive, sign a catalog and give archives immutable digest-based filenames.
  --catalog-base <previous.json>  Preserve other platforms from a previously signed catalog.
             Publish the catalog and its referenced archives side by side. No upload is performed.
Build on the target OS/architecture with prebuilt production dependencies already present.
Application directories can be installed directly with explicit local trust, without signing or compression.
The empty Node host and application payloads need no npm install on the destination.
Node itself is externally provisioned at D1.2; self-contained runtime distribution is D4.
No development signing key or trust-on-first-use policy is included.
`)
} else {
  const output = resolve(values.get('--out') ?? join(root, 'artifacts', `d1.2-${process.platform}-${process.arch}`))
  const hostOnly = switches.has('--host-only')
  const catalogUrl = values.get('--catalog-url'), revision = values.get('--catalog-revision')
  if ((values.has('--catalog-url') || values.has('--catalog-revision') || values.has('--catalog-base')) &&
      (!catalogUrl || !revision || !/^[1-9]\d*$/.test(revision) || !Number.isSafeInteger(Number(revision)) || !switches.has('--archive') || hostOnly)) {
    throw new Error('Catalog distribution requires --archive, --catalog-url and a positive integer --catalog-revision on a full application build')
  }
  if (values.has('--signing-key') !== values.has('--key-id') || switches.has('--archive') && !values.has('--signing-key')) throw new Error('Provide both --signing-key and --key-id when signing; --archive requires signing')
  const privateKey = hostOnly || !values.has('--signing-key') ? undefined : await readFile(resolve(values.get('--signing-key')), 'utf8')
  await mkdir(output, { recursive: true })
  if ((await readdir(output)).length) throw new Error('Artifact output directory must be empty')
  if (!switches.has('--skip-build')) await new Promise((resolveBuild, reject) => {
    const child = spawn('npm', ['run', 'build'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' })
    child.once('error', reject); child.once('exit', code => code === 0 ? resolveBuild() : reject(new Error(`Build exited ${code}`)))
  })
  if (!hostOnly && !switches.has('--skip-build') && process.platform === 'darwin' && process.arch === 'arm64') await buildDesktopNative(root)
  const catalog = catalogUrl && await import('@anybox/host/package-management/distribution-catalog')
  const catalogPolicy = catalog && catalog.parseDistributionCatalogPolicy({ url: catalogUrl, keyId: values.get('--key-id'),
    publicKey: createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }) })
  const catalogFile = catalogPolicy && new URL(catalogPolicy.url).pathname.split('/').at(-1)
  if (catalogFile && ['publisher-policy.example.json', 'artifacts.json'].includes(catalogFile.toLowerCase())) throw new Error('Catalog name conflicts with artifact metadata')
  let previous
  if (values.has('--catalog-base')) {
    const { readApplicationPackageFile } = await import('@anybox/host/package-management/archive-file')
    previous = catalog.verifyDistributionCatalog(await readApplicationPackageFile(resolve(values.get('--catalog-base')), catalog.maximumCatalogBytes), catalogPolicy)
  }
  const target = currentArtifactTarget(), host = await stageMinimalHost(root, join(output, 'host'), { target }), applications = [], entries = []
  let publicKey
  if (!hostOnly) for (const name of ['app-harness', 'app-personal-agent']) {
    const directory = `${name}-${target.os}-${target.arch}`
    const result = await buildApplicationDirectory(root, join(output, directory), name, { privateKey, keyId: values.get('--key-id'), target })
    let archive
    if (switches.has('--archive')) {
      const { createApplicationArchiveZip } = await import('@anybox/host/package-management/archive')
      const bytes = createApplicationArchiveZip(result.entries), sha256 = createHash('sha256').update(bytes).digest('hex')
      const { appId, displayName, version, applicationApi } = result.manifest
      const file = `${appId}-${version}-${target.os}-${target.arch}${catalog ? '-' + sha256 : ''}.anybox-app`
      await writeFile(join(output, file), bytes)
      archive = { file, bytes: bytes.length, sha256 }
      if (catalog) entries.push({ appId, displayName, version, applicationApi, target: result.manifest.target, archiveDigest: sha256, archiveSize: bytes.length, url: file })
    }
    publicKey = result.publicKey
    applications.push({ appId: result.manifest.appId, version: result.manifest.version, directory,
      bytes: result.bytes.length, sha256: result.sha256, packages: result.packages.length, ...(archive ? { archive } : {}) })
  }
  if (catalog) {
    const releases = previous ? mergeCatalogTarget(previous, Number(revision), target, entries) : entries
    const signed = catalog.signDistributionCatalog({ schemaVersion: 1, revision: Number(revision), entries: releases }, { keyId: values.get('--key-id'), privateKey })
    catalog.verifyDistributionCatalog(signed, catalogPolicy)
    await writeFile(join(output, catalogFile), signed, { flag: 'wx' })
  }
  if (!hostOnly) await writeFile(join(output, 'publisher-policy.example.json'), JSON.stringify({ schemaVersion: 1,
    ...(catalogPolicy ? { catalog: catalogPolicy } : {}),
    publishers: publicKey ? [{ publisher: 'anybox', keyId: values.get('--key-id'), publicKey, appIds: ['agent', 'personal-agent'] }] : [],
    applications: {
      agent: { assetPrefixes: ['/applications/harness/', '/apps/agent/'], webLegacyRoutes: ['#/harness/', '#/products/agent', '#/projects/'], routePrefixes: [
        '/api/client/v1/connections', '/api/client/v1/local', '/api/connections',
        ...['models', 'prompts', 'tools', 'agents', 'projects', 'sessions', 'runs', 'changes'].map(name => `/api/v1/${name}`)] },
      'personal-agent': { routePrefixes: [] },
    },
  }, null, 2) + '\n')
  await writeFile(join(output, 'artifacts.json'), JSON.stringify({ schemaVersion: 1, target,
    host: { directory: 'host', packages: host.packages.length }, applications,
    ...(catalog ? { catalog: { file: catalogFile, revision: Number(revision) } } : {}),
    signing: !publicKey ? null : { keyId: values.get('--key-id'), trust: 'Configure the corresponding public key and authorized app IDs explicitly on the verifying host.' } }, null, 2) + '\n')
  process.stdout.write(`Anybox artifacts: ${output}\n${host.packages.length} host production packages; ${applications.length} ${publicKey ? 'signed' : 'local'} application directories${switches.has('--archive') ? ' with optional ZIP archives' : ''}.\n`)
  if (catalog) process.stdout.write(`Signed catalog ${catalogFile} at revision ${revision}.\n`)
}
