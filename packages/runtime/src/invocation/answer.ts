import { Effect, Exit, Result } from "effect"
import type { FileSystem, Path } from "effect"
import { processAlive, processId, processStarted } from "#platform"
import { currentSecrets } from "#runtime/execution/current-secrets.ts"
import {
  decodeAnswers,
  decodeReceipt,
  normalizeAnswers,
  retryFailure,
  screenResponse,
} from "#runtime/invocation/interactive-result.ts"
import type { InteractiveResult } from "#runtime/invocation/interactive-result.ts"
import { currentTarget, respond } from "#runtime/invocation/interactive.ts"
import type { TurnHost } from "#runtime/invocation/interactive.ts"
import { withinDeadline, settleRoot, withRegistry } from "#runtime/invocation/invoke.ts"
import { failure } from "#runtime/invocation/result.ts"
import { openSessionStore } from "#runtime/invocation/session-store.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { RoundRefused } from "#runtime/store/invocation-rounds.ts"
import type { Owner, Round } from "#runtime/store/invocation-rounds.ts"

type Session = Effect.Success<ReturnType<typeof openSessionStore>>
type Waiting = Extract<Round, { readonly state: "waiting" }>

const BATCH = "Expected a continuation and one nonblank answer for each current question."

const refusal = (error: RoundRefused) =>
  error.reason === "expired" || error.reason === "conflict"
    ? retryFailure(error.reason)
    : failure("invalid_input", error.message)

const publishingWorkers = new Set<string>()

// A live process that started at another time than the owner did has only inherited its PID.
const canStillPublish = ({ worker, pid, started }: Owner) =>
  pid === processId
    ? Effect.succeed(publishingWorkers.has(worker))
    : Effect.map(processAlive(pid), (alive) => {
        const current = alive && started !== null ? processStarted(pid) : null
        return alive && (current === null || current === started)
      })

const publisher = (session: Session, host: TurnHost) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const worker = crypto.randomUUID()
      publishingWorkers.add(worker)
      return { worker, pid: processId, started: processStarted(processId) }
    }),
    (owner, exit) => {
      publishingWorkers.delete(owner.worker)
      return Exit.isFailure(exit) ? Effect.ignore(session.rounds.markLost(session.round, owner, host.ttl)) : Effect.void
    },
  )

const recover = Effect.fnUntraced(
  function* (host: TurnHost, session: Session, round: Exclude<Round, Waiting>, message: string) {
    if (!(yield* currentTarget(host, session, round.root, round.binding))) {
      return failure("invalid_config")
    }
    if (round.state === "accepted" && round.expiresAt === null && !(yield* canStillPublish(round.owner))) {
      yield* session.rounds.markLost(round.id, round.owner, host.ttl)
    }
    const current = yield* session.rounds.get(round.id)
    if (current.state === "waiting") {
      return failure("failed")
    }
    if (current.answers !== message) {
      return retryFailure("already_answered")
    }
    if (current.state === "accepted") {
      return retryFailure(current.expiresAt === null ? "in_progress" : "outcome_unknown")
    }
    const saved = decodeReceipt(current.response)
    if (!saved?.ok) {
      return saved && JSON.stringify(saved) === current.response ? saved : failure("failed")
    }
    const response = screenResponse(saved.response, yield* currentSecrets(current.root))
    return response && JSON.stringify({ ok: true, response }) === current.response ? saved : failure("failed")
  },
  Effect.catchTag("RoundRefused", (error) => Effect.succeed(refusal(error))),
)

const deliver = Effect.fnUntraced(function* (host: TurnHost, session: Session, round: Waiting, message: string) {
  const target = yield* currentTarget(host, session, round.root, round.binding)
  if (!target) {
    return failure("invalid_config")
  }
  const owner = yield* publisher(session, host)
  const admitIf = session.rounds.accept(round.id, message, owner)
  const exit = yield* Effect.exit(
    settleRoot({ root: round.root, message, admitIf }).pipe(
      Effect.catchTag("QueueRefused", () => Effect.succeed(retryFailure("conflict"))),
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
    return yield* recover(host, session, current, message)
  }
  if (Exit.isFailure(exit)) {
    return yield* Effect.failCause(exit.cause)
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
}, Effect.scoped)

interface RoutedHost extends Omit<TurnHost, "registry"> {
  readonly registryFor: (tool: ToolRegistration) => TurnHost["registry"]
}

export const answerInteractive = (
  host: TurnHost | RoutedHost,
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
      const ordered = normalizeAnswers(round.questionIds, snapshot.answers)
      if (!ordered) {
        return failure("invalid_input", BATCH)
      }
      const message = JSON.stringify({ answers: ordered })
      const turn = "registryFor" in host ? { ...host, registry: host.registryFor(session.tool) } : host
      const answered =
        round.state === "waiting" ? deliver(turn, session, round, message) : recover(turn, session, round, message)
      return yield* withRegistry(turn, answered.pipe(Effect.provide(session.stores)))
    }).pipe(
      Effect.scoped,
      Effect.catchCause(() => Effect.succeed(failure("failed"))),
    ),
  )
}
