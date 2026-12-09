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

// The state that emits: its thread, its services, its live set, and a relayed handle's authority.
export interface Emitter {
  readonly thread: { readonly id: string }
  readonly services: Context.Context<Registry | Stores>
  readonly secrets: { readonly values: ReadonlySet<string> }
  readonly authority?: Authority | undefined
}

// JSON.stringify writes a non-finite number as null and drops a function or a symbol, so each is refused instead.
const representable = (_key: string, value: unknown) => {
  if (
    (typeof value === "number" && !Number.isFinite(value)) ||
    typeof value === "function" ||
    typeof value === "symbol"
  ) {
    throw new TypeError("not JSON")
  }
  return value
}

// Threads section 5.2: data that JSON cannot represent, a BigInt, a cycle, a non-finite number, a function or a symbol
// at any depth, is refused at the call. Undefined is null.
const taken = (data: unknown): unknown => {
  let text: string | undefined
  try {
    text = JSON.stringify(data === undefined ? null : data, representable)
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
const screenOf = ({ thread, services, secrets, authority }: Emitter, ended: () => boolean) => {
  const threadId = thread.id
  if (authority === undefined) {
    return threadScreen(threadId, secrets.values, services)
  }
  const full = freshly(
    authority,
    RunStore.use((store) => store.precheck(threadId, originOf(authority))),
  ).pipe(Effect.orElseSucceed(() => undefined))
  return Effect.suspend(() => (ended() ? Effect.undefined : Effect.provideContext(full, services)))
}

// Whether check, the handle's check of the chain this process knows, refuses the call now.
const refuses = (check: () => void) => {
  try {
    check()
    return false
  } catch {
    return true
  }
}

export const emitEvent = (emitter: Emitter, check: () => void, eventType: unknown, data: unknown) => {
  check()
  if (typeof eventType !== "string" || eventType === "") {
    throw new InvalidArguments({ message: "emit takes a non-empty string event name" })
  }
  const value = taken(data)
  const frames = Context.get(emitter.services, LiveFrames)
  if (frames.live) {
    const timestamp = Effect.runSyncWith(emitter.services)(nowMicros)
    const screen = screenOf(emitter, () => refuses(check))
    frames.event(emitter.thread.id, { eventType, data: value, timestamp, screen })
  }
}
