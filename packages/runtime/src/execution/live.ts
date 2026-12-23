import type { Message } from "@standardagents/spec"
import { Context, Effect } from "effect"
import { effectiveSet, onlineRedactor, screenFor } from "#runtime/execution/chunk-redactor.ts"
import type { Screen, ScreenServices } from "#runtime/execution/chunk-redactor.ts"
import { nowMicros } from "#runtime/store/database.ts"

// Client API design note rules 36 to 39: the frames a run sends to stream connections before, or beside, what it
// stores. They go out only while a server serves the thread. Every other run sends none.

export type Channel = "message_chunk" | "reasoning_chunk"

export type LiveFrame =
  | { readonly kind: "draft"; readonly message: Message }
  | {
      readonly kind: "chunk"
      // The draft the chunk belongs to, whose depth and eligibility the hub's filters read.
      readonly message: Message
      readonly channel: Channel
      readonly chunk: string
      // Whether the chunk continues a value whose start left in an earlier chunk, before it was classified. A connection
      // that has not sent that start yet must not send it.
      readonly joins?: boolean
      // Owed B6: the screen of the run's current classification, which screens the chunk again when an opening
      // connection's buffer releases it. M7-3b fix round 1, finding 3: the whole screen, short transfers included.
      readonly screen: Screen
    }

// Rule 38: an event, taken as inert JSON data. The hub screens it at delivery with the set screen reads then, and drops
// it when screen answers undefined, for a relayed handle whose chain has ended.
export interface LiveEvent {
  readonly eventType: string
  readonly data: unknown
  readonly timestamp: number
  readonly screen: Effect.Effect<ReadonlySet<string> | undefined, unknown>
}

export interface LiveSink {
  readonly live: boolean
  readonly publish: (threadId: string, frame: LiveFrame) => Effect.Effect<void>
  // Synchronous, because state.emit is (Threads section 1.2.2). The hub delivers what it enqueues in order.
  readonly event: (threadId: string, event: LiveEvent) => void
  // Rule 34: a lifecycle event, delivered after every row its run committed before it. When beforeStatus is set,
  // delivery waits until the thread's next status row is drained (after settlement writes its error rows).
  readonly announce: (threadId: string, event: LiveEvent, beforeStatus?: boolean) => Effect.Effect<void>
  readonly flush: (threadId: string) => Effect.Effect<void>
}

const offline: LiveSink = {
  live: false,
  publish: () => Effect.void,
  event: () => undefined,
  announce: () => Effect.void,
  flush: () => Effect.void,
}

export const LiveFrames = Context.Reference<LiveSink>("spindle/LiveFrames", { defaultValue: () => offline })

// Rule 38: what an event of a plain handle is screened with, the thread's set and the run's live set at delivery.
export const threadScreen = (threadId: string, live: ReadonlySet<string>, context: Context.Context<ScreenServices>) =>
  Effect.provideContext(effectiveSet(threadId, live), context)

// Hooks sections 5.1 and 5.5: the tool lifecycle's events, sent whenever the thread is watched.
export const publishEvent = (
  threadId: string,
  live: ReadonlySet<string>,
  eventType: string,
  data: unknown,
  beforeStatus = false,
) =>
  Effect.gen(function* () {
    const frames = yield* LiveFrames
    if (!frames.live) {
      return
    }
    const screen = threadScreen(threadId, live, yield* Effect.context<ScreenServices>())
    yield* frames.announce(threadId, { eventType, data, timestamp: yield* nowMicros, screen }, beforeStatus)
  })

export const flushEvents = (threadId: string) =>
  Effect.flatMap(LiveFrames, (frames) => (frames.live ? frames.flush(threadId) : Effect.void))

// Rule 36: one provider attempt's draft. Every draft a connection received ends there, with its stored record under its
// id, or sent again as failed. stored is synchronous, so the store's commit and the draft's end are one step.
export interface AttemptDraft {
  readonly id: string
  readonly delta: (channel: Channel, text: string) => Effect.Effect<void>
  // Rule 39: storage flushes the redactors before the commit, so every chunk precedes the stored record.
  readonly flush: Effect.Effect<void>
  // The id the store is about to insert under. Another id, a create hook's or a fresh one, ends the draft failed first.
  readonly storing: (id: string) => Effect.Effect<void>
  readonly stored: () => void
  readonly fail: Effect.Effect<void>
}

const channels = ["message_chunk", "reasoning_chunk"] as const

export const openDraft = Effect.fnUntraced(function* (record: Message, live: ReadonlySet<string>, threadId: string) {
  const frames = yield* LiveFrames
  if (!frames.live) {
    return
  }
  // Rule 37: one online redactor per attempt and channel, over one screen of the run's classification.
  const screen = screenFor(threadId, live, yield* Effect.context<ScreenServices>())
  const redactors = { message_chunk: onlineRedactor(screen), reasoning_chunk: onlineRedactor(screen) }
  let ended = false
  const send = (channel: Channel, chunk: string) => {
    const joins = redactors[channel].joins()
    return chunk === "" && !joins
      ? Effect.void
      : frames.publish(threadId, { kind: "chunk", message: record, channel, chunk, joins, screen })
  }
  const flush = Effect.forEach(
    channels,
    (channel) => Effect.flatMap(redactors[channel].flush, (out) => send(channel, out)),
    { concurrency: 1, discard: true },
  )
  // Server design note rule 15: a channel that ends flushes its held tail, redacted, so it precedes the failed draft.
  const fail = Effect.suspend(() => {
    if (ended) {
      return Effect.void
    }
    ended = true
    return Effect.andThen(
      Effect.ignore(flush),
      frames.publish(threadId, { kind: "draft", message: { ...record, status: "failed" } }),
    )
  })
  yield* frames.publish(threadId, { kind: "draft", message: record })
  return {
    id: record.id,
    delta: (channel, text) => Effect.flatMap(redactors[channel].push(text), (out) => send(channel, out)),
    flush,
    storing: (id) => (id === record.id ? Effect.void : fail),
    stored: () => {
      ended = true
    },
    fail,
  } satisfies AttemptDraft
})
