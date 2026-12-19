import { runValue, watch, submitRun } from './runs.js'
import { cliExit, cliFailure } from '@anybox/application-api/cli'
import type { CliContext, CliInvocation, CliExitCode } from '@anybox/application-api/cli'
import { authorizeTarget, endpointOrigin, publicTarget, readTargets, selectTarget, targetConfigPath, targetName, updateTargets, validateToken } from './config.js'
import type { HarnessCliTarget } from './config.js'
import { applicationBase, createHarnessCliHttp, redactCliData, segment } from './http.js'

const option = (invocation: CliInvocation, name: string) => typeof invocation.options[name] === 'string' ? invocation.options[name] as string : undefined
async function readInput(context: CliContext, maximum: number): Promise<string> {
  // Drive the iterator with an abortable race; the Node stream is paused again on exit.
  const iterator = context.stdin[Symbol.asyncIterator]()
  const chunks: Buffer[] = []; let length = 0
  let onAbort!: () => void
  const aborted = new Promise<never>((_, reject) => { onAbort = () => reject(cliFailure('cancelled', 'Input cancelled', cliExit.cancelled)) })
  context.signal.addEventListener('abort', onAbort, { once: true })
  try {
    context.signal.throwIfAborted()
    for (;;) {
      const next = await Promise.race([iterator.next(), aborted])
      if (next.done) break
      const chunk = Buffer.from(next.value); length += chunk.byteLength
      if (length > maximum) throw cliFailure('input-too-large', 'Standard input exceeds the CLI limit', cliExit.usage)
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    context.signal.removeEventListener('abort', onAbort)
    // Closing an interrupted input must unblock its outstanding read before returning.
    const stream = context.stdin as AsyncIterable<Uint8Array | string> & { destroy?: () => void }
    if (context.signal.aborted || length > maximum) stream.destroy?.()
    if (context.signal.aborted || length > maximum) await iterator.return?.().catch(() => {})
    else await iterator.return?.()
  }
}
async function targets(invocation: CliInvocation, context: CliContext): Promise<void> {
  const action = invocation.path[2], path = targetConfigPath(context), name = invocation.arguments[0]
  const explicit = option(invocation, 'target')
  if (explicit && action !== 'check') throw cliFailure('invalid-arguments', '--target is only applicable to target check and business commands', cliExit.usage)
  if (action === 'list') {
    const config = await readTargets(path, context.signal)
    await context.emit({ selected: config.selected, targets: config.targets.map(publicTarget) }); return
  }
  if (action === 'check') {
    if (name && explicit) throw cliFailure('invalid-arguments', 'Choose a positional target name or --target', cliExit.usage)
    const target = await authorizeTarget(path, selectTarget(await readTargets(path, context.signal), name ?? explicit), context.signal)
    await createHarnessCliHttp(target, context.signal).check()
    await context.emit(redactCliData({ ...publicTarget(target), ok: true }, target.token)); return
  }
  if (!name || !targetName(name)) throw cliFailure('invalid-target-name', 'Use a target name containing letters, digits, dots, underscores or hyphens (maximum 64 characters)', cliExit.usage)
  if (action === 'add') {
    const endpoint = endpointOrigin(option(invocation, 'endpoint')!)
    if ((await readTargets(path, context.signal)).targets.some(target => target.name === name)) throw cliFailure('target-exists', 'Target already exists; remove it explicitly before replacing it', cliExit.conflict)
    const token = validateToken(invocation.options['token-stdin'] ? await readInput(context, 16386)
      : context.readSecret ? await context.readSecret('Access token (hidden): ')
      : (() => { throw cliFailure('token-input-required', 'Use --token-stdin, or run in a terminal with hidden token input', cliExit.usage) })())
    const provisional: HarnessCliTarget = { name, endpoint, token, instanceId: '' }
    const instanceId = await createHarnessCliHttp(provisional, context.signal).check()
    context.signal.throwIfAborted()
    const target = { ...provisional, instanceId }
    await updateTargets(path, config => {
      if (config.targets.some(target => target.name === name)) throw cliFailure('target-exists', 'Target already exists', cliExit.conflict)
      return { ...config, targets: [...config.targets, target], selected: config.selected ?? name }
    }, context.signal)
    await context.emit(redactCliData(publicTarget(target), target.token)); return
  }
  const config = await updateTargets(path, config => {
    selectTarget(config, name)
    return action === 'use' ? { ...config, selected: name }
      : { ...config, selected: config.selected === name ? null : config.selected, targets: config.targets.filter(target => target.name !== name) }
  }, context.signal)
  await context.emit({ selected: config.selected, targets: config.targets.map(publicTarget) })
}
export async function execute(invocation: CliInvocation, context: CliContext): Promise<CliExitCode | void> {
  const [_, group, action] = invocation.path, id = invocation.arguments[0]
  const explicit = option(invocation, 'target')
  if (invocation.options.local && (explicit || group === 'target') || group === 'server' && explicit) {
    throw cliFailure('invalid-arguments', 'Local server management and saved targets are mutually exclusive', cliExit.usage)
  }
  if (group === 'target') return targets(invocation, context)
  if (group === 'server') return (await import('./managed.js')).manageLocalServer(action!, context)
  const chat = group === 'chat' ? await import('./chat.js') : undefined
  const startup = chat && await chat.chatOptions(invocation, context, readInput)
  // Validate command-specific combinations before reading configuration or making requests.
  let input: string | undefined
  if (group === 'run' && action === 'start') {
    if (Boolean(invocation.options.stdin) === (option(invocation, 'input') !== undefined)) throw cliFailure('invalid-input', 'Choose exactly one of --input or --stdin', cliExit.usage)
    segment(option(invocation, 'parent')!); segment(option(invocation, 'request-id')!); segment(id!)
    input = invocation.options.stdin ? await readInput(context, 1024 * 1024) : option(invocation, 'input')
    if (!input?.trim()) throw cliFailure('invalid-input', 'Prompt input must not be empty', cliExit.usage)
  }
  const path = targetConfigPath(context)
  const config = invocation.options.local ? undefined : await readTargets(path, context.signal)
  const local = !config || Boolean(chat && !explicit && !config.targets.length)
  if (startup?.cwd && !local) throw cliFailure('remote-directory', 'Use --project on a saved target. --cwd requires the managed local server.', cliExit.usage)
  const target = local ? await (await import('./managed.js')).ensureLocalTarget(context)
    : await authorizeTarget(path, selectTarget(config!, explicit), context.signal)
  const http = createHarnessCliHttp(target, context.signal)
  if (!local) await http.check()
  const safeContext: CliContext = { ...context, emit: (data, text, type) => context.emit(redactCliData(data, target.token), text?.split(target.token).join('[REDACTED]'), type) }
  if (chat && startup) return chat.startChat(startup, safeContext, target, local)
  const emit = safeContext.emit
  if (['agents', 'models', 'projects'].includes(group!) && action === 'list') { await emit(await http.request(`${applicationBase}/${group}`)); return }
  if (group === 'session') {
    if (action === 'list') await emit(await http.request(`${applicationBase}/projects/${segment(option(invocation, 'project')!)}/sessions`))
    if (action === 'show') await emit(await http.request(`${applicationBase}/sessions/${segment(id!)}`))
    if (action === 'create') await emit(await http.request(`${applicationBase}/sessions`, { projectId: option(invocation, 'project')!, agentId: option(invocation, 'agent')!, ...(option(invocation, 'model') ? { modelId: option(invocation, 'model')! } : {}) }))
    return
  }
  if (group === 'run') {
    if (action === 'find') { await emit(await http.request(`${applicationBase}/sessions/${segment(id!)}/runs/by-key/${segment(option(invocation, 'request-id')!)}`)); return }
    if (action === 'start') {
      // Emit the original lookup key before the one allowed submission, including unknown outcomes.
      await emit({ sessionId: id!, requestId: option(invocation, 'request-id')! }, undefined, 'request')
      const run = await submitRun(http, id!, option(invocation, 'parent')!, input!, option(invocation, 'request-id')!, option(invocation, 'model'))
      if (invocation.options.detach) { await emit(run, undefined, 'accepted'); return }
      return watch(http, run, safeContext)
    }
    const run = runValue(await http.request(`${applicationBase}/runs/${segment(id!)}${action === 'cancel' ? '/cancel' : ''}`, action === 'cancel' ? {} : undefined))
    if (run.id !== id) throw cliFailure('invalid-response', 'Server returned a different run identity', cliExit.unavailable)
    if (action === 'watch') return watch(http, run, safeContext)
    await emit(run); return
  }
  throw cliFailure('unknown-command', 'Unsupported Harness command', cliExit.usage)
}
