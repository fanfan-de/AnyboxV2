import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { cliExit, cliFailure, isCliFailure, type CliContext, type CliInvocation } from '@anybox/application-api/cli'
import { createHarnessCliHttp, segment } from './http.js'
import { targetConfigPath, type HarnessCliTarget } from './config.js'
import { conversationClient, conversationCapabilities, type Conversations, type Project, type Session, type Position } from './conversations.js'
import { recentSession } from './recent.js'
import { submitRun, watch, type Http } from './runs.js'
import { plain } from '../tui/display.js'
import type { Terminal } from '../tui/run.js'

const usage = (message: string) => cliFailure('invalid-arguments', message, cliExit.usage)
const missing = (message: string) => cliFailure('not-found', message, cliExit.notFound)
const quit = Symbol('closed')
const noModel = 'No runnable model. Configure this server in Anybox Harness settings. For the managed local server, start the Web client with ANYBOX_HARNESS_CLI_PAIR=1 npm run client.'

export async function chatOptions(invocation: CliInvocation, context: CliContext,
  readInput: (context: CliContext, maximum: number) => Promise<string>) {
  const options = invocation.options, [argument] = invocation.arguments
  const value = (key: string) => typeof options[key] === 'string' ? options[key] as string : undefined
  const print = options.print !== undefined || Boolean(options.stdin)
  const resume = Boolean(options.resume), last = Boolean(options.continue)
  if (!print && (!context.interactive || context.json || options.detach || options['request-id'])) {
    throw usage('Interactive chat needs a terminal. Use -p <prompt> or --stdin for one response, or --help.')
  }
  if (last && resume || options.parent && !last && !resume || (last || resume) && options.agent) {
    throw usage('Choose --resume or --continue for an existing session. --agent starts a new one. --parent requires a session.')
  }
  if (options.cwd && (options.project || resume && argument)) throw usage('Choose --cwd, --project, or an explicit session')
  if (print && (resume ? !argument : argument !== undefined)) throw usage('Use -p <prompt> and optionally --resume <session-id>')
  if (resume && argument) segment(argument)
  for (const key of ['project', 'agent', 'model', 'parent', 'request-id']) if (value(key)) segment(value(key)!)
  let prompt = print ? value('print') : resume ? undefined : argument
  if (options.stdin) {
    const input = await readInput(context, 1024 * 1024)
    prompt = prompt ? prompt + '\n' + input : input
  }
  if ((print || prompt !== undefined) && !prompt?.trim()) throw usage('Prompt input must not be empty')
  if (prompt && Buffer.byteLength(JSON.stringify(prompt)) > 65536) throw usage('Prompt exceeds the server request limit')
  return { print, prompt, resume, last, sessionId: resume ? argument : undefined, parent: value('parent'),
    agent: value('agent'), model: value('model'), projectId: value('project'), cwd: value('cwd'),
    requestId: value('request-id'), detach: Boolean(options.detach) }
}
type Options = Awaited<ReturnType<typeof chatOptions>>

async function choose<T>(ui: Terminal | undefined, title: string, items: readonly T[], label: (item: T) => string) {
  if (!items.length) throw missing('No available ' + title)
  if (!ui) throw usage('Specify ' + title + ' explicitly for non-interactive execution')
  await ui.write(title + '\n' + items.map((item, index) => '  ' + (index + 1) + '  ' + label(item)).join('\n'))
  for (;;) {
    const answer = await ui.read('1–' + items.length + ' › ')
    if (answer === null || answer.trim() === '/exit') throw quit
    const index = Number(answer.trim()) - 1
    if (Number.isInteger(index) && index >= 0 && index < items.length) return items[index]!
    await ui.write('Enter a listed number or /exit.')
  }
}

async function resolveProject(api: Conversations, options: Options, context: CliContext, local: boolean, ui?: Terminal): Promise<Project> {
  const projects = await api.projects()
  const available = projects.filter(item => item.available)
  if (options.projectId) {
    const project = available.find(item => item.id === options.projectId)
    if (!project) throw missing('Project unavailable on this server. Check projects list.')
    return project
  }
  if (!local) return choose(ui, '--project', available, entry => entry.path + '  ·  ' + entry.computer + '  ·  ' + entry.id)
  const path = await realpath(resolve(context.cwd, options.cwd ?? '.')).catch(() => { throw missing('Local working directory is unavailable') })
  const project = projects.find(item => item.path === path && item.computer === 'local:computer')
  if (project?.available) return project
  if (project || options.last || options.resume) throw missing('No available project for this directory')
  if (ui) {
    await ui.write('Register this directory as a project on the local server?\n' + path)
    if (!/^y(es)?$/i.test((await ui.read('[y/N] › '))?.trim() ?? '')) throw quit
  }
  const added = await api.register(path)
  if (!added.available) throw missing('The new project is unavailable')
  return added
}

async function selectModel(api: Conversations, ui?: Terminal, desired?: string) {
  const models = await api.models()
  if (!models.length) throw missing(noModel)
  if (desired) {
    if (!models.some(entry => entry.id === desired)) throw missing('Selected model is unavailable. Check models list.')
    return desired
  }
  if (models.length === 1) return models[0].id
  return (await choose(ui, '--model', models, item => item.name + '  ·  ' + item.id)).id
}

async function newSession(api: Conversations, project: Project, ui?: Terminal, agent?: string, model?: string) {
  const agents = await api.agents()
  const selected = agent ?? (agents.includes('assistant') ? 'assistant' : agents.length === 1 ? agents[0] :
    await choose(ui, '--agent', agents, item => item))
  if (!selected || !agents.includes(selected)) throw missing('Unknown Agent. Check agents list.')
  const preferred = model ?? await api.defaultModel(selected)
  return api.create(project.id, selected, await selectModel(api, ui, preferred))
}

async function restore(api: Conversations, project: Project, recent: ReturnType<typeof recentSession>,
  options: Partial<Pick<Options, 'last' | 'parent' | 'model'>>, ui?: Terminal, current?: Session) {
  const bookmark = options.last ? await recent.find() : undefined
  if (!current) {
    const sessions = await api.sessions(project.id)
    if (options.last) {
      current = sessions.find(item => bookmark?.session(item.id))
      if (!current) throw missing('No previous CLI session in this project. Use --resume to select one.')
    } else current = await choose(ui, 'session', sessions, item => item.title + '  ·  ' + item.id)
  }
  if (current.projectId !== project.id) throw usage('Session belongs to a different project')
  let selected: Position = { parent: options.parent ?? 'root', label: '' }
  if (!options.parent) {
    const positions = await api.positions(current.id)
    const saved = positions.find(item => bookmark?.position(item.active?.id ?? item.parent) || item.source && bookmark?.position(item.source))
    if (saved) selected = saved
    else if (positions.length === 1) selected = positions[0]
    else if (positions.length > 1) selected = await choose(ui, '--parent', positions, item =>
      item.label + '  ·  ' + (item.active?.id ?? item.parent))
  }
  if (selected.active && !ui) throw cliFailure('active-run', 'A Run is active. Use run watch or select an explicit --parent.', cliExit.conflict)
  const path = await api.history(current.id, selected.parent)
  if (ui) for (const node of path) await ui.write('❯ ' + node.input + '\n' + node.output)
  if (options.model && options.model !== current.model) {
    if (selected.active) throw usage('Wait until the active Run finishes to change models')
    current = await api.setModel(current, await selectModel(api, ui, options.model))
  }
  return { session: current, parent: selected.parent, active: selected.active }
}
type Conversation = Awaited<ReturnType<typeof restore>>

async function printResponse(options: Options, context: CliContext, http: Http, state: Conversation, save: (id: string) => Promise<void>) {
  const sessionId = state.session.id, requestId = options.requestId ?? randomUUID()
  if (context.json) await context.emit({ sessionId, requestId }, undefined, 'request')
  else await context.stderr('Session ' + plain(sessionId) + ' · request ' + plain(requestId) + '\n')
  const run = await submitRun(http, sessionId, state.parent, options.prompt!, requestId)
  if (options.detach) {
    await context.emit(run, plain(run.id), 'accepted')
    await save(run.id)
    return cliExit.ok
  }
  let final = run, reported = false
  const code = await watch(http, run, context, async value => {
    if (context.json && (!reported || final.revision !== value.revision || final.status !== value.status)) {
      await context.emit(value, undefined, 'snapshot')
      reported = true
    }
    final = value
  })
  if (!context.json) {
    if (final.status === 'completed') await context.emit(final, plain(typeof final.output === 'string' ? final.output : ''))
    else await context.stderr('Run ' + plain(final.id) + ' · ' + final.status + '\n')
  }
  await save(typeof final.resultNodeId === 'string' ? final.resultNodeId : state.parent)
  return code
}

const help = [
  '/new              Start a new session',
  '/resume [id]      Pick a session or load it by ID',
  '/model [id]       Select a runnable model',
  '/agent [id]       Start a new session with another Agent',
  '/status           Show server, project and branch',
  '/steer <message>  Guide the active Run on supported servers',
  '/queue <message>  Queue the next turn (also the default during a Run)',
  '/cancel           Request cancellation during a Run',
  '/exit             Disconnect without cancelling a Run',
  'Use \\ then Enter for a new line. Use // for a literal leading slash.',
].join('\n')

async function interactive(options: Options, context: CliContext, ui: Terminal, target: HarnessCliTarget,
  api: Conversations, http: Http, project: Project, recent: ReturnType<typeof recentSession>, initial: Conversation) {
  const { observeRun, observeQueue } = await import('../tui/run.js')
  let state = initial, next = options.prompt
  const status = () => ui.write([
    '## Anybox Harness  ·  ' + target.name + '  ·  ' + target.endpoint,
    project.path + '  ·  ' + project.computer,
    ...state.session.workspaces.map(item => item.name + '  ·  ' + item.path),
    state.session.agent + '  ·  ' + (state.session.model ?? 'Use /model') + '  ·  ' + state.session.id,
    'Parent ' + state.parent + '  ·  /help',
  ].join('\n'))
  const save = () => recent.save(state.session.id, state.active?.id ?? state.parent)
  await status()
  // Print mode never declares this, so a scripted Run is never offered a question it cannot answer.
  const { questions, inbox } = await conversationCapabilities(http)
  const queued: string[] = []
  for (;;) {
    try {
      if (state.active) {
        const run = await observeRun(state.active, target, context, ui, inbox ? { keys: queued, questions } : undefined)
        if (!run) return
        if (run.status === 'completed') {
          if (typeof run.resultNodeId !== 'string' || !run.resultNodeId) throw cliFailure('invalid-response', 'Completed Run has no node. Resume the session to reconcile it.', cliExit.unavailable)
          state.parent = run.resultNodeId
        } else {
          next = undefined
          if (queued.length) await ui.write('Queue paused. Review the pending messages in the session.')
          queued.length = 0
        }
        state.active = undefined
        await save()
        if (queued.length) {
          const following = await observeQueue(state.session.id, queued, target, ui)
          if (following === null) return
          if (!following) queued.length = 0
          state.active = following
          await save()
        }
        continue
      }
      const initialPrompt = next !== undefined
      const typed = initialPrompt ? undefined : await ui.readLine()
      const line = next ?? typed?.text ?? null
      if (next) await ui.write('❯ ' + next)
      next = undefined
      if (line === null || !initialPrompt && line.trim() === '/exit') return
      if (!line.trim()) continue
      if (typed && !ui.isCurrentInput(typed)) {
        await ui.write('The previous question ended. Please re-enter your message.')
        continue
      }
      if (!initialPrompt && line.startsWith('/') && !line.startsWith('//')) {
        const [command, argument, extra] = line.trim().split(/\s+/)
        if (extra || argument && !['/resume', '/model', '/agent'].includes(command)) throw usage('Invalid command arguments. Use /help.')
        if (command === '/help') { await ui.write(help); continue }
        if (command === '/status') { await status(); continue }
        if (command === '/cancel') { await ui.write('No active Run.'); continue }
        if (command === '/model') state.session = await api.setModel(state.session, await selectModel(api, ui, argument))
        else if (command === '/resume') state = await restore(api, project, recent, { last: false }, ui, argument ? await api.load(argument) : undefined)
        else if (command === '/new' || command === '/agent') {
          const agent = command === '/agent' ? argument ?? await choose(ui, 'Agent', await api.agents(), item => item) : state.session.agent
          const session = await newSession(api, project, ui, agent, command === '/new' ? state.session.model : undefined)
          state = { session, parent: 'root', active: undefined }
        } else throw usage('Unknown command. Use /help.')
        await save()
        await status()
        continue
      }
      const requestId = randomUUID()
      await ui.write('Request ' + requestId)
      state.active = await submitRun(http, state.session.id, state.parent, !initialPrompt && line.startsWith('//') ? line.slice(1) : line, requestId, undefined, questions, inbox)
      await save()
    } catch (error) {
      queued.length = 0
      if (ui.signal.aborted || !isCliFailure(error) || state.active || ![2, 4, 5].includes(error.exitCode)) throw error
      await ui.write('✗ ' + error.message)
    }
  }
}

export async function startChat(options: Options, context: CliContext, target: HarnessCliTarget, local: boolean) {
  const redact = (text: string) => text.replaceAll(target.token, '[REDACTED]')
  const safe = { ...context, stderr: (text: string) => context.stderr(redact(text)) }
  const terminalClient = options.print ? undefined : (await import('../tui/terminal.js')).createTerminal(safe)
  const ui = terminalClient && { ...terminalClient, write: (text: string) => terminalClient.write(redact(text)), preview: (text: string) => terminalClient.preview(redact(text)) }
  const current = { ...safe, signal: ui?.signal ?? safe.signal }
  try {
    const http = createHarnessCliHttp(target, current.signal), api = conversationClient(http, redact)
    const resumed = options.sessionId ? await api.load(options.sessionId) : undefined
    const project = await resolveProject(api, { ...options, projectId: options.projectId ?? resumed?.projectId }, current, local, ui)
    const recent = recentSession(targetConfigPath(current), target.instanceId, project.id)
    const state = options.resume || options.last ? await restore(api, project, recent, options, ui, resumed)
      : { session: await newSession(api, project, ui, options.agent, options.model), parent: 'root', active: undefined }
    await recent.save(state.session.id, state.active?.id ?? state.parent)
    if (!ui) return await printResponse(options, current, http, state, position => recent.save(state.session.id, position))
    await interactive(options, current, ui, target, api, http, project, recent, state)
  } catch (error) {
    if (current.signal.aborted) throw current.signal.reason
    if (error !== quit) throw error
  } finally { await ui?.close() }
}
