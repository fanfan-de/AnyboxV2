import { cliExit, cliFailure, isCliObject, type CliJson } from '@anybox/application-api/cli'
import { applicationBase, segment } from './http.js'
import { runValue, terminal, type Http, type Run } from './runs.js'

type RecordValue = { readonly [key: string]: CliJson }
const invalid = () => cliFailure('invalid-response', 'The server returned inconsistent conversation data', cliExit.unavailable)
function records(value: CliJson): RecordValue[] {
  if (!Array.isArray(value) || !value.every(isCliObject)) throw invalid()
  return value
}
function id(value: CliJson): string {
  if (typeof value !== 'string' || !value || value === '.' || value === '..' || value.length > 1024 || /[\x00-\x1f\x7f]/.test(value)) throw invalid()
  return value
}
function session(value: CliJson, project?: string) {
  if (!isCliObject(value) || project && value.projectId !== project) throw invalid()
  if (value.archivedAt) throw cliFailure('archived-session', 'Restore the archived session before resuming it', cliExit.conflict)
  if (value.historyMode === 'dialogue-v1') throw cliFailure('legacy-session', 'Legacy history is read-only. Start a new session.', cliExit.conflict)
  const workspaces = records(value.workspaceBindings ?? []).map(entry => {
    if (typeof entry.path !== 'string' || typeof entry.name !== 'string') throw invalid()
    return { path: entry.path, name: entry.name }
  })
  return { id: id(value.id), projectId: id(value.projectId), agent: id(value.agentId), model: value.modelId ? id(value.modelId) : undefined, workspaces,
    title: typeof value.title === 'string' && value.title || String(value.createdAt ?? '') }
}
function project(value: CliJson) {
  if (!isCliObject(value) || typeof value.path !== 'string') throw invalid()
  return { id: id(value.id), path: value.path, computer: id(value.computerAttachmentId ?? 'local:computer'), available: value.available === true }
}
export type Project = ReturnType<typeof project>
export type Session = ReturnType<typeof session>
export type Position = { parent: string; active?: Run; source?: string; label: string }

/** Resolve only explicit successful leaf nodes and still-running turns. A list order is never a branch decision. */
export function positions(sessionId: string, values: CliJson, redact: (text: string) => string = String): Position[] {
  const runs = records(values).map(runValue)
  const leaves = new Map<string, Position>(), parents = new Set<string>(), active: Position[] = []
  for (const run of runs) {
    if (run.sessionId !== sessionId || !isCliObject(run.history) || run.history.kind !== 'tree') throw invalid()
    const parent = run.history.parentNodeId === null ? 'root' : id(run.history.parentNodeId)
    const label = redact(String(run.input ?? '')).replace(/\s+/g, ' ').slice(0, 80)
    if (!terminal(run)) active.push({ parent, active: run, label: '◐ ' + label })
    else if (run.status === 'completed') {
      const node = id(run.resultNodeId)
      if (leaves.has(node)) throw invalid()
      leaves.set(node, { parent: node, label, source: run.id })
      parents.add(parent)
    }
  }
  const choices = [...leaves.values()].filter(choice => !parents.has(choice.parent) && !active.some(run => run.parent === choice.parent))
  if (leaves.size && !choices.length && !active.length) throw invalid()
  return [...active, ...choices]
}

export function conversationClient(http: Http, redact?: (text: string) => string) {
  const get = (path: string) => http.request(applicationBase + path)
  const post = (path: string, body: CliJson) => http.request(applicationBase + path, body)
  return {
    async projects() { return records(await get('/projects')).map(project) },
    async register(path: string) {
      const value = project(await post('/projects', { path }))
      if (value.computer !== 'local:computer' || value.path !== path) throw invalid()
      return value
    },
    async agents() { return records(await get('/agents')).map(value => id(value.id)) },
    async models() {
      return records(await get('/models')).filter(value => value.available !== false).map(value => ({
        id: id(value.id), name: typeof value.name === 'string' ? value.name : id(value.id),
      }))
    },
    async defaultModel(agent: string) {
      const value = await get('/agents/' + segment(agent) + '/session-defaults')
      if (!isCliObject(value) || value.agentId !== agent) throw invalid()
      return value.effectiveModelId ? id(value.effectiveModelId) : undefined
    },
    async sessions(projectId: string) {
      return records(await get('/projects/' + segment(projectId) + '/sessions')).filter(item => item.historyMode !== 'dialogue-v1')
        .map(item => session(item, projectId)).reverse()
    },
    async load(sessionId: string) {
      const value = session(await get('/sessions/' + segment(sessionId)))
      if (value.id !== sessionId) throw invalid()
      return value
    },
    async create(projectId: string, agentId: string, modelId: string) {
      const response = await post('/sessions', { projectId, agentId, modelId })
      if (!isCliObject(response) || !response.id || response.projectId !== projectId || response.agentId !== agentId || response.modelId !== modelId) {
        throw cliFailure('unknown-outcome', 'Could not confirm session creation. Check session list before trying again.', cliExit.unknownOutcome)
      }
      return session(response, projectId)
    },
    async setModel(current: Session, modelId: string) {
      const updated = session(await post('/sessions/' + segment(current.id) + '/model', { modelId }), current.projectId)
      if (updated.id !== current.id || updated.model !== modelId || updated.agent !== current.agent) throw invalid()
      return updated
    },
    async positions(sessionId: string) { return positions(sessionId, await get('/sessions/' + segment(sessionId) + '/runs'), redact) },
    async history(sessionId: string, parent: string) {
      if (parent === 'root') return []
      const nodes = records(await get('/sessions/' + segment(sessionId) + '/nodes/' + segment(parent) + '/path'))
      let previous: string | null = null
      const path = nodes.map(node => {
        if (node.sessionId !== sessionId || node.parentId !== previous || typeof node.input !== 'string' || typeof node.output !== 'string') throw invalid()
        previous = id(node.id)
        return { input: node.input, output: node.output }
      })
      if (previous !== parent) throw invalid()
      return path
    },
    async cancel(run: Run) {
      const result = runValue(await post('/runs/' + segment(run.id) + '/cancel', {}))
      if (result.id !== run.id || result.sessionId !== run.sessionId) throw invalid()
    },
    /** Resolves once the server saved the answer as the waiting call's result. */
    async answer(run: Run, requestId: string, answer: string) {
      const value = await post('/runs/' + segment(run.id) + '/questions/' + segment(requestId) + '/answer', { answer })
      if (!isCliObject(value) || value.requestId !== requestId || typeof value.answer !== 'string') throw invalid()
      return value.answer
    },
  }
}

/** Only an interactive terminal can answer ask_user, and only a server that advertises it receives the declaration. */
export async function supportsQuestions(http: Http): Promise<boolean> {
  try {
    const info = await http.request('/api/v1/instance')
    return isCliObject(info) && Array.isArray(info.capabilities) && info.capabilities.includes('user-questions.v1')
  } catch { return false }
}
export type Conversations = ReturnType<typeof conversationClient>
