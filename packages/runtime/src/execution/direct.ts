import type { ToolResult } from "@standardagents/spec"
import { Effect } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { pastSpan, SpanDeadline } from "#runtime/execution/abort-link.ts"
import { chainWaiters } from "#runtime/execution/blocking.ts"
import { spanned } from "#runtime/execution/call-context.ts"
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
import { failed, invokeTool, notRun, type ToolContext } from "#runtime/execution/tools.ts"
import { loadAgent, SetupError } from "#runtime/execution/turn.ts"
import type { Registry } from "#runtime/registry/service.ts"
import { FlowEnded } from "#runtime/store/model.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

// The direct run's setup: its thread must still be running under this flow, and its agent's sides and tool scope are
// prepared with the run's one secret set.
const directSetup = (
  threadId: string,
  run: Execution,
  control: ThreadControl,
  options: ExecutionOptions,
  chain: DirectCall["chain"],
) =>
  Effect.gen(function* () {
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
      chain,
    }
    yield* Effect.ignore(
      Effect.flatMap(
        Effect.orElseSucceed(handoffEntryEnv(thread, thread.agentId), () => undefined),
        (env) => prepareSides(agent, base.secrets, env),
      ),
    )
    yield* pastSpan
    const { toolContext } = yield* makeToolScope(base, { kind: "agent", agent }, yield* agentHooks(agent), options)
    run.startServed()
    run.declare(secrets.names)
    return { agent, toolContext }
  })

// Server rule 37: an effect variant dispatches a claimed effect in place of the call's tool, and settles with the reason
// effect.
type EffectAttempt = (context: ToolContext) => Effect.Effect<void, SqlError, Registry | Stores>

export function directExecution(call: DirectCall, effect?: EffectAttempt) {
  const idle = { status: "idle" as const, reason: effect ? "effect" : "direct_tool" }
  let result: ToolResult = notRun
  let entered = false
  const { crossing } = call
  const prepare = (threadId: string, run: Execution, control: ThreadControl, options: ExecutionOptions) => {
    // Fix round 1, S3: set before the initialization that wraps this work, which borrows no chain but has these waiters.
    // Fix round 2, T3: they include every flow that waits on the caller, so a call an initializer makes keeps them.
    run.callers = [...new Set(chainWaiters(call.chain ?? []))]
    // Rule C42: the producer owns its caller's deadline as one span. Initialization, which wraps this work, is the one
    // pause. Setup runs no callback the runtime can wait for, so an expiry ends the call and releases the claim, even
    // while a store read is suspended. A Zod default factory runs in setup, inside the span, when prepareSides converts a
    // schema, so the clock is read again after it returns (follow-up item 9).
    const deadline = call.deadlineNanos
    const setup = directSetup(threadId, run, control, options, call.chain)
    const timedOut = () =>
      Effect.sync(() => {
        result = failed(`Tool ${call.name} timed out at its inherited deadline`)
      })
    const advance = Effect.gen(function* () {
      const prepared = yield* Effect.andThen(pastSpan, spanned(deadline, setup)).pipe(
        Effect.provideService(SpanDeadline, deadline),
        Effect.catchTag("HandleExpired", timedOut),
      )
      if (prepared === undefined) return idle
      const { agent, toolContext } = prepared
      if (effect) {
        yield* effect(toolContext)
        return run.stopAtBoundary() ?? idle
      }
      // Design note rules C15, C24, and C32: a crossing's tool resolves in the agent its claim fixed, and the writer's
      // tool's uses list limits it. A commit that stores its arguments checks them with the call (rules C40 and C41).
      const invoked = invokeTool(
        { ...toolContext, deadlineNanos: call.deadlineNanos, crossing },
        crossing ? agent : call.from,
        crossing?.caller,
        call.name,
        call.args,
        () => {
          entered = true
        },
        call.writeCall,
      )
      // Rule C42 and fix round 1, B9: a crossing's producer also ends at the deadline across the tool's waits of the
      // runtime, such as a lifecycle tool's reads. A user callback's registration keeps the claim until it settles or
      // reaches its own limit.
      if (!crossing) result = yield* invoked
      else {
        const settled = yield* spanned(deadline, invoked).pipe(Effect.catchTag("HandleExpired", timedOut))
        if (settled === undefined) return idle
        result = settled
      }
      // Rule C37: a crossing's result crosses back after the tool returns and before the run settles.
      if (crossing) result = yield* crossing.returned(result, run.flowId)
      return run.stopAtBoundary() ?? idle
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
    return Effect.succeed({ advance, report, stepCap: Infinity, deadline })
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
