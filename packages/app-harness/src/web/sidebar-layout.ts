/** Independent sidebar preferences. Automatic fitting never changes saved values. */
export interface SidebarState {
  readonly version: 1
  readonly leftWidth: number
  readonly rightWidth: number
  readonly leftExpanded: boolean
  readonly rightExpanded: boolean
  readonly collapsedProjects: readonly string[]
  readonly perSession: Readonly<Record<string, unknown>>
}

export const defaultSidebarState: SidebarState = {
  version: 1, leftWidth: 240, rightWidth: 600, leftExpanded: true, rightExpanded: true, collapsedProjects: [], perSession: {},
}
export const sidebarSeparatorSize = 1
export const sidebarMinimum = { left: 200, right: 320 } as const
export type SidebarSide = keyof typeof sidebarMinimum
const centerMinimum = 320

/** A saved preference is independent of the window. Only a live resize uses the current fit. */
export function sidebarMaximum(side: SidebarSide, fit?: SidebarFit): number {
  if (side === 'left') return 360
  return fit ? fit.rightWidth + fit.centerWidth - centerMinimum : Infinity
}

export function clampSidebarWidth(side: SidebarSide, width: number, fit?: SidebarFit): number {
  const requested = Number.isFinite(width) ? width : defaultSidebarState[`${side}Width`]
  return Math.max(sidebarMinimum[side], Math.min(sidebarMaximum(side, fit), requested))
}

export function restoreSidebarState(value: unknown): SidebarState {
  if (!value || typeof value !== 'object' || Array.isArray(value) || (value as Record<string, unknown>).version !== 1) return defaultSidebarState
  const record = value as Record<string, unknown>
  return {
    version: 1,
    leftWidth: typeof record.leftWidth === 'number' ? clampSidebarWidth('left', record.leftWidth) : 240,
    rightWidth: typeof record.rightWidth === 'number' ? clampSidebarWidth('right', record.rightWidth) : defaultSidebarState.rightWidth,
    leftExpanded: typeof record.leftExpanded === 'boolean' ? record.leftExpanded : true,
    rightExpanded: typeof record.rightExpanded === 'boolean' ? record.rightExpanded : true,
    collapsedProjects: Array.isArray(record.collapsedProjects)
      ? [...new Set(record.collapsedProjects.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 512))] : [],
    perSession: record.perSession && typeof record.perSession === 'object' && !Array.isArray(record.perSession)
      ? Object.fromEntries(Object.entries(record.perSession)) : {},
  }
}

export interface SidebarFit {
  readonly leftWidth: number
  readonly rightWidth: number
  readonly leftDocked: boolean
  readonly rightDocked: boolean
  readonly leftDrawer: boolean
  readonly rightDrawer: boolean
  readonly centerWidth: number
}

/** Fit the Anybox Harness container, rather than the browser viewport. */
export function fitSidebars(width: number, state: SidebarState): SidebarFit {
  const available = Math.max(0, Number.isFinite(width) ? width : 0)
  const narrow = available <= 760
  const leftDocked = !narrow && state.leftExpanded
  // Determine this even while collapsed so opening a drawer does not persist a collapsed preference.
  const rightDrawer = narrow || available < centerMinimum + sidebarMinimum.right + sidebarSeparatorSize +
    (leftDocked ? sidebarMinimum.left + sidebarSeparatorSize : 0)
  const rightDocked = !rightDrawer && state.rightExpanded
  const separators = (Number(leftDocked) + Number(rightDocked)) * sidebarSeparatorSize
  // Preserve the left preference first, reserving enough room for a docked file panel.
  const space = available - separators - centerMinimum
  const leftWidth = leftDocked ? Math.min(clampSidebarWidth('left', state.leftWidth), space - (rightDocked ? sidebarMinimum.right : 0)) : 0
  const rightWidth = rightDocked ? Math.min(clampSidebarWidth('right', state.rightWidth), space - leftWidth) : 0
  return { leftWidth, rightWidth, leftDocked, rightDocked, leftDrawer: narrow, rightDrawer,
    centerWidth: Math.max(0, available - leftWidth - rightWidth - separators) }
}

export interface SidebarStateStore {
  read(): SidebarState
  update(change: (state: SidebarState) => SidebarState): void
  subscribe(listener: (state: SidebarState) => void): () => void
}

export function createSidebarStateStore(storageKey: string, options: {
  storage?: Pick<Storage, 'getItem' | 'setItem'>
  onStorageError?(error: unknown): void
} = {}): SidebarStateStore {
  let storage = options.storage
  if (!storage) { try { storage = sessionStorage } catch { /* Persistence can be disabled by the browser. */ } }
  let state = defaultSidebarState
  try { state = restoreSidebarState(JSON.parse(storage?.getItem(storageKey) ?? 'null')) } catch { /* Independent recovery from a corrupt sidebar record. */ }
  const listeners = new Set<(state: SidebarState) => void>()
  return {
    read: () => state,
    update(change) {
      state = restoreSidebarState(change(state))
      try { storage?.setItem(storageKey, JSON.stringify(state)) } catch (error) { options.onStorageError?.(error) }
      for (const listener of listeners) listener(state)
    },
    subscribe(listener) { listeners.add(listener); listener(state); return () => { listeners.delete(listener) } },
  }
}
