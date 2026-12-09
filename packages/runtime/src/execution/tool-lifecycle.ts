import type { HookToolCall, Message, ToolResult } from "@standardagents/spec"
import { Context, Effect, Predicate } from "effect"
import type { StreamedCalls } from "#runtime/execution/call.ts"
import type { ScreenServices } from "#runtime/execution/chunk-redactor.ts"
import { loadThreadSecrets } from "#runtime/execution/env.ts"
import { countHooks, observeHooks, transformHooks } from "#runtime/execution/hooks.ts"
import type { Progress } from "#runtime/execution/hooks.ts"
import { LiveFrames, publishEvent } from "#runtime/execution/live.ts"
import { commitMessage } from "#runtime/execution/messages.ts"
import type { WriteContext } from "#runtime/execution/messages.ts"
import { argumentsOf } from "#runtime/execution/response.ts"
import type { ThreadScope, ToolScope } from "#runtime/execution/step.ts"
import {
  describe,
  notRun,
  ResultUnreadable,
  resultOf,
  storedResult,
  unstorableResult,
} from "#runtime/execution/tools.ts"
import type { PromptError, StoredResult, ToolCall, ToolOutcome } from "#runtime/execution/tools.ts"
import { isFunctionTool } from "#runtime/execution/turn.ts"
import type { PromptSideValue, SetupError } from "#runtime/execution/turn.ts"
import type { Registry } from "#runtime/registry/service.ts"
import type { Stores } from "#runtime/store/sqlite.ts"

export const hookCall = (call: { readonly id: string; readonly name: string }, args: string): HookToolCall => ({
  id: call.id,
  type: "function",
  function: { name: call.name, arguments: args },
})

// Client API design note rule 38 (Hooks sections 5.1 and 5.5): the tool lifecycle's events go to the thread's stream
// connections whenever it is watched, whatever hooks are installed.
const lifecycleEvent = (write: WriteContext, eventType: string, data: Record<string, unknown>, beforeStatus = false) =>
  publishEvent(write.threadId, write.secrets.values, eventType, data, beforeStatus)

// M5-11 fix round 1, finding 4: each call announces its end once, whichever path settles it first, its own completion,
// an abort that interrupts it, or a prompt deadline's cleanup.
const announced = new WeakSet<object>()

export const doneEvent = (
  write: WriteContext,
  call: Pick<ToolCall, "name" | "id">,
  status: string | null | undefined,
  beforeStatus = false,
) =>
  Effect.suspend(() => {
    if (announced.has(call)) {
      return Effect.void
    }
    announced.add(call)
    return lifecycleEvent(
      write,
      "tool_call_done",
      { id: call.id, name: call.name, status: status ?? null },
      beforeStatus,
    )
  })

export const callStarted = (
  write: WriteContext,
  call: Pick<ToolCall, "name" | "id" | "argumentsText">,
  progress?: string,
) =>
  Effect.andThen(
    lifecycleEvent(write, "tool_call_started", { id: call.id, name: call.name, progress: progress ?? null }),
    observeHooks(write.hooks, "tool_call_started", [hookCall(call, call.argumentsText), progress]),
  )

// Decision D3 and fix rule F1: a stream cannot fail on a hook. The refusal has already failed its position's owner.
const refusedIn =
  (context: Context.Context<ScreenServices>) => (effect: Effect.Effect<void, SetupError, ScreenServices>) =>
    effect.pipe(
      Effect.provideContext(context),
      Effect.catchTag("SetupError", () => Effect.void),
    )

// Hooks section 5. A call that started in a response the loop then discarded is done too, and never ran. Rule 38: a
// served run watches its calls stream for their events even with no tool hook.
export const streamedHooks = (
  write: WriteContext,
  turn: PromptSideValue,
  context: Context.Context<ScreenServices>,
): StreamedCalls | undefined => {
  const refused = refusedIn(context)
  return Context.get(context, LiveFrames).live ||
    countHooks(write.hooks, "tool_call_started") > 0 ||
    countHooks(write.hooks, "tool_call_done") > 0
    ? {
        progressArgument: (name) => {
          const tool = turn.tools.get(name)?.tool
          return isFunctionTool(tool) ? tool.value.progressArgument : undefined
        },
        started: (call, progress) => refused(callStarted(write, call, progress)),
        abandoned: (calls) =>
          refused(
            Effect.forEach(
              calls,
              (call) =>
                Effect.andThen(
                  doneEvent(write, call, "error"),
                  observeHooks(
                    write.hooks,
                    "tool_call_done",
                    [
                      hookCall(call, call.argumentsText),
                      {
                        status: "error",
                        error: "Spindle did not run this call, because the model response that held it failed.",
                      },
                    ],
                    { cleanup: true },
                  ),
                ),
              { concurrency: 1, discard: true },
            ),
          ),
      }
    : undefined
}

// A call that never ran is stored as the error Spindle wrote, whatever a hook returned for it.
const commitResult =
  (write: WriteContext, skipped: boolean) =>
  ({ message, pending }: StoredResult) =>
    commitMessage(write, message, {
      fields: ["content", "metadata", "attachments"],
      files: pending,
      keepErrorCode: !skipped,
      ...(skipped && {
        finish: (redacted: Message) => ({
          ...redacted,
          role: message.role,
          name: message.name ?? null,
          tool_call_id: message.tool_call_id ?? null,
          tool_status: "error" as const,
          content: message.content ?? null,
        }),
      }),
    })

// Hooks section 5: the branch the tool's own outcome picks, then before_store_tool_result, then the stored
// message, then tool_call_done with what was stored. A call an abort interrupts announces its end as an error.
export const completeCall = (
  { turn, write }: ToolScope,
  { run, record, observe }: ThreadScope,
  callerSeq: number,
  call: ToolCall,
  outcome: Effect.Effect<ToolOutcome | undefined, PromptError, Registry | Stores>,
  done?: Progress,
  deferInterrupt = true,
) =>
  Effect.gen(function* () {
    const { hooks } = write
    const result = run.stopAtBoundary() || run.turns.handoff ? undefined : yield* outcome
    const skipped = result === undefined
    const returned =
      result?.result ??
      (run.turns.handoff
        ? { status: "error" as const, error: "Spindle did not run this call because a handoff transferred the thread." }
        : notRun)
    const toolCall = hookCall(call, argumentsOf(call))
    const branched = skipped
      ? returned
      : yield* transformHooks(
          hooks,
          // The tool's own status picks the branch, even when its error data could not be kept.
          result.originalStatus === "success" ? "after_tool_call_success" : "after_tool_call_failure",
          [toolCall],
          returned,
        )
    const final = skipped ? returned : yield* transformHooks(hooks, "before_store_tool_result", [toolCall], branched)
    const read = (candidate: ToolResult) =>
      Effect.try({
        try: () => storedResult(turn, call, candidate),
        catch: (cause) => new ResultUnreadable({ message: `reading it threw: ${describe(cause)}` }),
      })
    // Review finding 1: a parent can rotate a transferred value while the call runs, so the result redacts the rows
    // the thread holds now, as well as every value the run learned before.
    yield* loadThreadSecrets(write.threadId, write.secrets)
    const commit = commitResult({ ...write, callerSeq }, skipped)
    // Runtime section 5.2: a failure between the tool's return and its stored result fails this one call. Rule 21:
    // commitMessage stores the result again without its new files when the store refuses one.
    const { message: stored } = yield* read(final).pipe(
      Effect.flatMap(commit),
      Effect.catchTag(["ValueNotJson", "ResultUnreadable"], (error) =>
        Effect.flatMap(read(unstorableResult(final, error.message)), commit),
      ),
    )
    yield* record("persist-results", `${call.id} ${stored.tool_status}`)
    yield* observe({ type: "message", message: stored })
    // Hooks section 5.5: the event goes out as the hook is invoked, and the hook sees the result as the store holds it,
    // after every hook and redaction.
    yield* doneEvent(write, call, stored.tool_status)
    yield* observeHooks(hooks, "tool_call_done", [toolCall, resultOf(stored)], {
      cleanup: true,
      ...(done && { progress: done }),
    })
    // Storing a result can turn a success into an error, and the stop tool outcome reports what was stored.
    return Predicate.isNullish(stored.tool_status) ? final : { ...final, status: stored.tool_status }
  }).pipe(Effect.onInterrupt(() => (deferInterrupt ? doneEvent(write, call, "error", true) : Effect.void)))
