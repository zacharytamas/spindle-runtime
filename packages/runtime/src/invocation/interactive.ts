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
import type { Asked, QuestionBinding } from "#runtime/store/invocation-rounds.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ProjectBinding } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

export interface TurnHost extends SessionHost, InvocationHost {
  readonly ttl: Duration.Duration
}

interface InteractiveHost extends TurnHost {
  readonly alias: string
}

export type InteractiveResult =
  | { readonly ok: true; readonly response: InteractiveResponse }
  | ReturnType<typeof failure>

type Target = Effect.Success<ReturnType<typeof interactiveTarget>>

type Session = Pick<Effect.Success<ReturnType<typeof createSessionStore>>, "recheck" | "issue">

export const currentTarget = Effect.fnUntraced(function* (
  host: TurnHost,
  session: Session,
  id: string,
  binding: QuestionBinding,
) {
  const checked = yield* Effect.result(Effect.flatMap(session.recheck(host), interactiveTarget))
  if (Result.isFailure(checked)) {
    return undefined
  }
  const target = checked.success
  const { agentId } = yield* (yield* ThreadStore).getThread(id)
  if (
    target.binding.stopTool !== binding.stopTool ||
    target.binding.stopToolResponseProperty !== binding.stopToolResponseProperty ||
    resolveLoaded(yield* Registry, "agent", agentId, undefined) !== target.agent
  ) {
    return undefined
  }
  return target
})

type Settled = Exclude<Effect.Success<ReturnType<typeof settleRoot>>, { readonly ok: false }>

interface Turn {
  readonly result: InteractiveResult
  readonly next?: Asked
}

export const respond = Effect.fnUntraced(function* (
  host: TurnHost,
  session: Session,
  expected: Target,
  settled: Settled,
) {
  const end = (result: InteractiveResult): Turn => ({ result })
  const current = yield* currentTarget(host, session, settled.id, expected.binding)
  if (
    current?.agent !== expected.agent ||
    current.questionTool !== expected.questionTool ||
    (yield* (yield* RunStore).hasHolder(settled.holderId))
  ) {
    return end(failure("failed"))
  }

  const { reason, answer, stopTool, secrets } = settled
  if (reason === "state_stop_session" && answer && "session" in answer) {
    const result = decodeCompletion(answer.session)
    if (!result) {
      return end(failure("no_result"))
    }
    const screened = screenJson(result, yield* secrets)
    const response = screened && decodeResponse({ status: "completed", result: screened })
    return end(response ? { ok: true, response } : failure("failed"))
  }
  if (reason !== "stop_tool") {
    return end(failure("no_result"))
  }
  const question = decodeQuestion(stopTool)
  if (!question) {
    return end(failure("no_result"))
  }
  if (settled.due !== "b" || stopTool?.tool !== expected.questionTool.name) {
    return end(failure("failed"))
  }
  const screened = screenJson(question, yield* secrets)
  const { round, token } = session.issue()
  const response = screened && decodeResponse({ status: "needs_input", continuation: token, ...screened })
  if (response?.status !== "needs_input") {
    return end(failure("failed"))
  }
  const next = { id: round, questionIds: response.questions.map(({ id }) => id) }
  return { result: { ok: true as const, response }, next }
})

const begin = Effect.fnUntraced(function* (host: InteractiveHost, tool: ToolRegistration, payload: Payload) {
  const checked = yield* Effect.result(interactiveTarget(tool))
  if (Result.isFailure(checked)) {
    return invalidConfig(checked.failure)
  }
  const opened = yield* Effect.result(createSessionStore(host, host.alias, tool))
  if (Result.isFailure(opened)) {
    return failure(opened.failure._tag === "SessionRefused" ? "invalid_config" : "failed")
  }
  const session = opened.success
  return yield* Effect.gen(function* () {
    yield* (yield* ProjectBinding).bind
    const settled = yield* settleRoot({ host: { ...host, tool }, payload })
    if ("ok" in settled) {
      return settled
    }
    const { result, next } = yield* respond(host, session, checked.success, settled)
    if (next) {
      yield* session.rounds.start(settled.id, checked.success.binding, next, host.ttl)
    }
    return result
  }).pipe(Effect.provide(session.stores))
})

export const startInteractive = (
  host: InteractiveHost,
  input: unknown,
): Effect.Effect<InteractiveResult, never, FileSystem.FileSystem | Path.Path> =>
  runInvocation(host, host.tools.get(host.alias), input, (payload, tool) => Effect.scoped(begin(host, tool, payload)))
