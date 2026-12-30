import { Context } from '@nya/core'
import { gte, minVersion } from 'semver'
import { createLocalSqliteComponent } from '@anybox/storage-sqlite/sqlite'
import { localStorageCapabilityVersion, localStorageServiceKey, type LocalStoragePort } from '@anybox/storage-sqlite/port'
import { createApplicationApiComponent, hostHttpServiceKey } from './component.js'
import type { ApplicationHttpServer } from './http-server.js'
import { createHostAccessComponent, hostAccessServiceKey } from './access.js'
import type { HostAccessPort } from './access.js'
import { createProductActivityComponent } from './applications/activity.js'
import { createProductsComponent } from './applications/component.js'
import { productActivityServiceKey, productsServiceKey } from '@anybox/application-api'
import type { ProductActivityPort, ProductsPort } from '@anybox/application-api'
import { createApplicationCatalog, createApplicationRuntimes } from './applications/registration.js'
import type { ApplicationCapabilityProvider, ApplicationRegistration } from '@anybox/application-api/nya'

export interface ExecutionHostOptions {
  /** An enclosing local composition may own the single root and its final disposal. */
  readonly root?: Context
  readonly serviceBindings?: Readonly<Record<string, string>>
  readonly applications: readonly ApplicationRegistration[]
  readonly databasePath: string
  /** A migrated service may only resume the verified original identity. */
  readonly expectedInstanceId?: string
  readonly port?: number
  readonly name?: string
  readonly host?: string
  readonly providers?: readonly ApplicationCapabilityProvider[]
}

/** Owns one execution root; the trusted composition entry supplies its application catalog. */
export async function createExecutionHost(options: ExecutionHostOptions) {
  const root = options.root ?? new Context()
  if (root.root !== root) throw new TypeError('application root Context required')
  const bindings = Object.freeze({ ...options.serviceBindings })
  const key = (name: string) => bindings[name] ?? name
  const installed: ReturnType<Context['installComponent']>[] = []
  const install = (component: Parameters<Context['installComponent']>[0]) => { const fiber = root.installComponent(component, undefined, { bindings }); installed.push(fiber); return fiber }
  const catalog = createApplicationCatalog(options.applications)
  const runtime = createApplicationRuntimes(root, catalog, [
    { id: 'storage.sqlite', version: localStorageCapabilityVersion, services: [localStorageServiceKey], resident: true,
      create: () => createLocalSqliteComponent(options.databasePath) },
    ...(options.providers ?? []),
  ], bindings, async application => {
    const storage = root.get<LocalStoragePort>(key(localStorageServiceKey))
    const minimum = await storage?.minimumWriterCapability?.(application.definition.id)
    if (!minimum) return
    const range = application.capabilityRequirements?.required?.['storage.sqlite']
    const declared = range && minVersion(range)
    if (declared && gte(declared, minimum)) return
    return { id: 'storage.sqlite', range: range ?? '*', version: localStorageCapabilityVersion, required: true, status: 'incompatible' }
  })
  let products: ProductsPort | undefined
  let preparingClose: Promise<void> | undefined, closing: Promise<void> | undefined, restoring: Promise<void> | undefined, drainingRequests: Promise<void> | undefined
  let admissionClosed = false
  const prepareClose = () => {
    if (preparingClose) return preparingClose
    admissionClosed = true
    const admissionErrors: unknown[] = []
    const attempt = <T>(work: () => T): T | undefined => { try { return work() } catch (error) { admissionErrors.push(error) } }
    const stopping = attempt(() => root.get<ProductsPort>(key(productsServiceKey))?.stop())
    attempt(() => root.get<ProductActivityPort>(key(productActivityServiceKey))?.stop())
    attempt(() => runtime.closeAdmission())
    drainingRequests = attempt(() => root.get<ApplicationHttpServer>(key(hostHttpServiceKey))?.close())
    // Retained Run leases exit during root cleanup, so preparation must not join their HTTP drain.
    void drainingRequests?.catch(() => {})
    preparingClose = Promise.allSettled([stopping, runtime.awaitIdle(), restoring]).then(results => {
      const errors = [...admissionErrors, ...results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])]
      if (errors.length) throw new AggregateError(errors, 'Application admission shutdown failed')
    })
    return preparingClose
  }
  const close = () => closing ??= (async () => {
    const errors: unknown[] = []
    try { await prepareClose() } catch (error) { errors.push(error) }
    const results = await Promise.allSettled([options.root ? undefined : root.fiber.dispose(), drainingRequests])
    errors.push(...results.flatMap(result => result.status === 'rejected' ? [result.reason] : []))
    if (errors.length) throw new AggregateError(errors, 'Application shutdown failed')
  })()
  try {
    await install(createLocalSqliteComponent(options.databasePath))
    await install(createHostAccessComponent(options.name))
    if (options.expectedInstanceId !== undefined && root.get<HostAccessPort>(key(hostAccessServiceKey))?.instance.instanceId !== options.expectedInstanceId) {
      throw Object.assign(new Error('Service identity mismatch'), { code: 'instance-mismatch' })
    }
    await install(createProductActivityComponent())
    await install(createProductsComponent({ directory: catalog.applications, runtime: id => runtime.get(id), capabilities: id => runtime.capabilities(id) }))
    products = root.get<ProductsPort>(key(productsServiceKey))!
    await install(createApplicationApiComponent(root, catalog, options.port, { authenticated: true, host: options.host }))
    restoring = products.restore()
    void restoring.catch(() => root.logger.warn('Application product restoration failed'))
    const web = root.get<ApplicationHttpServer>(key(hostHttpServiceKey))!
    const access = root.get<HostAccessPort>(key(hostAccessServiceKey))!
    return { root, products, ready: restoring, url: web.url, instance: access.instance, get closing() { return admissionClosed }, prepareClose, close }
  } catch (error) {
    try {
      if (options.root) {
        await prepareClose()
        const results = await Promise.allSettled([...installed].reverse().map(fiber => fiber.dispose()))
        await drainingRequests
        const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
        if (errors.length) throw new AggregateError(errors, 'Execution startup rollback failed')
      } else await close()
    } catch (cleanup) { throw Object.assign(new AggregateError([error, cleanup], 'Application startup and cleanup failed'), { phase: 'cleanup' }) }
    throw error
  }
}
