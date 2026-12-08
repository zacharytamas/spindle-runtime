import type { ThreadState, ToolArgs } from "@standardagents/spec"
import { Context, type Effect, Predicate, Result } from "effect"
import { notJson } from "#runtime/execution/admission.ts"
import type { StateContext } from "#runtime/execution/thread-state.ts"
import { QueueRefused } from "#runtime/execution/tools.ts"
import { isLoaded } from "#runtime/execution/turn.ts"
import { type Definition, namespaceOf } from "#runtime/registry/definition.ts"
import { Registry } from "#runtime/registry/service.ts"
import { toPlainObject } from "#runtime/store/json.ts"
import { invalid, type WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"

type Handler = (state: ThreadState, args?: unknown) => unknown
type EffectValue = readonly [string, ToolArgs | null, Handler]

// Effects section 2: the [description, args, handler] tuple that defineEffect returns.
const isEffect = (value: unknown): value is EffectValue =>
  Array.isArray(value) &&
  value.length === 3 &&
  typeof value[0] === "string" &&
  (value[1] === null || (Predicate.isObject(value[1]) && Predicate.isFunction(value[1].safeParseAsync))) &&
  Predicate.isFunction(value[2])

// Rule 36: a schedule resolves its name among the effects the caller sees, qualified packed names included, so a
// handler's name resolves to nothing. A run resolves its stored qualified target whatever the thread's agent is now.
export const effectNamed = (
  registry: Registry["Service"],
  name: string,
  from: Definition | undefined,
  visible = true,
) => {
  const found = registry.resolve("effect", name, from === undefined ? { type: "global" } : namespaceOf(from))
  if (found._tag === "Missing" || (visible && found._tag === "Hidden")) return undefined
  const { definition } = found
  return isLoaded(definition, "effect") && isEffect(definition.value)
    ? { definition, value: definition.value }
    : undefined
}

interface Bridge {
  readonly check: () => void
  readonly origin: WriteOrigin
  readonly run: <A, E>(effect: Effect.Effect<A, E, Registry | Stores>) => Promise<A>
  readonly read: <A, E>(effect: Effect.Effect<A, E, Registry | Stores>) => Promise<A>
}

// Server rules 36 and 39 and defect 13: the members that schedule, inspect, and cancel the thread's effects.
export const effectMethods = (
  state: StateContext,
  bridge: Bridge,
): Pick<ThreadState, "scheduleEffect" | "getScheduledEffects" | "removeScheduledEffect"> => {
  const runs = Context.get(state.services, RunStore)
  const registry = Context.get(state.services, Registry)
  const threadId = state.thread.id
  return {
    scheduleEffect: async (name, args, delay = 0) => {
      bridge.check()
      if (typeof name !== "string") return invalid("scheduleEffect takes a string name")
      if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0)
        return invalid("scheduleEffect takes a delay of zero or more milliseconds")
      // Defect 13: one deep snapshot, taken before the first suspension, is what the schema checks and the row stores.
      const snapshot = toPlainObject(args === undefined ? {} : args)
      if (Result.isFailure(snapshot)) throw notJson("effect arguments", snapshot.failure, state.secrets.values)
      const target = effectNamed(registry, name, state.from)
      if (target === undefined) throw new QueueRefused({ message: `No effect named ${name} is defined` })
      const [, schema] = target.value
      if (schema !== null && !(await schema.safeParseAsync(snapshot.success)).success)
        return invalid(`The arguments for effect ${target.definition.qualifiedName} do not match its schema`)
      const row = { name, target: target.definition.qualifiedName, args: snapshot.success, delay }
      return bridge.run(runs.scheduleEffect(threadId, row, bridge.origin, state.secrets.values))
    },
    getScheduledEffects: (name) =>
      name === undefined || typeof name === "string"
        ? bridge.read(runs.scheduledEffects(threadId, name))
        : invalid("getScheduledEffects takes a string name"),
    removeScheduledEffect: (id) =>
      typeof id === "string"
        ? bridge.run(runs.removeScheduledEffect(threadId, id, bridge.origin))
        : invalid("removeScheduledEffect takes a string id"),
  }
}
