import type { ToolArgs } from "@standardagents/spec"
import { Effect, Result } from "effect"
import { Callback } from "#runtime/execution/callback.ts"
import { directExecution } from "#runtime/execution/direct.ts"
import { effectNamed } from "#runtime/execution/effect-schedule.ts"
import { redactor } from "#runtime/execution/redact.ts"
import type { ToolContext } from "#runtime/execution/tools.ts"
import type { FunctionTool, Loaded } from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/service.ts"
import type { ClaimedEffect } from "#runtime/store/effects.ts"
import { RunStore } from "#runtime/store/RunStore.ts"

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
  const target = effectNamed(yield* Registry, row.target, { type: "global" }, false)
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
      // Fix round 1, F8: the name is redacted with what the run classifies when it warns.
      const redact = redactor(context.secrets.values)
      if (ending !== "returned") yield* Effect.logWarning(redact(`Effect ${row.target} ${ending}`))
    }),
  )
