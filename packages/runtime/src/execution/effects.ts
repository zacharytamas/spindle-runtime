import type { ToolArgs } from "@standardagents/spec"
import { Effect, Result } from "effect"
import { Callback } from "#runtime/execution/callback.ts"
import { directExecution } from "#runtime/execution/direct.ts"
import { effectNamed } from "#runtime/execution/effect-schedule.ts"
import type { ToolContext } from "#runtime/execution/tools.ts"
import type { FunctionTool, Loaded } from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/service.ts"
import type { ClaimedEffect } from "#runtime/store/effects.ts"
import { RunStore } from "#runtime/store/RunStore.ts"

// The run's own wait on user code, which the effect's timeout bounds from the callback's deadline when one is set.
const bounded = <A, E>(context: ToolContext, row: ClaimedEffect, callback: Callback, work: Effect.Effect<A, E>) => {
  const timeout = context.toolTimeout?.(row.target)
  return timeout === undefined ? work : callback.within(work, timeout, () => "timed out." as const, context.scope)
}

// The stored snapshot, read with the target's schema as it is now. A refusal or a throw is invalid stored arguments.
const storedArgs = (context: ToolContext, row: ClaimedEffect, schema: ToolArgs, validator: Callback) =>
  Effect.tryPromise({
    try: () =>
      context.execution.call(validator, `effect ${row.target}`, () => schema.safeParseAsync(JSON.parse(row.args))),
    catch: () => "has invalid stored arguments." as const,
  }).pipe(
    Effect.flatMap((parsed) =>
      parsed.success ? Effect.succeed(parsed.data) : Effect.fail("has invalid stored arguments." as const)
    )
  )

// Rule 38: how one attempt ended, as the end of its warning. Undefined when the run stopped before the handler, which
// leaves the row for the settlement to release. Fix round 1, F10: validation and the handler share one deadline, as a
// tool's do, so a validator that outlasts the timeout ends the attempt and the handler never starts.
const attempt = Effect.fnUntraced(function* attempt(row: ClaimedEffect, context: ToolContext) {
  const target = effectNamed(yield* Registry, row.target, { type: "global" }, false)
  if (target === undefined) {
    return "is no longer defined."
  }
  const [description, schema, handler] = target.value
  const validator = new Callback()
  const args =
    schema === null
      ? undefined
      : yield* Effect.result(bounded(context, row, validator, storedArgs(context, row, schema, validator)))
  if (args !== undefined && Result.isFailure(args)) {
    return args.failure
  }
  if (context.execution.stopAtBoundary() || context.execution.signal.aborted) {
    return undefined
  }
  // The state's definition is the effect, so its lookups resolve in the effect's namespace.
  const tool: Loaded<FunctionTool> = {
    ...target.definition,
    value: { description, args: schema, execute: async (state, input) => handler(state, input) },
  }
  const callback = new Callback(validator.deadlineNanos)
  const state = context.stateFor(tool, undefined, callback, undefined)
  const work = Effect.tryPromise({
    try: () =>
      context.execution.call(callback, `effect ${row.target}`, () =>
        args === undefined ? handler(state) : handler(state, args.success)
      ),
    catch: () => "threw." as const,
  })
  const ended = yield* Effect.result(bounded(context, row, callback, work))
  return Result.isFailure(ended) ? ended.failure : "returned"
})

// Rules 37 and 38 and defect 14: a claimed row runs once as a direct tool on its own direct run. Every ending of the
// handler, and a target that is gone or a schema that refuses the stored arguments, consumes the row. The receipt
// carries this flow, so a stale run never consumes a replacement's claim.
export const effectExecution = (row: ClaimedEffect) =>
  directExecution({ name: row.target, args: {}, from: undefined, writeCall: undefined }, (context) =>
    Effect.gen(function* effectExecution() {
      const ending = yield* attempt(row, context)
      if (ending === undefined) {
        return
      }
      const warning = ending === "returned" ? undefined : `Effect ${row.target} ${ending}`
      const { thread, execution, secrets } = context
      // Fix round 2, F8: the receipt redacts the warning with what the run and its thread classify when it commits.
      const receipt = yield* (yield* RunStore).effectReceipt(thread.id, row.id, execution.flowId, secrets, warning)
      if (receipt !== undefined) {
        yield* (receipt.stale ? Effect.logInfo : Effect.logWarning)(receipt.text)
      }
    })
  )
