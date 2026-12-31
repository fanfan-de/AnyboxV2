import { validateRunContent, type RunContent, type RunInput } from './domain.js'

export interface SteerInput { readonly id: string; readonly input: string }
export interface InboxView {
  readonly id: string
  readonly currentNodeId: string | null
  readonly activeRunId?: string
  readonly revision: number
  readonly paused?: string
}

export interface InboxInput extends RunContent {
  readonly delivery: 'queue' | 'steer'
  readonly runId?: string
  readonly inboxId?: string
}

export interface InboxMessage extends SteerInput {
  readonly delivery: 'queue' | 'steer'
  readonly inboxId: string
  readonly sequence: number
  readonly revision: number
  readonly status: 'pending' | 'preparing' | 'bound' | 'responded' | 'withdrawn' | 'undelivered' | 'unknown'
  readonly runId?: string
  readonly modelId?: string
  readonly images?: RunInput['images']
  readonly files?: RunInput['files']
}

export interface InboxSnapshot {
  readonly inboxes: readonly InboxView[]
  readonly messages: readonly InboxMessage[]
}

export interface InboxAction {
  readonly id: string
  readonly revision: number
  readonly action: 'withdraw' | 'edit' | 'promote' | 'resume'
  readonly input?: string
  readonly runId?: string
}

export interface InboxReady { readonly id: string; readonly previousRunId?: string }
export interface InboxClaim {
  readonly inboxId: string
  readonly messageId: string
  readonly revision: number
  readonly input: RunInput
}

export interface InboxStore {
  submit(sessionId: string, input: InboxInput): Promise<InboxMessage>
  snapshot(sessionId: string): Promise<InboxSnapshot>
  find(sessionId: string, key: string): Promise<InboxMessage | undefined>
  act(sessionId: string, action: InboxAction): Promise<InboxSnapshot>
  recover(): Promise<void>
  ready(): Promise<readonly InboxReady[]>
  claim(id: string, previousRunId?: string): Promise<InboxClaim | undefined>
  failedExit(target: InboxReady): Promise<string | undefined>
  block(claim: InboxClaim, reason: string): Promise<void>
}

export function inboxError(code: string, status = 409) {
  return Object.assign(new Error(code), { name: 'InboxError', code, status })
}

function invalid(): never { throw inboxError('inbox-invalid', 400) }
function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value &&
    value !== '.' && value !== '..' && !/[\/\\\x00-\x1f\x7f]/.test(value)
}

export function validateInboxInput(input: InboxInput): InboxInput {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(key => !['delivery', 'runId', 'inboxId', 'idempotencyKey', 'input', 'modelId', 'images', 'files', 'questions'].includes(key)) ||
    (input.delivery !== 'queue' && input.delivery !== 'steer') || (input.runId === undefined) === (input.inboxId === undefined) ||
    !identifier(input.runId !== undefined ? input.runId : input.inboxId) || !identifier(input.idempotencyKey) ||
    typeof input.input !== 'string' || input.input.includes('\0') ||
    input.images === null || input.files === null ||
    input.delivery === 'steer' && (input.runId === undefined || input.modelId !== undefined || input.questions !== undefined ||
      input.images?.length || input.files?.length || Buffer.byteLength(input.input) > 16384)) invalid()
  // Reuse the same input and attachment validation as a direct Run. No parent exists until dequeue.
  const normalized = validateRunContent(input)
  return Object.freeze({
    delivery: input.delivery, ...(input.runId ? { runId: input.runId } : { inboxId: input.inboxId }),
    input: normalized.input, idempotencyKey: normalized.idempotencyKey,
    ...(normalized.modelId ? { modelId: normalized.modelId } : {}),
    ...(normalized.questions ? { questions: true } : {}),
    ...(normalized.images?.length ? { images: normalized.images } : {}),
    ...(normalized.files?.length ? { files: normalized.files } : {}),
  })
}

export function validateInboxAction(value: InboxAction): InboxAction {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).some(key => !['action', 'id', 'revision', 'input', 'runId'].includes(key)) ||
    !['edit', 'promote', 'resume', 'withdraw'].includes(value.action) || !identifier(value.id) ||
    !Number.isSafeInteger(value.revision) || value.revision < 0 ||
    (value.action === 'promote' ? !identifier(value.runId) : value.runId !== undefined) ||
    (value.action === 'edit' ? typeof value.input !== 'string' || value.input.includes('\0') : value.input !== undefined)) invalid()
  return Object.freeze({ ...value, ...(value.action === 'edit' ? { input: value.input!.trim() } : {}) })
}
