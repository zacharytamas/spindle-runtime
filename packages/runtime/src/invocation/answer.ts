import { Effect, Exit, Result } from "effect"
import type { FileSystem, Path } from "effect"
import { processId } from "#platform"
import { decodeAnswers, normalizeAnswers } from "#runtime/invocation/interactive-result.ts"
import { currentTarget, respond } from "#runtime/invocation/interactive.ts"
import type { InteractiveResult, TurnHost } from "#runtime/invocation/interactive.ts"
import { withinDeadline, settleRoot, withRegistry } from "#runtime/invocation/invoke.ts"
import { failure } from "#runtime/invocation/result.ts"
import { openSessionStore } from "#runtime/invocation/session-store.ts"
import { RoundRefused } from "#runtime/store/invocation-rounds.ts"
import type { Round } from "#runtime/store/invocation-rounds.ts"

type Session = Effect.Success<ReturnType<typeof openSessionStore>>

const BATCH = "Expected a continuation and one nonblank answer for each current question."

const refusal = (error: RoundRefused) => failure("invalid_input", error.message)
const conflict = new RoundRefused({ reason: "conflict" })

const deliver = Effect.fnUntraced(function* (
  host: TurnHost,
  session: Session,
  round: Extract<Round, { state: "waiting" }>,
  message: string,
) {
  const target = yield* currentTarget(host, session, round.root, round.binding)
  if (!target) {
    return failure("invalid_config")
  }
  const owner = { worker: crypto.randomUUID(), pid: processId }
  const admitIf = session.rounds.accept(round.id, message, owner)
  const exit = yield* Effect.exit(
    settleRoot({ root: round.root, message, admitIf }).pipe(
      Effect.catchTag("QueueRefused", () => Effect.succeed(refusal(conflict))),
    ),
  )
  const current = yield* session.rounds.get(round.id).pipe(Effect.catchTag("RoundRefused", Effect.succeed))
  if (current instanceof RoundRefused) {
    return current.reason === "expired" ? refusal(current) : failure("failed")
  }
  if (current.state === "waiting") {
    if (!(yield* currentTarget(host, session, current.root, current.binding))) {
      return failure("invalid_config")
    }
    return Exit.isSuccess(exit) && "ok" in exit.value ? exit.value : failure("failed")
  }
  if (current.owner.worker !== owner.worker) {
    return refusal(conflict)
  }
  if (Exit.isFailure(exit)) {
    return failure("failed")
  }
  const settled = exit.value
  const { result, next } = "ok" in settled ? { result: settled } : yield* respond(host, session, target, settled)
  yield* session.rounds.publish(round.id, {
    owner,
    response: JSON.stringify(result),
    ttl: host.ttl,
    ...(next && { next }),
  })
  return result
})

export const answerInteractive = (
  host: TurnHost,
  input: unknown,
): Effect.Effect<InteractiveResult, never, FileSystem.FileSystem | Path.Path> => {
  const snapshot = host.signal?.aborted ? undefined : decodeAnswers(input)
  return withinDeadline(
    host,
    Effect.gen(function* () {
      if (!snapshot) {
        return failure("invalid_input", BATCH)
      }
      const opened = yield* Effect.result(openSessionStore(host, snapshot.continuation))
      if (Result.isFailure(opened)) {
        const error = opened.failure
        if (error._tag !== "SessionRefused") {
          return failure("failed")
        }
        return failure(error.reason === "invalid_token" ? "invalid_input" : "invalid_config", error.message)
      }
      const session = opened.success
      const round = yield* session.rounds.get(session.round).pipe(Effect.catchTag("RoundRefused", Effect.succeed))
      if (round instanceof RoundRefused) {
        return refusal(round)
      }
      if (round.state !== "waiting") {
        return refusal(conflict)
      }
      const ordered = normalizeAnswers(round.questionIds, snapshot.answers)
      if (!ordered) {
        return failure("invalid_input", BATCH)
      }
      const message = JSON.stringify({ answers: ordered })
      return yield* withRegistry(host, deliver(host, session, round, message).pipe(Effect.provide(session.stores)))
    }).pipe(
      Effect.scoped,
      Effect.catchCause(() => Effect.succeed(failure("failed"))),
    ),
  )
}
