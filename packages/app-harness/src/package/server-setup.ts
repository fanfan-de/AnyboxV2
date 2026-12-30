import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isAbsolute, join, resolve } from 'node:path'
import type { ApplicationServerSetup } from '@anybox/application-api/node'
import { parseHarnessServerConfig } from '../server-config.js'

type SetupCheck = Awaited<ReturnType<ApplicationServerSetup>>['checks'][number]

/** Keep the probe at the declared origin. Reject alternate URL spellings that normalize to HTTP loopback. */
export function setupOrigin(value: string): URL {
  const invalid = () => Object.assign(new TypeError('invalid-public-url'), { code: 'invalid-public-url' })
  if (typeof value !== 'string' || !/^https?:\/\/[^\s\\/?#@]+\/?$/i.test(value)) throw invalid()
  let url: URL
  try { url = new URL(value) } catch { throw invalid() }
  if (url.port === '0' || (url.protocol === 'http:' && !/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?\/?$/i.test(value))) throw invalid()
  return url
}

async function checkEndpoint(origin: URL, signal: AbortSignal): Promise<SetupCheck> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(3500)])
  const status = await new Promise<number | undefined>(resolve => {
    let code: number | undefined
    const send = origin.protocol === 'https:' ? httpsRequest : httpRequest
    const request = send(new URL('/api/v1/instance', origin), {
      method: 'HEAD', agent: false, signal: deadline, rejectUnauthorized: true, maxHeaderSize: 16384,
    }, response => {
      code = response.statusCode
      response.destroy()
    })
    request.on('error', () => { code = undefined })
    request.once('close', () => resolve(code))
    request.end()
  })
  signal.throwIfAborted()
  if (status === 401) return { id: 'endpoint', status: 'ok', detail: '地址可达，未授权请求被拒绝。请在客户端配对后验证实例身份。' }
  if (status === undefined) return { id: 'endpoint', status: 'unknown', detail: '尚未获得响应。启动服务后请检查监听地址、代理和证书。' }
  return { id: 'endpoint', status: 'blocked', detail: `未授权请求返回 HTTP ${status}，预期 401。请检查代理路由和访问控制。` }
}

type BusCall = (args: string[], signal: AbortSignal) => Promise<string>
const callBus: BusCall = (args, signal) => new Promise((resolve, reject) => {
  signal.throwIfAborted()
  // Do not pass the signal to execFile: its AbortError may precede actual child exit.
  const child = execFile('/usr/bin/busctl', [
    '--user', '--auto-start=no', '--allow-interactive-authorization=no', '--timeout=2s',
    'call', 'org.freedesktop.secrets', ...args,
  ], {
    timeout: 2500, killSignal: 'SIGKILL', maxBuffer: 4096,
    env: { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR },
  }, (error, stdout) => {
    signal.removeEventListener('abort', cancel)
    if (error) reject(error)
    else resolve(stdout.trim())
  })
  const cancel = () => { child.kill('SIGKILL') }
  signal.addEventListener('abort', cancel, { once: true })
})

/** Read collection metadata only. Never activate, unlock, list items or test a real key. */
export async function checkLinuxVault(signal: AbortSignal, call: BusCall = callBus): Promise<SetupCheck> {
  try {
    const alias = await call(['/org/freedesktop/secrets', 'org.freedesktop.Secret.Service', 'ReadAlias', 's', 'default'], signal)
    signal.throwIfAborted()
    if (alias === 'o "/"') return { id: 'vault', status: 'blocked', detail: '缺少默认凭据集合，请为服务账户配置 Secret Service。' }
    const path = /^o "(\/[a-zA-Z0-9_]+(?:\/[a-zA-Z0-9_]+)*)"$/.exec(alias)?.[1]
    if (!path) throw new Error()
    const locked = await call([path, 'org.freedesktop.DBus.Properties', 'Get', 'ss', 'org.freedesktop.Secret.Collection', 'Locked'], signal)
    signal.throwIfAborted()
    if (locked === 'v b true') return { id: 'vault', status: 'blocked', detail: '默认凭据集合已锁定，请为服务账户配置解锁流程。' }
    if (locked === 'v b false') return { id: 'vault', status: 'ok', detail: '当前账户的默认凭据集合未锁定，仍需验证模型调用和重启后的访问。' }
  } catch (error) {
    signal.throwIfAborted()
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { id: 'vault', status: 'unknown', detail: '未找到 busctl，无法检查默认凭据集合。' }
  }
  return { id: 'vault', status: 'blocked', detail: '无法检查默认凭据集合，请检查服务账户的用户 D-Bus 和 Secret Service。' }
}

export const setupServer = (async ({ directory, databasePath, publicUrl, signal }) => {
  signal.throwIfAborted()
  if (!isAbsolute(directory) || !isAbsolute(databasePath)) throw new TypeError('invalid-server-path')
  const origin = setupOrigin(publicUrl)
  const namespace = createHash('sha256').update(resolve(directory)).digest('hex').slice(0, 32)
  const execution = parseHarnessServerConfig({
    ANYBOX_HARNESS_DATABASE: resolve(databasePath),
    ANYBOX_IMAGE_ASSETS_DIRECTORY: join(directory, 'images'),
    ANYBOX_MODELS_DATABASE: join(directory, 'models.sqlite'),
    ANYBOX_MODELS_NAMESPACE: `anybox.server.agent.${namespace}.models`,
  })
  const endpoint = await checkEndpoint(origin, signal)
  const vault: SetupCheck = process.platform === 'linux' ? await checkLinuxVault(signal)
    : { id: 'vault', status: 'unknown', detail: '当前平台未检测系统凭据库。' }
  signal.throwIfAborted()
  return { execution, checks: [endpoint, vault] }
}) satisfies ApplicationServerSetup
