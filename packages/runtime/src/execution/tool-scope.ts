import { Effect } from "effect"
import { executeHandoff } from "./handoff.ts"
import type { HookScope, HookSet } from "./hooks.ts"
import type { WriteContext } from "./messages.ts"
import type { ExecutionOptions, ThreadScope } from "./step.ts"
import { makeThreadState } from "./thread-state.ts"
import { scopeFor, type ToolContext, type ToolEnvironment } from "./tools.ts"

type Shared = Pick<
  ThreadScope,
  "thread" | "control" | "run" | "services" | "history" | "context" | "secrets" | "durableHistory" | "promptCallback"
>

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
  const hooks: HookScope = {
    deadlineNanos: nested?.deadlineNanos,
    execution: thread.run,
    set,
    stateFor: (hook, call) =>
      makeThreadState({
        ...thread,
        ...(call.cleanup && { promptCallback: undefined }),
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
    providerOverride: options.provider !== undefined,
    generation: thread.run.turns.generation,
    ...nested,
    secrets: thread.secrets,
    scope: yield* Effect.scope,
    toolTimeout: options.toolTimeout,
    turn,
    stateFor: (tool, entry, callback, writeCall, secrets = thread.secrets, callerMessage) =>
      makeThreadState({
        ...thread,
        secrets,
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
