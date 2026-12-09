import { Context, Effect } from "effect"
import type { Authority } from "#runtime/execution/authority.ts"
import { freshly, originOf } from "#runtime/execution/call-context.ts"
import { LiveFrames, threadScreen } from "#runtime/execution/live.ts"
import type { Registry } from "#runtime/registry/service.ts"
import { nowMicros } from "#runtime/store/database.ts"
import { InvalidArguments } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"

// Client API design note rule 38 (B3): state.emit stays synchronous and returns void (Threads section 1.2.2). It checks
// its arguments, takes the data as inert JSON, and enqueues the event with the authority it was given. The hub screens
// it at delivery.

export interface Emitter {
  readonly threadId: string
  readonly services: Context.Context<Registry | Stores>
  // The run's live set, which a plain handle's event is screened with beside the thread's set.
  readonly live: ReadonlySet<string>
  readonly authority: Authority | undefined
  // Whether the chain this process knows has ended, for a relayed handle.
  readonly ended: () => boolean
}

// Threads section 5.2: data that JSON cannot represent, a BigInt or a cycle, is refused at the call. Undefined is null.
const taken = (data: unknown): unknown => {
  let text: string | undefined
  try {
    text = JSON.stringify(data === undefined ? null : data)
  } catch {
    text = undefined
  }
  if (text === undefined) {
    throw new InvalidArguments({ message: "emit takes data that JSON can represent" })
  }
  return JSON.parse(text)
}

// Rule 38: a plain handle's event is screened with its thread's set. A relayed one's is screened with its chain's full set
// (subagents rule C36), read where the store fences the chain, and dropped once that chain has ended.
const screenOf = ({ threadId, services, live, authority, ended }: Emitter) => {
  if (authority === undefined) {
    return threadScreen(threadId, live, services)
  }
  const full = freshly(
    authority,
    RunStore.use((store) => store.precheck(threadId, originOf(authority))),
  ).pipe(Effect.orElseSucceed(() => undefined))
  return Effect.suspend(() => (ended() ? Effect.undefined : Effect.provideContext(full, services)))
}

export const emitEvent = (emitter: Emitter, eventType: unknown, data: unknown) => {
  if (typeof eventType !== "string" || eventType === "") {
    throw new InvalidArguments({ message: "emit takes a non-empty string event name" })
  }
  const value = taken(data)
  const frames = Context.get(emitter.services, LiveFrames)
  if (frames.live) {
    const timestamp = Effect.runSyncWith(emitter.services)(nowMicros)
    frames.event(emitter.threadId, { eventType, data: value, timestamp, screen: screenOf(emitter) })
  }
}
