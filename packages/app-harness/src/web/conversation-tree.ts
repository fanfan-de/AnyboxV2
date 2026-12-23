import type { NodeView, RunView } from './client-types.js'
import type { SessionSnapshot } from './session-client.js'

export interface ConversationTree {
  /** The actual parent immediately before a verified, partial legacy path. */
  readonly before?: string
  readonly nodes: ReadonlyMap<string, NodeView>
  readonly children: ReadonlyMap<string | null, readonly NodeView[]>
  readonly activeRuns: ReadonlyMap<string | null, readonly RunView[]>
  readonly pathIds: ReadonlySet<string>
}

function compareIds(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0 }
function compareRuns(a: RunView, b: RunView): number {
  return compareIds(a.createdAt, b.createdAt) || compareIds(a.id, b.id)
}

/** Parent links must reach the origin or the known boundary of the loaded legacy page. */
function rootedNodes(nodes: ReadonlyMap<string, NodeView>, before?: string): ReadonlyMap<string, boolean> {
  const rooted = new Map<string, boolean>()
  for (const node of nodes.values()) {
    if (rooted.has(node.id)) continue
    const trail: string[] = [], seen = new Set<string>()
    let current: NodeView | undefined = node, reachesRoot = false
    while (current) {
      const known = rooted.get(current.id)
      if (known !== undefined) { reachesRoot = known; break }
      if (seen.has(current.id)) break
      trail.push(current.id); seen.add(current.id)
      if (current.parentId === null || before !== undefined && current.parentId === before) { reachesRoot = true; break }
      current = nodes.get(current.parentId)
    }
    for (const id of trail) rooted.set(id, reachesRoot)
  }
  return rooted
}

/** Navigation only. Editing and regenerating always use the node from the selected path. */
export function branchNode(run: RunView): NodeView | undefined {
  if (run.status !== 'completed' || !run.resultNodeId || run.history.kind !== 'tree') return
  return { id: run.resultNodeId, sessionId: run.sessionId, parentId: run.history.parentNodeId,
    input: run.input, images: run.images ?? [], files: run.files ?? [], output: run.output ?? '', sourceRunId: run.id }
}

/** Native sessions have a source Run for every node; legacy sessions expose only queried facts. */
export function conversationTree(snapshot: Pick<SessionSnapshot, 'session' | 'runs' | 'path' | 'children' | 'morePath'>): ConversationTree {
  const nodes = new Map<string, NodeView>(), children = new Map<string | null, readonly NodeView[]>()
  const activeRuns = new Map<string | null, readonly RunView[]>(), pathIds = new Set<string>()
  const session = snapshot.session
  if (!session) return { nodes, children, activeRuns, pathIds }
  const runs = snapshot.runs.filter(run => run.sessionId === session.id)
  const runsById = new Map(runs.map(run => [run.id, run]))
  if (session.historyMode === 'native-local-v1') {
    for (const run of runs) {
      const node = branchNode(run)
      if (node) nodes.set(node.id, node)
    }
  }
  for (const node of [...snapshot.path, ...snapshot.children]) {
    if (node.sessionId === session.id) nodes.set(node.id, node)
  }
  for (const node of snapshot.path) if (node.sessionId === session.id) pathIds.add(node.id)

  // A paged dialogue may omit older messages. Its complete parent links still belong to the overview.
  let ancestor = snapshot.path[0]?.sessionId === session.id ? snapshot.path[0].parentId : null
  const before = session.historyMode === 'dialogue-v1' && snapshot.morePath && ancestor && !nodes.has(ancestor) ? ancestor : undefined
  const rooted = rootedNodes(nodes, before), groupedNodes = new Map<string | null, NodeView[]>()
  while (ancestor && rooted.get(ancestor) && !pathIds.has(ancestor)) {
    pathIds.add(ancestor)
    ancestor = nodes.get(ancestor)!.parentId
  }
  for (const node of nodes.values()) {
    if (!rooted.get(node.id)) continue
    const group = groupedNodes.get(node.parentId) ?? []
    group.push(node); groupedNodes.set(node.parentId, group)
  }
  const compareNodes = (a: NodeView, b: NodeView): number => {
    const aRun = a.sourceRunId ? runsById.get(a.sourceRunId) : undefined
    const bRun = b.sourceRunId ? runsById.get(b.sourceRunId) : undefined
    return compareIds(aRun?.createdAt ?? '', bRun?.createdAt ?? '') || compareIds(a.id, b.id)
  }
  for (const [parent, group] of groupedNodes) children.set(parent, Object.freeze(group.sort(compareNodes)))

  const groupedRuns = new Map<string | null, RunView[]>()
  for (const run of runs) {
    if ((run.status !== 'running' && run.status !== 'cancelling') || run.history.kind !== 'tree') continue
    const parent = run.history.parentNodeId, group = groupedRuns.get(parent) ?? []
    group.push(run); groupedRuns.set(parent, group)
  }
  for (const [parent, group] of groupedRuns) activeRuns.set(parent, Object.freeze(group.sort(compareRuns)))
  return { nodes, children, activeRuns, pathIds, before }
}

export function conversationNodeLabel(node: NodeView): string {
  const text = node.input.replace(/\s+/gu, ' ').trim()
  if (text) return text
  const parts: string[] = []
  if (node.files?.length) parts.push(`${node.files.length} 个文件`)
  if (node.images?.length) parts.push(`${node.images.length} 张图片`)
  return parts.join(' · ') || '无文本输入'
}
