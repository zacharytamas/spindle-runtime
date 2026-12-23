import { Effect } from "effect"
import type { LiveEvent } from "#runtime/execution/live.ts"
import type { CommitWatch } from "#runtime/store/database.ts"

// A subscriber that is opening. An event emitted meanwhile waits for it to join or fail (M5-2).
interface Registration<Subscriber> {
  state: "pending" | "failed" | { readonly joined: Subscriber }
}

interface QueuedEvent<Subscriber> {
  readonly threadId: string
  readonly event: LiveEvent
  // The last frame committed when the event was emitted, and the transactions that were committing then.
  readonly after: number
  readonly during: readonly { readonly newest: number }[]
  readonly targets: Set<Subscriber>
  readonly waiters: Set<Registration<Subscriber>>
}

// Client API design note rules 38 and 39: the events of state.emit, which enqueues them synchronously for the hub to
// deliver among the captured frames. Each goes to the subscribers its thread had when it was emitted, after the frames
// that committed before it and before the frames that committed after it.
export const makeEventQueue = <Subscriber, R>(
  wake: () => void,
  deliver: (threadId: string, event: LiveEvent, to: ReadonlySet<Subscriber>) => Effect.Effect<void, never, R>,
) => {
  const registering = new Map<string, Set<Registration<Subscriber>>>()
  let queued: QueuedEvent<Subscriber>[] = []
  // The newest frame known to be committed.
  let committed = 0
  // Each transaction whose commit is under way. Its last frame counts for an event until the commit fails.
  const committing = new Set<{ newest: number }>()

  const closing: CommitWatch["closing"] = (newest) => {
    const transaction = { newest }
    committing.add(transaction)
    return (done) => {
      committing.delete(transaction)
      if (done) {
        committed = Math.max(committed, newest)
      } else {
        // Its frames never come, so no event waits for them.
        transaction.newest = 0
      }
      wake()
    }
  }

  const register = (threadId: string) => {
    const registration: Registration<Subscriber> = { state: "pending" }
    const opening = registering.get(threadId) ?? new Set()
    registering.set(threadId, opening.add(registration))
    // The first outcome stands.
    const settle = (state: Registration<Subscriber>["state"]) => {
      if (registration.state !== "pending") {
        return
      }
      registration.state = state
      opening.delete(registration)
      if (opening.size === 0) {
        registering.delete(threadId)
      }
      wake()
    }
    return { joined: (joined: Subscriber) => settle({ joined }), failed: () => settle("failed") }
  }

  const enqueue = (threadId: string, event: LiveEvent, subscribers: ReadonlySet<Subscriber> | undefined) => {
    const targets = new Set(subscribers)
    const waiters = new Set(registering.get(threadId))
    if (targets.size === 0 && waiters.size === 0) {
      return
    }
    queued.push({ threadId, event, after: committed, during: [...committing], targets, waiters })
    wake()
  }

  // Delivers the events that belong before a frame, and keeps those with a subscriber still opening.
  const deliverBefore = Effect.fnUntraced(function* (frame: number) {
    const batch = queued
    queued = []
    const kept: QueuedEvent<Subscriber>[] = []
    for (const item of batch) {
      const { threadId, event, after, during, targets, waiters } = item
      if (Math.max(after, ...during.map(({ newest }) => newest)) >= frame) {
        kept.push(item)
        continue
      }
      for (const waiter of waiters) {
        if (waiter.state === "pending") {
          continue
        }
        waiters.delete(waiter)
        if (waiter.state !== "failed") {
          targets.add(waiter.state.joined)
        }
      }
      if (targets.size > 0) {
        yield* deliver(threadId, event, new Set(targets))
        targets.clear()
      }
      if (waiters.size > 0) {
        kept.push(item)
      }
    }
    queued = [...kept, ...queued]
  })

  return { closing, register, enqueue, deliverBefore, committed: () => committed }
}
