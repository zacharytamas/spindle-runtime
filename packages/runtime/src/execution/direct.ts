import type { ToolResult } from "@standardagents/spec"
import { Effect } from "effect"
import { chainWaiters } from "#runtime/execution/blocking.ts"
import type { End, Execution } from "#runtime/execution/Execution.ts"
import { loadThreadSecrets, newSecrets } from "#runtime/execution/env.ts"
import { makeHistory } from "#runtime/execution/history.ts"
import { agentHooks } from "#runtime/execution/hooks.ts"
import { handoffEntryEnv, prepareSides } from "#runtime/execution/prepare-sides.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import { CLOSING } from "#runtime/execution/run-status.ts"
import type { ExecutionOptions, RunOutcome } from "#runtime/execution/step.ts"
import type { DirectCall, ThreadControl } from "#runtime/execution/thread-state.ts"
import { makeToolScope } from "#runtime/execution/tool-scope.ts"
import { failed, invokeTool, notRun, preparing } from "#runtime/execution/tools.ts"
import { loadAgent, SetupError } from "#runtime/execution/turn.ts"
import type { Registry } from "#runtime/registry/Registry.ts"
import { FlowEnded } from "#runtime/store/model.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

export function directExecution(call: DirectCall) {
  let result: ToolResult = notRun
  let entered = false
  const { crossing } = call
  const prepare = (threadId: string, run: Execution, control: ThreadControl, options: ExecutionOptions) => {
    // Fix round 1, S3: set before the initialization that wraps this work, which borrows no chain but has these waiters.
    // Fix round 2, T3: they include every flow that waits on the caller, so a call an initializer makes keeps them.
    run.callers = [...new Set(chainWaiters(call.chain ?? []))]
    // Fix round 2, T7: the inherited deadline covers everything from the end of initialization to tool entry. No user
    // callback runs here, so an expiry ends the call and releases the claim, even while a store read is suspended.
    const setup = Effect.gen(function* () {
      const thread = yield* (yield* ThreadStore).getThread(threadId)
      if (thread.terminated !== null || thread.status.state !== "running")
        return yield* new FlowEnded({
          threadId,
          flowId: run.flowId,
          why: thread.terminated !== null ? "terminated" : "superseded",
        })
      const agent = yield* loadAgent(thread.agentId, true)
      run.directSide = agent.value.sideA.human ? "b" : "a"
      const services = yield* Effect.context<Registry | Stores>()
      const known = newSecrets(run.secrets)
      yield* learnRegistrySecrets(known)
      const secrets = yield* loadThreadSecrets(threadId, known, {
        kind: "flow",
        flowId: run.flowId,
      })
      const base = {
        thread,
        control,
        run,
        services,
        history: makeHistory(threadId),
        context: run.context,
        secrets,
        chain: call.chain,
      }
      yield* Effect.ignore(
        Effect.flatMap(
          Effect.orElseSucceed(handoffEntryEnv(thread, thread.agentId), () => undefined),
          (env) => prepareSides(agent, base.secrets, env),
        ),
      )
      const { toolContext } = yield* makeToolScope(base, { kind: "agent", agent }, yield* agentHooks(agent), options)
      run.startServed()
      run.declare(secrets.names)
      return { agent, toolContext }
    })
    const advance = Effect.gen(function* () {
      const prepared = yield* preparing(call, call.name, setup).pipe(
        Effect.catchTag("PreparationTimedOut", (late) =>
          Effect.sync(() => {
            result = failed(late.message)
          }),
        ),
      )
      if (prepared === undefined) return { status: "idle" as const, reason: "direct_tool" }
      const { agent, toolContext } = prepared
      // Design note rules C15, C24, and C32: a crossing's tool resolves in the agent its claim fixed, and the writer's
      // tool's uses list limits it. Its arguments are checked at each disclosure (rule C36).
      result = yield* invokeTool(
        { ...toolContext, deadlineNanos: call.deadlineNanos, disclose: crossing?.disclose },
        crossing ? agent : call.from,
        crossing?.caller,
        call.name,
        call.args,
        () => {
          entered = true
        },
        call.writeCall,
      )
      // Rule C37: a crossing's result crosses back after the tool returns and before the run settles.
      if (crossing) result = yield* crossing.returned(result, run.flowId)
      return run.stopAtBoundary() ?? { status: "idle" as const, reason: "direct_tool" }
    })
    const report = (end: End) =>
      Effect.succeed({
        threadId,
        flowId: run.flowId,
        steps: 0,
        trace: [],
        modelCalls: [],
        handlerCalls: [],
        ...end,
      })
    return Effect.succeed({ advance, report, stepCap: Infinity })
  }
  const finish = (run: Execution, outcome: RunOutcome) => {
    if (outcome.reason === "execution_lost") return Effect.succeed(failed(CLOSING.lost))
    if (outcome.status === "failed")
      return Effect.fail(new SetupError({ message: outcome.error?.message ?? outcome.reason }))
    if (run.displaced === "terminated") return Effect.succeed(failed(CLOSING.terminated))
    if (run.signal.aborted) return Effect.succeed(entered ? failed(CLOSING.aborted) : notRun)
    // Rules C36 and C37: a refusal after the claim fails the call as it would before, and the run settles idle.
    const refusal = crossing?.refusal()
    if (refusal) return Effect.fail(refusal)
    if (!entered && run.stopAtBoundary()) return Effect.succeed(notRun)
    return Effect.succeed(result)
  }
  return { prepare, finish }
}
