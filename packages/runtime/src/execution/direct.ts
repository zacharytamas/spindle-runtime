import type { ToolResult } from "@standardagents/spec"
import { Effect } from "effect"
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
import { failed, invokeTool, notRun } from "#runtime/execution/tools.ts"
import { loadAgent, SetupError } from "#runtime/execution/turn.ts"
import type { Registry } from "#runtime/registry/Registry.ts"
import { FlowEnded } from "#runtime/store/model.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

export function directExecution(call: DirectCall) {
  let result: ToolResult = notRun
  let entered = false
  const prepare = (threadId: string, run: Execution, control: ThreadControl, options: ExecutionOptions) => {
    const advance = Effect.gen(function* () {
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
      const known = newSecrets(call.secrets?.values ?? options.secrets)
      yield* learnRegistrySecrets(known)
      const secrets = yield* loadThreadSecrets(threadId, known, {
        kind: "flow",
        flowId: run.flowId,
      })
      if (call.secrets && options.secrets) for (const value of options.secrets) secrets.values.add(value)
      const syncSecrets =
        call.secrets && options.secrets && call.secrets.values !== options.secrets
          ? Effect.sync(() => {
              for (const value of secrets.values) options.secrets?.add(value)
            })
          : Effect.void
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
      return yield* Effect.gen(function* () {
        yield* Effect.ignore(
          Effect.flatMap(
            Effect.orElseSucceed(handoffEntryEnv(thread, thread.agentId), () => undefined),
            (env) => prepareSides(agent, base.secrets, env),
          ),
        )
        const { toolContext } = yield* makeToolScope(base, { kind: "agent", agent }, yield* agentHooks(agent), options)
        result = yield* invokeTool(
          { ...toolContext, deadlineNanos: call.deadlineNanos },
          call.from,
          undefined,
          call.name,
          call.args,
          () => {
            entered = true
          },
          call.writeCall,
        )
        return run.stopAtBoundary() ?? { status: "idle" as const, reason: "direct_tool" }
      }).pipe(Effect.ensuring(syncSecrets))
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
    if (!entered && run.stopAtBoundary()) return Effect.succeed(notRun)
    return Effect.succeed(result)
  }
  return { prepare, finish }
}
