export const skillsServiceKey = 'harness.skills'

export interface SkillDescriptor {
  readonly name: string
  readonly description: string
  /** SHA-256 of the original UTF-8 SKILL.md bytes, including the frontmatter. */
  readonly digest: string
  readonly enabled: boolean
}
export interface SkillDocument extends SkillDescriptor {
  readonly source: string
  readonly instructions: string
}

/** Calls settle after the provider's handles have closed. Writes are cancellable until publication. */
export interface SkillsPort {
  readonly configured: boolean
  list(signal?: AbortSignal): Promise<readonly SkillDescriptor[]>
  get(name: string, signal?: AbortSignal): Promise<SkillDocument>
  /** Agent updates must still target the enabled name admitted for this digest. */
  install(source: string, expectedDigest?: string, signal?: AbortSignal, enabledTarget?: string): Promise<SkillDescriptor>
  setEnabled(name: string, enabled: boolean, expectedDigest: string, signal?: AbortSignal): Promise<SkillDescriptor>
  remove(name: string, expectedDigest: string, signal?: AbortSignal): Promise<void>
  snapshot(signal: AbortSignal, includeDisabled?: boolean): Promise<readonly SkillDocument[]>
  restore(refs: readonly Pick<SkillDescriptor, 'name' | 'digest'>[], signal: AbortSignal): Promise<readonly SkillDocument[]>
}

export type SkillErrorCode = 'skill-invalid' | 'skill-too-large' | 'skill-missing' | 'skill-conflict' |
  'skill-limit' | 'skill-unavailable' | 'skill-cancelled'
export interface SkillError extends Error {
  readonly code: SkillErrorCode
  readonly cleanupFailed?: boolean
}
export function skillError(code: SkillErrorCode): SkillError {
  return Object.assign(new Error(code), { name: 'SkillError', code })
}
export function isSkillError(value: unknown): value is SkillError {
  return value instanceof Error && value.name === 'SkillError' && 'code' in value
}
