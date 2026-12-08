import type { ThreadState, ToolArgs } from "@standardagents/spec"
import { Context, Effect, Predicate, Result } from "effect"
import { notJson } from "#runtime/execution/admission.ts"
import { Callback } from "#runtime/execution/callback.ts"
import { directExecution } from "#runtime/execution/direct.ts"
import type { StateContext } from "#runtime/execution/thread-state.ts"
import { QueueRefused, type ToolContext } from "#runtime/execution/tools.ts"
import { type FunctionTool, isLoaded, type Loaded } from "#runtime/execution/turn.ts"
import { type Definition, namespaceOf } from "#runtime/registry/definition.ts"
import { Registry } from "#runtime/registry/service.ts"
import type { ClaimedEffect } from "#runtime/store/effects.ts"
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
const effectNamed = (registry: Registry["Service"], name: string, from: Definition | undefined, visible = true) => {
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

// The stored snapshot, read with the target's schema as it is now. Undefined when the schema refuses it, or throws.
const storedArgs = (schema: ToolArgs | null, text: string) =>
  schema === null
    ? Effect.succeed({ data: undefined })
    : Effect.tryPromise({ try: () => schema.safeParseAsync(JSON.parse(text)), catch: () => undefined }).pipe(
        Effect.map((parsed) => (parsed.success ? { data: parsed.data } : undefined)),
        Effect.orElseSucceed(() => undefined),
      )

// Rule 38: how one attempt ended, as the end of its warning. Undefined when the run stopped before the handler, which
// leaves the row for the settlement to release.
const attempt = Effect.fnUntraced(function* (row: ClaimedEffect, context: ToolContext) {
  const target = effectNamed(yield* Registry, row.target, undefined, false)
  if (target === undefined) return "is no longer defined."
  const [description, schema, handler] = target.value
  const args = yield* storedArgs(schema, row.args)
  if (args === undefined) return "has invalid stored arguments."
  if (context.execution.stopAtBoundary() || context.execution.signal.aborted) return undefined
  // The state's definition is the effect, so its lookups resolve in the effect's namespace.
  const tool: Loaded<FunctionTool> = {
    ...target.definition,
    value: { description, args: schema, execute: async (state, input) => handler(state, input) },
  }
  const callback = new Callback()
  const state = context.stateFor(tool, undefined, callback, undefined)
  const work = Effect.tryPromise({
    try: () =>
      context.execution.call(callback, `effect ${row.target}`, () =>
        schema === null ? handler(state) : handler(state, args.data),
      ),
    catch: () => "threw." as const,
  })
  const timeout = context.toolTimeout?.(row.target)
  const bounded =
    timeout === undefined ? work : callback.within(work, timeout, () => "timed out." as const, context.scope)
  return Result.match(yield* Effect.result(bounded), { onFailure: (ending) => ending, onSuccess: () => "returned" })
})

// Rules 37 and 38 and defect 14: a claimed row runs once as a direct tool on its own direct run. Every ending of the
// handler, and a target that is gone or a schema that refuses the stored arguments, consumes the row. The receipt
// carries this flow, so a stale run never consumes a replacement's claim.
export const effectExecution = (row: ClaimedEffect) =>
  directExecution({ name: row.target, args: {}, from: undefined, writeCall: undefined }, (context) =>
    Effect.gen(function* () {
      const ending = yield* attempt(row, context)
      if (ending === undefined) return
      yield* (yield* RunStore).effectReceipt(row.id, context.execution.flowId)
      if (ending !== "returned") yield* Effect.logWarning(`Effect ${row.target} ${ending}`)
    }),
  )
