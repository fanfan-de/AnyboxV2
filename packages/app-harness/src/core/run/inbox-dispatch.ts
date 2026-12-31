import { isModelFailure } from './model.js'
import { isProjectUnavailableError } from '../project/component.js'
import { nonEmpty } from '../validation.js'
import { validateInboxAction, validateInboxInput, type InboxStore, type InboxAction, type InboxInput,
  type InboxReady, type InboxClaim } from './inbox.js'

interface DispatchOwner {
  readonly store: InboxStore
  readonly stopping: () => boolean
  readonly ensureOpen: () => void
  readonly wait: (runId: string) => Promise<unknown>
  readonly start: (claim: InboxClaim) => Promise<unknown>
  readonly track: (work: Promise<unknown>) => void
  readonly admissions: Set<Promise<unknown>>
  readonly changed: (sessionId: string) => Promise<void>
}

/** A hint may arrive before Runtime releases the previous program. Never await dispatch from the notifying transaction. */
export function createInboxDispatch(owner: DispatchOwner) {
  const { store } = owner
  const restored = Promise.resolve().then(() => store?.recover())
  const dispatch = async ({ id, previousRunId }: InboxReady) => {
    if (previousRunId) {
      try { await owner.wait(previousRunId) }
      catch (error) {
        // A durable result alone cannot authorize another operation when the owner failed to exit.
        const session = await store.failedExit({ id, previousRunId })
        if (session) await owner.changed(session)
        throw error
      }
    }
    if (owner.stopping()) return
    const claim = await store.claim(id, previousRunId)
    if (!claim) return
    try {
      owner.ensureOpen()
      await owner.start(claim)
    } catch (error) {
      // Only an unbound preparation can go back to waiting. A registered Run owns its own outcome.
      const reason = owner.stopping() ? 'preparation-interrupted' : isModelFailure(error) ? error.category
        : isProjectUnavailableError(error) ? 'project-unavailable' : 'preparation-failed'
      await store.block(claim, reason)
      await owner.changed(claim.input.sessionId)
    }
  }
  let scanning = false, dirty = false
  const scan = async () => {
    try {
      await restored
      while (dirty && !owner.stopping()) {
        dirty = false
        const ready = await store.ready()
        if (!owner.stopping()) for (const target of ready) owner.track(dispatch(target))
      }
    } finally { scanning = false }
  }
  const resume = () => {
    if (!dirty || scanning || owner.stopping() || !store) return
    scanning = true
    owner.track(scan())
  }
  const wake = () => {
    dirty = true
    resume()
  }
  const write = <T>(sessionId: string, action: () => Promise<T>) => {
    owner.ensureOpen()
    const work = restored.then(async () => {
      owner.ensureOpen()
      const value = await action()
      await owner.changed(sessionId)
      return value
    })
    owner.admissions.add(work)
    const release = () => owner.admissions.delete(work)
    void work.then(release, release)
    return work
  }
  return {
    wake, resume,
    commands: {
      async getInbox(sessionId: string) {
        await restored
        return store.snapshot(nonEmpty(sessionId, 'sessionId'))
      },
      async findInboxMessage(sessionId: string, key: string) {
        await restored
        return store.find(nonEmpty(sessionId, 'sessionId'), nonEmpty(key, 'idempotencyKey'))
      },
      async submitInbox(sessionId: string, raw: InboxInput) {
        const input = validateInboxInput(raw), id = nonEmpty(sessionId, 'sessionId')
        return write(id, () => store.submit(id, input))
      },
      async updateInbox(sessionId: string, raw: InboxAction) {
        const action = validateInboxAction(raw), id = nonEmpty(sessionId, 'sessionId')
        return write(id, () => store.act(id, action))
      },
    },
  }
}
