import { Effect, Result } from "effect"
import type { Duration, FileSystem, Path } from "effect"
import { screenJson } from "#runtime/execution/redact.ts"
import { resolveLoaded } from "#runtime/execution/turn.ts"
import { decodeCompletion, decodeQuestion, decodeResponse } from "#runtime/invocation/interactive-result.ts"
import type { InteractiveResponse } from "#runtime/invocation/interactive-result.ts"
import { runInvocation, settleRoot } from "#runtime/invocation/invoke.ts"
import type { InvocationHost, Payload } from "#runtime/invocation/invoke.ts"
import { failure, invalidConfig } from "#runtime/invocation/result.ts"
import { createSessionStore } from "#runtime/invocation/session-store.ts"
import type { SessionHost } from "#runtime/invocation/session-store.ts"
import { interactiveTarget } from "#runtime/invocation/target.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { Registry } from "#runtime/registry/service.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ProjectBinding } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

interface InteractiveHost extends SessionHost, InvocationHost {
  readonly alias: string
  readonly ttl: Duration.Duration
}

type InteractiveResult = { readonly ok: true; readonly response: InteractiveResponse } | ReturnType<typeof failure>

const stillRegistered = Effect.fnUntraced(function* (
  tool: ToolRegistration,
  expected: Effect.Success<ReturnType<typeof interactiveTarget>>,
  id: string,
) {
  const { agent, questionTool, binding } = yield* interactiveTarget(tool)
  const { agentId } = yield* (yield* ThreadStore).getThread(id)
  return (
    agent === expected.agent &&
    questionTool === expected.questionTool &&
    binding.stopTool === expected.binding.stopTool &&
    binding.stopToolResponseProperty === expected.binding.stopToolResponseProperty &&
    resolveLoaded(yield* Registry, "agent", agentId, undefined) === agent
  )
})

const begin = Effect.fnUntraced(function* (host: InteractiveHost, tool: ToolRegistration, payload: Payload) {
  const checked = yield* Effect.result(interactiveTarget(tool))
  if (Result.isFailure(checked)) {
    return invalidConfig(checked.failure)
  }
  const { questionTool, binding } = checked.success
  const opened = yield* Effect.result(createSessionStore(host, host.alias, tool))
  if (Result.isFailure(opened)) {
    return failure(opened.failure._tag === "SessionRefused" ? "invalid_config" : "failed")
  }
  const session = opened.success
  return yield* Effect.gen(function* () {
    yield* (yield* ProjectBinding).bind
    const settled = yield* settleRoot({ ...host, tool }, payload)
    if ("ok" in settled) {
      return settled
    }
    yield* session.recheck(host)
    if (yield* (yield* RunStore).hasHolder(settled.holderId)) {
      return failure("failed")
    }
    if (!(yield* stillRegistered(tool, checked.success, settled.id))) {
      return failure("failed")
    }

    const { reason, answer, stopTool, secrets } = settled
    if (reason === "state_stop_session" && answer && "session" in answer) {
      const result = decodeCompletion(answer.session)
      if (!result) {
        return failure("no_result")
      }
      const screened = screenJson(result, yield* secrets)
      const response = screened && decodeResponse({ status: "completed", result: screened })
      return response ? { ok: true as const, response } : failure("failed")
    }
    if (reason !== "stop_tool") {
      return failure("no_result")
    }
    const question = decodeQuestion(stopTool)
    if (!question) {
      return failure("no_result")
    }
    if (settled.due !== "b" || stopTool?.tool !== questionTool.name) {
      return failure("failed")
    }
    const screened = screenJson(question, yield* secrets)
    const { round, token } = session.issue()
    const response = screened && decodeResponse({ status: "needs_input", continuation: token, ...screened })
    if (response?.status !== "needs_input") {
      return failure("failed")
    }
    const questionIds = response.questions.map(({ id }) => id)
    yield* session.rounds.start(settled.id, binding, { id: round, questionIds }, host.ttl)
    return { ok: true as const, response }
  }).pipe(Effect.provide(session.stores))
})

export const startInteractive = (
  host: InteractiveHost,
  input: unknown,
): Effect.Effect<InteractiveResult, never, FileSystem.FileSystem | Path.Path> =>
  runInvocation(host, host.tools.get(host.alias), input, (payload, tool) => Effect.scoped(begin(host, tool, payload)))
