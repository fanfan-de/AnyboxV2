import { fileURLToPath } from 'node:url'
import { buildComputerProvider, verifyComputerPackage } from './computer-providers.mjs'
const directory = new URL('../packages/computer-runtime/', import.meta.url)
await buildComputerProvider(process.platform, process.arch, fileURLToPath(new URL('dist/', directory)))
await verifyComputerPackage('@anybox/computer-runtime', fileURLToPath(directory))
