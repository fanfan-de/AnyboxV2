// npm links workspace bins before dist exists, so a clean TypeScript build must restore executable bits.
import { chmod, readFile, stat } from 'node:fs/promises'

if (process.platform !== 'win32') {
  const { bin } = JSON.parse(await readFile('package.json', 'utf8'))
  for (const path of Object.values(bin)) await chmod(path, (await stat(path)).mode | 0o111)
}
