import { Deferred, Effect } from "effect"
import type { Callback } from "#runtime/execution/callback.ts"
import { sleepUntil } from "#runtime/execution/deadline.ts"
import { executeHandoff } from "#runtime/execution/handoff.ts"
import type { HookScope, HookSet } from "#runtime/execution/hooks.ts"
import type { WriteContext } from "#runtime/execution/messages.ts"
import type { ExecutionOptions, ThreadScope } from "#runtime/execution/step.ts"
import { subagentTools } from "#runtime/execution/subagents.ts"
import { makeThreadState } from "#runtime/execution/thread-state.ts"
import { scopeFor } from "#runtime/execution/tools.ts"
import type { ToolContext, ToolEnvironment } from "#runtime/execution/tools.ts"
import type { SetupError } from "#runtime/execution/turn.ts"
import type { Chain } from "#runtime/store/model.ts"

// A direct run at rest carries its caller's chain, and so does every state and hook inside it (design note rule 27).
type Shared = Pick<
  ThreadScope,
  | "thread"
  | "control"
  | "run"
  | "services"
  | "history"
  | "context"
  | "secrets"
  | "durableHistory"
  | "promptCallback"
  | "refused"
> & { readonly chain?: Chain | undefined }

// Fix rule F1: what a refused composition fails. A nested prompt ends itself (decision D7), and any other scope fails its
// run.
const ownerOf = (thread: Shared) => (error: SetupError) =>
  thread.refused ? Deferred.doneUnsafe(thread.refused, Effect.fail(error)) : thread.run.failPrompt(error)

// A hook and the tools it invokes share their environment and flow, but each callback owns its own lifetime.
export const makeToolScope = Effect.fnUntraced(function* <T extends ToolEnvironment>(
  thread: Shared,
  turn: T,
  set: HookSet,
  options: ExecutionOptions,
  nested?: Pick<ToolContext, "runPrompt" | "deadlineNanos" | "promptPath">,
  parent?: WriteContext["parent"],
) {
  const scope = scopeFor(turn, undefined)
  const executionScope = yield* Effect.scope
  const { generation } = thread.run.turns
  const hooks: HookScope = {
    deadlineNanos: nested?.deadlineNanos,
    execution: thread.run,
    ...(thread.promptCallback && {
      onInterrupt: (call: Callback) =>
        Effect.gen(function* () {
          if (!generation.retired.isOpen() || call.finished || call.deadlineNanos === undefined) {
            return
          }
          // M4-3b fix round 3: the cleanup hook's deadline, read on the monotonic clock, not an early platform alarm.
          const expire = Effect.sync(() => {
            if (!thread.run.signal.aborted) {
              call.expire()
            }
          })
          yield* Effect.andThen(sleepUntil(call.deadlineNanos), expire).pipe(
            Effect.forkIn(executionScope, { startImmediately: true }),
          )
        }),
    }),
    refuse: ownerOf(thread),
    set,
    stateFor: (hook, call, chain) =>
      makeThreadState({
        ...thread,
        ...(call.cleanup && { promptCallback: undefined }),
        ...(chain && { chain: [...(thread.chain ?? []), ...chain] }),
        execution,
        hooks,
        scope,
        from: hook.definition,
        call,
      }),
  }
  const toolContext: ToolContext<T> = {
    execution: thread.run,
    thread: thread.thread,
    handoff: executeHandoff,
    subagents: subagentTools,
    providerOverride: options.provider !== undefined,
    responseFormat: options.responseFormat,
    generation,
    ...nested,
    secrets: thread.secrets,
    scope: executionScope,
    toolTimeout: options.toolTimeout,
    turn,
    hooks,
    chain: thread.chain,
    control: thread.control,
    stateFor: (tool, entry, callback, writeCall, secrets, callerMessage) =>
      makeThreadState({
        ...thread,
        secrets: secrets ?? thread.secrets,
        execution: { ...execution, toolContext: { ...toolContext, callerMessage } },
        hooks,
        scope: scopeFor(turn, entry),
        from: tool,
        caller: tool,
        callback,
        writeCall,
      }),
  }
  const execution = {
    parent,
    durableHistory: thread.durableHistory,
    history: thread.history,
    run: thread.run,
    toolContext,
  }
  return { hooks, toolContext }
})
