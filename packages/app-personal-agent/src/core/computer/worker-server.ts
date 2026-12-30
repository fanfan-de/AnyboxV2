import type { ComputerWorkerTool } from '@anybox/tool-api/computer'
import { createServer } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { readFile, rename, writeFile, unlink, open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { Context } from '@nya/core'
import { createLocalSqliteComponent } from '@anybox/storage-sqlite/sqlite'
import { createBashComponent } from '@anybox/computer-tools/bash'
import { createApplyPatchComponent } from '@anybox/computer-tools/apply-patch'
import { createProcessToolsComponent } from '@anybox/computer-tools/processes'
import { createFileToolsComponent } from '@anybox/computer-tools/files'
import { toolImagesServiceKey, type ToolImagesPort } from '@anybox/computer-tools/images'
import { createImageAssetsComponent } from '../image/component.js'
import { imageAssetsServiceKey, type ImageAssetsPort } from '../image/port.js'
import { createComputerWorkerExecutorComponent } from './worker-component.js'
import { createWorkerAttachmentsComponent } from './worker-attachments.js'
import type { WorkerAttachmentsOptions } from './worker-attachments.js'
import { createWorkerDialoutComponent, workerDialoutServiceKey } from './worker-dialout.js'
import type { WorkerDialoutOptions, WorkerDialoutPort } from './worker-dialout.js'
import { computerWorkerServiceKey, workerError } from './worker-port.js'
import type { ComputerWorkerExecutor, WorkerAuthorization, WorkerSubmission } from './worker-port.js'
import { ensurePrivateDirectory } from '../platform/private-directory.js'
import { resolveRuntimeDirectory } from '../platform/runtime-path.js'
import { processRuntimeAvailable } from '@anybox/computer-tools/platform/process-runtime'

export interface WorkerEndpoint { readonly url: string; readonly token: string; readonly pid: number; readonly workerId: string; readonly bootId: string }
export interface OpenComputerWorkerOptions {
  /** A complete, trusted set of local handlers for this boot. An empty set offers no tools. */
  readonly tools?: readonly ComputerWorkerTool[]
  /** Unit credentials live in this system credential namespace; a host without one cannot attach to remote harness servers. */
  readonly credentialNamespace?: string
  readonly openEntry?: WorkerAttachmentsOptions['openEntry']
  readonly dialout?: WorkerDialoutOptions
}
function authentic(given: string | undefined, token: string): boolean {
  if (!given) return false
  const a = Buffer.from(given), b = Buffer.from(`Bearer ${token}`)
  return a.length === b.length && timingSafeEqual(a, b)
}
export async function openComputerWorker(directory: string, options: OpenComputerWorkerOptions = {}): Promise<{ readonly endpoint: WorkerEndpoint; close(): Promise<void> }> {
  const { tools } = options
  if (tools === undefined && !processRuntimeAvailable()) throw workerError('worker-platform-unsupported')
  let path: string
  try { path = await ensurePrivateDirectory(resolve(directory)) } catch { throw workerError('worker-directory-unavailable') }
  // A failed process leaves no application-owned lock: the SQLite OS lock proves exclusive ownership.
  const root = new Context()
  let server: ReturnType<typeof createServer> | undefined
  let endpoint: WorkerEndpoint | undefined
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    if (server) {
      const stopped = new Promise<void>((yes, no) => server!.close(error => error ? no(error) : yes()))
      server.closeAllConnections()
      await stopped
    }
    let cleanupFailure: unknown
    try { await root.fiber.dispose() } catch (error) { cleanupFailure = error }
    finally {
      if (endpoint) {
        const receipt = await open(join(path, 'shutdown.json'), 'w', 0o600)
        try { await receipt.writeFile(JSON.stringify({ bootId: endpoint.bootId, ...(cleanupFailure ? { error: 'worker-cleanup-failed' } : {}) })); await receipt.sync() }
        finally { await receipt.close() }
        try {
          const current = JSON.parse(await readFile(join(path, 'endpoint.json'), 'utf8')) as WorkerEndpoint
          if (current.bootId === endpoint.bootId) await unlink(join(path, 'endpoint.json'))
        } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error }
      }
    }
    if (cleanupFailure) throw cleanupFailure
  })()
  try {
    await root.installComponent(createLocalSqliteComponent(join(path, 'worker.sqlite')))
    let workerId: string
    try { workerId = (await readFile(join(path, 'worker-id'), 'utf8')).trim(); if (!/^[0-9a-f-]{36}$/.test(workerId)) throw workerError('worker-invalid-identity') }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      workerId = randomUUID(); await writeFile(join(path, 'worker-id'), workerId, { flag: 'wx', mode: 0o600 })
    }
    const bootId = randomUUID()
    await root.installComponent(createImageAssetsComponent({ directory: join(path, 'images') }))
    if (tools === undefined) {
      await root.installComponent({ name: 'personal-agent-computer-worker-tool-images', inject: [imageAssetsServiceKey],
        apply(ctx, _config, deps: { [imageAssetsServiceKey]: ImageAssetsPort }) {
          const service: ToolImagesPort = { importImage: (input, signal) => deps[imageAssetsServiceKey].importImage(input, signal) }
          ctx.provide(toolImagesServiceKey, service)
        } })
      const shell = { runtimeDirectory: resolveRuntimeDirectory() }
      await root.installComponent(createBashComponent({ shell }))
      await root.installComponent(createApplyPatchComponent())
      await root.installComponent(createProcessToolsComponent({ shell }))
      await root.installComponent(createFileToolsComponent())
    }
    await root.installComponent(createWorkerAttachmentsComponent({ namespace: options.credentialNamespace, openEntry: options.openEntry }))
    await root.installComponent(createComputerWorkerExecutorComponent({ workerId, bootId }, tools))
    await root.installComponent(createWorkerDialoutComponent(options.dialout))
    const token = randomUUID() + randomUUID()
    server = createComputerWorkerHttpServer(root, token, () => { void close().catch(() => { process.exitCode = 1 }) })
    await new Promise<void>((yes, no) => { server!.once('error', no); server!.listen(0, '127.0.0.1', () => { server!.removeListener('error', no); yes() }) })
    endpoint = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token, pid: process.pid, workerId, bootId }
    const temp = join(path, `endpoint.${bootId}.tmp`)
    await writeFile(temp, JSON.stringify(endpoint), { flag: 'wx', mode: 0o600 })
    await rename(temp, join(path, 'endpoint.json'))
    return { endpoint, close }
  } catch (error) { await close(); throw error }
}

/** Loopback adapter: the owning process supplies the root and shutdown boundary. */
export function createComputerWorkerHttpServer(root: Context, token: string, onShutdown: () => void) {
  let stopping = false, changingAttachments = 0
  return createServer(async (request, response) => {
      if (!authentic(request.headers.authorization, token) || request.socket.remoteAddress !== '127.0.0.1') {
        response.writeHead(401).end(); return
      }
      let changing = false
      try {
        if (request.method !== 'POST') throw workerError('worker-invalid')
        let size = 0
        const chunks: Buffer[] = []
        for await (const chunk of request) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > 40 * 1024 * 1024) throw workerError('worker-invalid'); chunks.push(bytes) }
        const input: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const worker = root.get<ComputerWorkerExecutor>(computerWorkerServiceKey)!
        const dialout = () => { const service = root.get<WorkerDialoutPort>(workerDialoutServiceKey); if (!service) throw workerError('worker-closing'); return service }
        if (stopping) throw workerError('worker-closing')
        if (request.url?.startsWith('/attachments/') && request.url !== '/attachments/list') {
          changing = true
          changingAttachments++
        }
        let output: unknown
        switch (request.url) {
          case '/info': output = await worker.info(); break
          case '/claim': output = await worker.claimRun(input as WorkerAuthorization); break
          case '/submit': output = await worker.submit(input as WorkerSubmission); break
          case '/get': output = await worker.get(input as WorkerAuthorization & { operationId: string }); break
          case '/query': {
            const controller = new AbortController()
            const disconnect = () => { if (!response.writableEnded) controller.abort('worker-query-disconnected') }
            request.once('aborted', disconnect); response.once('close', disconnect)
            if (request.aborted || response.destroyed) disconnect()
            try { output = await worker.query(input as Parameters<ComputerWorkerExecutor['query']>[0], controller.signal) }
            finally { request.removeListener('aborted', disconnect); response.removeListener('close', disconnect) }
            break
          }
          // Device-owner control, shared by the local client, CLI and compatible harness server adapter.
          case '/attachments/list': output = await dialout().list(); break
          case '/attachments/consume': output = await dialout().attach(input as Parameters<WorkerDialoutPort['attach']>[0]); break
          case '/attachments/permissions': {
            const { attachmentId, ceiling } = input as { attachmentId?: unknown; ceiling?: unknown }
            if (typeof attachmentId !== 'string' || !attachmentId) throw workerError('worker-invalid')
            output = await dialout().updatePermissions(attachmentId, ceiling); break
          }
          case '/attachments/revoke': {
            const { attachmentId } = input as { attachmentId?: unknown }
            if (typeof attachmentId !== 'string' || !attachmentId) throw workerError('worker-invalid')
            output = await dialout().revoke(attachmentId); break
          }
          case '/shutdown-idle':
          case '/shutdown':
            if (request.url === '/shutdown-idle') {
              if (!input || typeof input !== 'object' || !('expectedBootId' in input) || typeof input.expectedBootId !== 'string' || !input.expectedBootId) throw workerError('worker-invalid')
              if (changingAttachments) throw workerError('worker-busy')
              stopping = true
              try { await worker.prepareIdleStop(input.expectedBootId) }
              catch (error) { stopping = false; throw error }
            } else stopping = true
            // Even failed cleanup must close the listener, dispose the root and publish its shutdown receipt.
            try { await worker.shutdown() }
            finally { setImmediate(onShutdown) }
            output = null
            response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ value: null }))
            return
          default: throw workerError('worker-invalid')
        }
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ value: output ?? null }))
      } catch (error) {
        const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'worker-request-failed'
        response.writeHead(code === 'worker-owner-rejected' ? 409 : 400, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: code }))
      } finally { if (changing) changingAttachments-- }
    })
}
