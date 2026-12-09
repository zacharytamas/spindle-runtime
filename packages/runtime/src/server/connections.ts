import { Clock, Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { CONTROL_POLL } from "#runtime/execution/abort-link.ts"
import { makeHub } from "#runtime/server/hub.ts"
import type { Tickets } from "#runtime/server/tickets.ts"
import { makeTickets } from "#runtime/server/tickets.ts"
import { liveHashes } from "#runtime/store/keys.ts"

// Client API design note rule 29: the default of --max-streams.
export const MAX_STREAMS = 1024

// Rule 29: a stream slot, reserved with its thread id before any asynchronous check. It counts until its socket closes.
// Once the handshake has authenticated, it holds the key's digest, and once upgraded, the way to close it.
export interface Slot {
  readonly threadId: string
  hash?: string
  revoked?: boolean
  close?: (code: number) => Effect.Effect<void>
}

// One server's stream slots, tickets, and hub. Rule 36 (B14): createHooked says whether a before_create_message hook
// could make a client send's message silent. Without the registry, a draft is treated as one that could be.
export const makeStreams = (maxStreams = MAX_STREAMS, createHooked = true) => {
  const open = new Set<Slot>()
  const tickets: Tickets = makeTickets()
  const hub = makeHub(createHooked)
  // Rule 29: synchronous, so concurrent handshakes can never pass the limit together. Undefined past it.
  const reserve = (threadId: string): Slot | undefined => {
    if (open.size >= maxStreams) {
      return undefined
    }
    const slot: Slot = { threadId }
    open.add(slot)
    return slot
  }
  const release = (slot: Slot) => {
    open.delete(slot)
  }
  // Rule 31: one control poll rechecks every digest an open stream or a live ticket holds against api_keys, closes the
  // revoked keys' streams with 1008, and drops their tickets. The set is bounded, and only the monotonic clock is read.
  const recheck = Effect.gen(function* () {
    const held = new Set(tickets.hashes(yield* Clock.monotonicTimeNanos))
    for (const slot of open) {
      if (slot.hash !== undefined) {
        held.add(slot.hash)
      }
    }
    if (held.size === 0) {
      return
    }
    const live = yield* SqlClient.use((sql) => liveHashes(sql, [...held]))
    const revoked = new Set([...held].filter((hash) => !live.has(hash)))
    for (const hash of revoked) {
      tickets.revoke(hash)
    }
    const closing = [...open].filter((slot) => slot.hash !== undefined && revoked.has(slot.hash))
    for (const slot of closing) {
      slot.revoked = true
    }
    yield* Effect.forEach(closing, (slot) => slot.close?.(1008) ?? Effect.void, {
      concurrency: 1,
      discard: true,
    })
  })
  // A failed recheck leaves the next poll to try again. A ticket's consumption still checks its key.
  const poll = Effect.forever(
    Effect.andThen(Effect.sleep(CONTROL_POLL), recheck).pipe(
      Effect.catch(() => Effect.logWarning("stream key recheck failed")),
    ),
  )
  return { tickets, hub, reserve, release, poll }
}
export type Streams = ReturnType<typeof makeStreams>
