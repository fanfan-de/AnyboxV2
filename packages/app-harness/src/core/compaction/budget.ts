/** Fixed context budget for application-level compaction. Every value is a token estimate, never a provider guarantee. */
export const softThresholdRatio = 0.75
export const softThresholdTokens = 200_000
export const hardThresholdRatio = 0.9

export interface ContextBudget {
  /** The model's whole context window. */
  readonly limit: number
  /** Reaching it schedules a background summary after a Run settles. */
  readonly soft: number
  /** Reaching it makes admission wait for a summary. */
  readonly hard: number
}

/** `unknown` disables every automatic decision; manual compaction stays available. */
export type ContextPressure = 'unknown' | 'below' | 'soft' | 'hard' | 'exceeded'

function tokens(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function contextBudget(limit: number | undefined): ContextBudget | undefined {
  if (!tokens(limit) || limit === 0) return undefined
  // A large window degrades in cost and quality long before a ratio alone would trigger.
  return Object.freeze({ limit, soft: Math.min(Math.floor(limit * softThresholdRatio), softThresholdTokens),
    hard: Math.floor(limit * hardThresholdRatio) })
}

export function contextPressure(budget: ContextBudget | undefined, estimatedTokens: number | undefined): ContextPressure {
  if (!budget || !tokens(estimatedTokens)) return 'unknown'
  if (estimatedTokens >= budget.limit) return 'exceeded'
  if (estimatedTokens >= budget.hard) return 'hard'
  if (estimatedTokens >= budget.soft) return 'soft'
  return 'below'
}
