import { describe, expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import { Duration, Effect, Fiber, FileSystem, Layer } from "effect"
import { TestClock } from "effect/testing"
import { gate, ok, project } from "#conformance/scenarios/harness.ts"
import { PlatformLive, processId, processStarted } from "#platform"
import { answerInteractive } from "#runtime/invocation/answer.ts"
import { failure } from "#runtime/invocation/result.ts"
import { openSessionStore } from "#runtime/invocation/session-store.ts"
import { nowMicros } from "#runtime/store/database.ts"
import { calls, fnTool } from "#runtime/test/execution/upward-fixtures.ts"
import {
  answerHistory,
  begin,
  hostFor,
  input,
  interactiveSetup,
  sessionFile,
  upgrade,
} from "#runtime/test/invocation/interactive-fixture.ts"
import { raw } from "#runtime/test/store/sealed-fixtures.ts"

const { both, target, compat, delivered } = upgrade
const changed = [target, { id: "compat", answer: "Drop Node 22" }]
const result = { target: "24", compatibility: "Keep Node 22" }
const ttl = Duration.seconds(4)
// A signal probe of init can return EPERM, which still means it is alive.
const livePid = 1
const deadPid = 2_147_483_647

const retried = (code: string) => ({ ok: false, code, message: expect.any(String) })
const expired = { ok: false, code: "expired", message: "The round expired." }

const pauseNextRealPath = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem
  const reached = gate()
  const resume = gate()
  let armed = false
  const realPath = (path: string) =>
    Effect.suspend(() => {
      if (!armed) {
        return fs.realPath(path)
      }
      armed = false
      reached.release()
      return Effect.andThen(
        Effect.promise(() => resume.opened),
        fs.realPath(path),
      )
    })
  return {
    arm: () => {
      armed = true
    },
    reached: reached.opened,
    resume: resume.release,
    paused: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, FileSystem.FileSystem, { ...fs, realPath }),
  }
})

const closing = (
  steps: Parameters<typeof interactiveSetup>[0],
  tools: Record<string, unknown>,
  onClose: () => void,
) => {
  const close = fnTool(async (state) => {
    await state.stopSession({ result: JSON.stringify(result) })
    onClose()
  })
  const { setup, provider } = interactiveSetup([...steps, calls("close")])
  return { provider, definitions: project({ ...setup, tools: { ...setup.tools, ...tools, close } }) }
}

const acceptedBy = Effect.fnUntraced(function* (pid: number, started: string | null = null) {
  const { setup, provider } = interactiveSetup([calls("ask_caller", { questions: both })])
  const host = { ...(yield* hostFor(project(setup))), ttl }
  const token = yield* begin(host)
  const session = yield* openSessionStore(host, token)
  const owner = { worker: crypto.randomUUID(), pid, started }
  expect.assert(yield* session.rounds.accept(session.round, delivered, owner))
  return { host, provider, token, session, owner, request: { continuation: token, answers: [target, compat] } }
})

describe("recover an interactive answer", () => {
  it.effect("replays each saved response with its next token after later progress and after the session closes", () => {
    const again = [{ id: "target", prompt: "Confirm the CI version" }]
    const betweenRounds = Duration.seconds(1)
    const confirm = [{ id: "target", answer: "24" }]
    const { setup, provider } = interactiveSetup([
      calls("ask_caller", { progress: "Reviewing web-api", questions: both }),
      calls("ask_caller", { questions: again }),
      calls("finish", { result }),
    ])
    return Effect.gen(function* () {
      const host = { ...(yield* hostFor(project(setup))), ttl }
      const first = yield* begin(host)
      const asked = yield* answerInteractive(host, { continuation: first, answers: [target, compat] })
      expect.assert(asked.ok && asked.response.status === "needs_input")
      const second = asked.response.continuation
      yield* TestClock.adjust(betweenRounds)
      const done = yield* answerInteractive(host, { continuation: second, answers: confirm })
      expect(done).toStrictEqual({ ok: true, response: { status: "completed", result } })
      const before = yield* answerHistory(host)
      expect(before.roots).toMatchObject([{ session_id: null }])

      const retries = {
        first: yield* answerInteractive(host, { continuation: first, answers: [compat, target] }),
        second: yield* answerInteractive(host, { continuation: second, answers: confirm }),
        changedFirst: yield* answerInteractive(host, { continuation: first, answers: changed }),
        changedSecond: yield* answerInteractive(host, {
          continuation: second,
          answers: [{ id: "target", answer: "26" }],
        }),
        invalid: yield* answerInteractive(host, { continuation: second, answers: [target, compat] }),
      }
      expect(retries).toStrictEqual({
        first: asked,
        second: done,
        changedFirst: retried("already_answered"),
        changedSecond: retried("already_answered"),
        invalid: expect.objectContaining({ ok: false, code: "invalid_input" }),
      })
      expect(provider.requests).toHaveLength(3)

      const replay = (continuation: string, answers: unknown) => answerInteractive(host, { continuation, answers })
      const remaining = Duration.subtract(ttl, betweenRounds)
      yield* TestClock.adjust(Duration.subtract(remaining, Duration.micros(1n)))
      const beforeExpiry = yield* replay(first, [target, compat])
      yield* TestClock.adjust(Duration.micros(1n))
      const firstExpired = { first: yield* replay(first, [target, compat]), second: yield* replay(second, confirm) }
      yield* TestClock.adjust(betweenRounds)
      const secondExpired = yield* replay(second, confirm)
      expect({ beforeExpiry, firstExpired, secondExpired, stored: yield* answerHistory(host) }).toStrictEqual({
        beforeExpiry: asked,
        firstExpired: { first: expired, second: done },
        secondExpired: expired,
        stored: before,
      })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("replays the next continuation and completion when 'response' is already secret", () => {
    const classify = fnTool(async (state) => state.setEnv("KEY", "response", { type: "secret" }))
    const { setup, provider } = interactiveSetup([
      calls("ask_caller", { questions: both }),
      calls("classify"),
      calls("ask_caller", { questions: [{ id: "target", prompt: "Confirm the CI version" }] }),
      calls("finish", { result }),
    ])
    return Effect.gen(function* () {
      const host = yield* hostFor(project({ ...setup, tools: { ...setup.tools, classify } }))
      const request = { continuation: yield* begin(host), answers: [target, compat] }
      const asked = yield* answerInteractive(host, request)
      expect.assert(asked.ok && asked.response.status === "needs_input")
      expect(yield* answerInteractive(host, request)).toStrictEqual(asked)

      const next = { continuation: asked.response.continuation, answers: [target] }
      const done = yield* answerInteractive(host, next)
      expect(done).toStrictEqual({ ok: true, response: { status: "completed", result } })
      expect(yield* answerInteractive(host, next)).toStrictEqual(done)
      expect(provider.requests).toHaveLength(4)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("tracks a live worker through holder release and replays after publication", () => {
    const entered = gate()
    const proceed = gate()
    const wait = defineTool({
      description: "Wait",
      execute: async () => {
        entered.release()
        await proceed.opened
        return ok("waited")
      },
    })
    return Effect.gen(function* () {
      const pause = yield* pauseNextRealPath()
      const { provider, definitions } = closing(
        [calls("ask_caller", { questions: both }), calls("wait")],
        { wait },
        pause.arm,
      )
      const host = yield* hostFor(definitions)
      const token = yield* begin(host)
      const request = { continuation: token, answers: [target, compat] }
      const original = yield* Effect.forkScoped(pause.paused(answerInteractive(host, request)))
      yield* Effect.promise(() => entered.opened)
      expect(yield* answerInteractive(host, request)).toMatchObject(retried("in_progress"))
      expect(yield* answerInteractive(host, { continuation: token, answers: changed })).toMatchObject(
        retried("already_answered"),
      )
      expect((yield* answerHistory(host)).holders).toHaveLength(1)

      proceed.release()
      yield* Effect.promise(() => pause.reached)
      const between = yield* answerHistory(host)
      expect(between).toMatchObject({ holders: [], rounds: [{ state: "accepted", expires_at: null, response: null }] })
      expect(yield* answerInteractive(host, { continuation: token, answers: [compat, target] })).toMatchObject(
        retried("in_progress"),
      )
      pause.resume()
      const finished = yield* Fiber.join(original)
      expect(finished).toStrictEqual({ ok: true, response: { status: "completed", result } })
      expect(yield* answerInteractive(host, request)).toStrictEqual(finished)
      expect(provider.requests).toHaveLength(3)
      expect((yield* answerHistory(host)).answers).toEqual([input.message, delivered])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("reports outcome_unknown after interruption without redelivery or renewed expiry", () => {
    const cases = [
      { window: "during the turn", controller: new AbortController() },
      { window: "after settlement", controller: new AbortController() },
    ]
    return Effect.gen(function* () {
      for (const { window, controller } of cases) {
        const during = window === "during the turn"
        const entered = gate()
        const stall = defineTool({
          description: "Stall",
          execute: async () => {
            if (during) {
              entered.release()
              await new Promise(() => {})
            }
            return ok("stalled")
          },
        })
        const pause = yield* pauseNextRealPath()
        const { provider, definitions } = closing(
          [calls("ask_caller", { questions: both }), calls("stall")],
          { stall },
          pause.arm,
        )
        const host = { ...(yield* hostFor(definitions)), ttl }
        const token = yield* begin(host)
        const request = { continuation: token, answers: [target, compat] }
        const original = yield* Effect.forkScoped(
          pause.paused(answerInteractive({ ...host, signal: controller.signal }, request)),
        )
        yield* Effect.promise(() => (during ? entered.opened : pause.reached))
        const lostAt = yield* nowMicros
        controller.abort()
        expect(yield* Fiber.join(original), window).toMatchObject({ ok: false, code: "cancelled" })
        const after = yield* answerHistory(host)
        expect(after, window).toMatchObject({
          holders: [],
          rounds: [
            {
              state: "accepted",
              expires_at: lostAt + Duration.toMicros(ttl),
              response: null,
              owner_started: processStarted(processId),
            },
          ],
          answers: [input.message, delivered],
        })

        yield* TestClock.adjust(Duration.subtract(ttl, Duration.micros(1n)))
        expect(yield* answerInteractive(host, request), window).toMatchObject(retried("outcome_unknown"))
        expect(yield* answerInteractive(host, { continuation: token, answers: changed }), window).toMatchObject(
          retried("already_answered"),
        )
        expect(yield* answerHistory(host), window).toEqual(after)
        yield* TestClock.adjust(Duration.micros(1n))
        expect(yield* answerInteractive(host, request), window).toStrictEqual(expired)
        expect(provider.requests, window).toHaveLength(during ? 2 : 3)
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("probes another process's owner and starts a dead owner's retention once", () =>
    Effect.gen(function* () {
      const live = yield* acceptedBy(livePid, processStarted(livePid))
      // A round from before start times were stored.
      const undated = yield* acceptedBy(livePid)
      for (const { host, request } of [live, live, undated]) {
        expect(yield* answerInteractive(host, request)).toMatchObject(retried("in_progress"))
      }
      expect(yield* answerInteractive(live.host, { continuation: live.token, answers: changed })).toMatchObject(
        retried("already_answered"),
      )
      expect((yield* answerHistory(live.host)).rounds).toMatchObject([{ state: "accepted", expires_at: null }])

      // The live process inherited the PID of an owner that started at another time.
      for (const [pid, started] of [
        [processId, null],
        [deadPid, null],
        [livePid, "another start"],
      ] as const) {
        const lost = yield* acceptedBy(pid, started)
        yield* TestClock.adjust("1 second")
        const lostAt = yield* nowMicros
        expect(yield* answerInteractive(lost.host, { ...lost.request, answers: changed })).toMatchObject(
          retried("already_answered"),
        )
        yield* TestClock.adjust("1 second")
        expect(yield* answerInteractive(lost.host, lost.request), String(pid)).toMatchObject(retried("outcome_unknown"))
        const { rounds, answers } = yield* answerHistory(lost.host)
        expect(rounds, String(pid)).toMatchObject([
          { state: "accepted", expires_at: lostAt + Duration.toMicros(ttl), response: null },
        ])
        expect(answers).toEqual([input.message])
        expect(lost.provider.requests).toHaveLength(1)
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("checks expiry again before disclosing a conflict or an uncertain outcome", () =>
    Effect.gen(function* () {
      for (const answers of [changed, [target, compat]]) {
        const { host, session, owner, token } = yield* acceptedBy(deadPid)
        yield* session.rounds.markLost(session.round, owner, ttl)
        const registry = host.registry.pipe(Layer.tap(() => TestClock.adjust(ttl)))
        expect(yield* answerInteractive({ ...host, registry }, { continuation: token, answers })).toStrictEqual(expired)
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("rereads a round its lost owner published before the loss could be recorded", () =>
    Effect.gen(function* () {
      const { host, session, owner, request, provider } = yield* acceptedBy(deadPid)
      const response = { status: "completed", result: { raced: true } }
      const published = session.rounds.publish(session.round, {
        owner,
        response: JSON.stringify({ ok: true, response }),
        ttl,
      })
      const racing = { ...host, registry: host.registry.pipe(Layer.tap(() => Effect.orDie(published))) }
      expect(yield* answerInteractive(racing, request)).toStrictEqual({ ok: true, response })
      expect((yield* answerHistory(host)).rounds).toMatchObject([
        { state: "published", expires_at: Duration.toMicros(ttl) },
      ])
      expect(provider.requests).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("replays only a success that passes the contract or a failure with its fixed text", () =>
    Effect.gen(function* () {
      const fixed = failure("no_result")
      const receipts = [
        { saved: fixed, replayed: true },
        { saved: { ...fixed, message: "Other text" }, replayed: false },
        { saved: { ok: false, code: "toString", message: "x" }, replayed: false },
        { saved: { ok: false, code: "in_progress", message: "x" }, replayed: false },
        { saved: { ok: true, response: { status: "completed", result: [] } }, replayed: false },
        { saved: { ok: true, response: { status: "completed", result: {} }, extra: 1 }, replayed: false },
        { saved: { ok: true, response: { status: "needs_input", questions: both } }, replayed: false },
        { saved: { ok: true, text: "legacy" }, replayed: false },
      ]
      for (const { saved, replayed } of receipts) {
        const { host, session, owner, request } = yield* acceptedBy(deadPid)
        const response = JSON.stringify(saved)
        yield* session.rounds.publish(session.round, { owner, response, ttl })
        const before = yield* answerHistory(host)
        expect(yield* answerInteractive(host, request), response).toStrictEqual(replayed ? saved : failure("failed"))
        expect(yield* answerHistory(host), response).toEqual(before)
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("refuses a replay whose content became secret or whose binding changed, and leaves the receipt", () =>
    Effect.gen(function* () {
      for (const change of ["secret", "stop binding", "agent", "registration"]) {
        const secret = "late-classified-value"
        const note = fnTool(async (state) => state.setEnv("LATE", secret, { type: "text" }))
        const again = [{ id: "target", prompt: `Confirm ${secret}` }]
        const { setup, provider } = interactiveSetup([
          calls("ask_caller", { questions: both }),
          calls("note"),
          calls("ask_caller", { progress: secret, questions: again }),
        ])
        const definitions = project({ ...setup, tools: { ...setup.tools, note } })
        const host = yield* hostFor(definitions)
        const token = yield* begin(host)
        const request = { continuation: token, answers: [target, compat] }
        const asked = yield* answerInteractive(host, request)
        expect(asked, change).toMatchObject({ ok: true, response: { status: "needs_input", progress: secret } })
        expect(yield* answerInteractive(host, request), change).toStrictEqual(asked)
        const before = yield* answerHistory(host)
        const file = yield* sessionFile(host)
        expect.assert(file)
        const tools = new Map(host.tools)
        if (change === "secret") {
          yield* raw(file, (sql) => sql`UPDATE thread_env SET type = 'secret' WHERE name = 'LATE'`)
        } else if (change === "agent") {
          yield* raw(file, (sql) => sql`UPDATE threads SET agent_id = 'other'`)
        } else if (change === "stop binding") {
          Object.assign(definitions.agents[0]?.sideA ?? {}, { stopToolResponseProperty: "other" })
        } else {
          tools.delete(host.alias)
        }
        expect(yield* answerInteractive({ ...host, tools }, request), change).toStrictEqual(
          change === "secret" ? failure("failed") : expect.objectContaining({ ok: false, code: "invalid_config" }),
        )
        expect(yield* answerHistory(host), change).toEqual(before)
        expect(provider.requests, change).toHaveLength(3)
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect(
    "allows delivery after cancellation before admission and replays after cancellation at registry close",
    () => {
      const { setup, provider } = interactiveSetup([
        calls("ask_caller", { questions: both }),
        calls("finish", { result }),
      ])
      const controller = new AbortController()
      const after = new AbortController()
      return Effect.gen(function* () {
        const host = yield* hostFor(project(setup))
        const token = yield* begin(host)
        const aborting = {
          ...host,
          registry: host.registry.pipe(Layer.tap(() => Effect.sync(() => controller.abort()))),
        }
        const request = { continuation: token, answers: [target, compat] }
        expect(yield* answerInteractive({ ...aborting, signal: controller.signal }, request)).toMatchObject({
          ok: false,
          code: "cancelled",
        })
        expect(yield* answerHistory(host)).toMatchObject({ rounds: [{ state: "waiting" }], answers: [input.message] })
        const closing = Layer.effectDiscard(Effect.addFinalizer(() => Effect.sync(() => after.abort())))
        const registry = Layer.merge(host.registry, closing)
        expect(yield* answerInteractive({ ...host, registry, signal: after.signal }, request)).toMatchObject({
          ok: false,
          code: "cancelled",
        })
        expect(yield* answerHistory(host)).toMatchObject({
          rounds: [{ state: "published" }],
          answers: [input.message, delivered],
        })
        expect(yield* answerInteractive(host, request)).toStrictEqual({
          ok: true,
          response: { status: "completed", result },
        })
        expect(provider.requests).toHaveLength(2)
        expect((yield* answerHistory(host)).answers).toEqual([input.message, delivered])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive))
    },
  )
})
