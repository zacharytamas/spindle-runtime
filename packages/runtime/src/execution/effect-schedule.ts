import type { NamespaceContext, ThreadState, ToolArgs } from "@standardagents/spec"
import { Context, Effect, Predicate, Result } from "effect"
import { SecretInArguments } from "#runtime/execution/admission.ts"
import { withinCall } from "#runtime/execution/decide.ts"
import { holdsSecret } from "#runtime/execution/redact.ts"
import type { StateContext } from "#runtime/execution/thread-state.ts"
import { QueueRefused } from "#runtime/execution/tools.ts"
import { isLoaded } from "#runtime/execution/turn.ts"
import { namespaceOf } from "#runtime/registry/definition.ts"
import { Registry } from "#runtime/registry/service.ts"
import { toPlainObject } from "#runtime/store/json.ts"
import { InvalidArguments, invalid, ValueNotJson } from "#runtime/store/model.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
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
export const effectNamed = (registry: Registry["Service"], name: string, from: NamespaceContext, visible = true) => {
  const found = registry.resolve("effect", name, from)
  if (found._tag === "Missing" || (visible && found._tag === "Hidden")) {
    return undefined
  }
  const { definition } = found
  return isLoaded(definition, "effect") && isEffect(definition.value)
    ? { definition, value: definition.value }
    : undefined
}

// Defect 13 and fix round 1, F4: the namespace of the code that calls. A relayed handle's is its writer's (rule C21),
// and an endpoint's state carries its endpoint's.
const callerNamespace = (state: StateContext) =>
  state.authority ? state.authority.writer.namespace : (state.namespace ?? namespaceOf(state.from))

// F8: fixed text, so a caller's name or a validator's message never reaches the caller through a rejection.
const unknownEffect = "scheduleEffect names no effect that this caller can schedule"
const mismatch = "The arguments do not match the schema of the effect that scheduleEffect names"

interface Schedule {
  readonly name: string
  readonly target: string
  readonly schema: ToolArgs | null
  readonly args: Record<string, unknown>
  readonly delay: number
}

// Defect 13 and fix round 1, F5: everything a schedule needs, taken before its first await, so a relayed handle takes it
// in the call before its gate. F8: a known secret in the name, its target or the arguments is refused first.
const taken = (
  state: StateContext,
  registry: Registry["Service"],
  name: unknown,
  args: unknown,
  delay: unknown,
): Schedule | Error => {
  if (typeof name !== "string") {
    return new InvalidArguments({ message: "scheduleEffect takes a string name" })
  }
  if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0) {
    return new InvalidArguments({ message: "scheduleEffect takes a delay of zero or more milliseconds" })
  }
  const snapshot = toPlainObject(args === undefined ? {} : args)
  // Fix round 2, F8: the path and the finding are the caller's keys and values, which this handle's set may not yet
  // classify, so the rejection names neither.
  if (Result.isFailure(snapshot)) {
    return new ValueNotJson({ field: "effect arguments", path: "$", found: "a value" })
  }
  const found = effectNamed(registry, name, callerNamespace(state))
  const target = found?.definition.qualifiedName ?? ""
  if (holdsSecret(state.secrets.values, snapshot.success, name, target)) {
    return new SecretInArguments()
  }
  if (found === undefined) {
    return new QueueRefused({ message: unknownEffect })
  }
  return { name, target, schema: found.value[1], args: snapshot.success, delay }
}

// F6: the schema validates its own copy, so a preprocessor that edits its input leaves the snapshot as it was taken. F8:
// a validator that throws is refused as a mismatch, with nothing of its error.
const validated = async ({ schema, args }: Schedule) => {
  if (schema === null) {
    return
  }
  const parsed = await schema.safeParseAsync(structuredClone(args)).catch(() => undefined)
  if (parsed?.success !== true) {
    throw new InvalidArguments({ message: mismatch })
  }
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
      const call = taken(state, registry, name, args, delay)
      if (call instanceof Error) {
        throw call
      }
      // Fix round 3, F2: a validator that never settles holds no caller past the handle's deadline. The insert is its
      // own call, so it waits for the connection under the handle's bound as any write does. An aborted run's
      // interruption reaches here untagged, so only then does the handle name what ended it.
      const validation = withinCall(
        state,
        Effect.tryPromise({ try: () => validated(call), catch: () => new InvalidArguments({ message: mismatch }) }),
      )
      await bridge.run(validation).catch((error: unknown) => {
        if (!Predicate.hasProperty(error, "_tag")) {
          bridge.check()
        }
        throw error
      })
      return bridge.run(runs.scheduleEffect(threadId, call, bridge.origin, state.secrets))
    },
    getScheduledEffects: (name) =>
      name === undefined || typeof name === "string"
        ? bridge.read(runs.scheduledEffects(threadId, name, bridge.origin, state.secrets))
        : invalid("getScheduledEffects takes a string name"),
    removeScheduledEffect: (id) =>
      typeof id === "string"
        ? bridge.run(runs.removeScheduledEffect(threadId, id, bridge.origin))
        : invalid("removeScheduledEffect takes a string id"),
  }
}
