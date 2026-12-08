import { describe, expect, it } from "@effect/vitest"
import { Clock, Effect, Fiber } from "effect"
import { PlatformLive } from "#platform"
import { exists, query, spindle, touch, until, whileFrozen } from "#runtime/test/cli/processes.ts"
import {
  acted,
  attempts,
  lease,
  observe,
  prepare,
  schedule,
  waitForReceipt,
} from "#runtime/test/cli/scheduled-process-fixtures.ts"
import { fixture } from "#runtime/test/server/app.ts"
import { listen, seed, shutdown } from "#runtime/test/server/live.ts"

const commandQuiet = () =>
  Effect.gen(function* commandQuiet() {
    const f = yield* prepare
    const other = yield* seed(f)
    yield* touch(f.at("hold-model"))
    const cmd = yield* spindle(f.gate, ["send", f.thread, "-m", "hold", "--db", f.db, "--dir", fixture])
    const exit = yield* Effect.forkScoped(cmd.exit)
    yield* until("the send's model step", exists(f.at(`model-entered-${cmd.pid}-1`)))
    const future = yield* schedule(f, { due: ((yield* Clock.currentTimeMillis) + 86_400_000) * 1000 })
    const unopened = yield* schedule(f, { thread: other, key: crypto.randomUUID() })
    const due = ((yield* Clock.currentTimeMillis) + 500) * 1000
    const first = yield* schedule(f, { due, hold: true })
    expect((yield* lease(f, first))[0]?.flow_id).toBeNull()
    yield* until(
      "the alarm deadline during the model step",
      Effect.map(Clock.currentTimeMillis, (ms) => ms * 1000 >= due)
    )
    yield* touch(f.at("release-model"))
    yield* observe(
      "the alarm or the send's exit",
      Effect.map(acted(f, cmd.pid), (done) => done || exit.pollUnsafe() !== undefined)
    )
    expect({ attempts: yield* attempts(f), exited: exit.pollUnsafe() !== undefined }).toStrictEqual({
      attempts: [{ pid: cmd.pid, key: f.key, flow: expect.any(String) }],
      exited: false,
    })
    yield* touch(f.at(`finish-${cmd.pid}`))
    expect(
      yield* observe(
        "the command to exit with a future alarm pending",
        Effect.sync(() => exit.pollUnsafe() !== undefined)
      )
    ).toBe(true)
    expect(yield* cmd.exit, cmd.err.join("\n")).toBe(0)
    expect(yield* lease(f, first)).toStrictEqual([])
    expect(yield* lease(f, future)).toEqual([{ flow_id: null }])
    expect(yield* lease(f, unopened)).toEqual([{ flow_id: null }])
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

const namedTimeout = () =>
  Effect.gen(function* namedTimeout() {
    const f = yield* prepare
    const id = yield* schedule(f, { target: "replies/alarm", hold: "forever" })
    const cmd = yield* spindle(f.gate, [
      "send",
      f.thread,
      "-m",
      "wake",
      "--db",
      f.db,
      "--dir",
      fixture,
      "--tool-timeout",
      "60",
      "--tool-timeout",
      "replies/alarm=0.1",
    ])
    const exit = yield* Effect.forkScoped(cmd.exit)
    yield* observe(
      "the shorter named timeout",
      Effect.sync(() => exit.pollUnsafe() !== undefined)
    )
    expect(exit.pollUnsafe(), cmd.err.join("\n")).toBeDefined()
    expect(yield* cmd.exit, cmd.err.join("\n")).toBe(0)
    expect(yield* attempts(f)).toStrictEqual([{ key: f.key, pid: cmd.pid, flow: expect.any(String) }])
    expect(cmd.err.filter((line) => line.includes("Effect "))).toStrictEqual([
      "spindle: Effect replies/alarm timed out.",
    ])
    expect(yield* lease(f, id)).toStrictEqual([])
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

const cancel = (server: Effect.Success<ReturnType<typeof listen>>, thread: string, id: string, gated = false) =>
  Effect.gen(function* cancel() {
    const r = yield* server.call(thread, gated ? "cancel-alarm?wait" : "cancel-alarm", { method: "POST", body: id })
    const body: unknown = yield* Effect.promise(() => r.json())
    return { status: r.status, body }
  })

const cancelAtBoundary = () =>
  Effect.gen(function* cancelAtBoundary() {
    const f = yield* prepare
    const scanner = yield* listen(f)
    const later = ((yield* Clock.currentTimeMillis) + 86_400_000) * 1000
    const cancelled = yield* schedule(f, { due: later })
    expect(yield* cancel(scanner, f.thread, cancelled)).toStrictEqual({ status: 200, body: true })
    expect(yield* lease(f, cancelled)).toStrictEqual([])
    const claimed = yield* schedule(f, { hold: true })
    yield* observe("the claimed alarm", acted(f, scanner.cli.pid))
    expect(yield* cancel(scanner, f.thread, claimed)).toStrictEqual({ status: 200, body: false })
    expect(yield* lease(f, claimed)).toEqual([{ flow_id: expect.any(String) }])
    yield* touch(f.at(`finish-${scanner.cli.pid}`))
    yield* waitForReceipt(f, claimed)
    yield* shutdown(scanner.cli, f.db)
    expect((yield* attempts(f)).map((r) => r.key)).toStrictEqual([f.key])
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

const raceRemoval = () =>
  Effect.gen(function* raceRemoval() {
    const f = yield* prepare
    const scanner = yield* listen(f)
    const remover = yield* listen(f)
    const id = yield* schedule(f, { due: ((yield* Clock.currentTimeMillis) + 86_400_000) * 1000 })
    const request = yield* Effect.forkScoped(cancel(remover, f.thread, id, true))
    yield* until("the cancellation request to reach its gate", exists(f.at("cancel-ready")))
    // Both workers are stopped while the already-admitted removal and the due row become runnable.
    yield* whileFrozen(
      scanner.cli,
      whileFrozen(
        remover.cli,
        Effect.gen(function* raceRemoval() {
          yield* query(f.db, "UPDATE effects SET scheduled_at=0 WHERE id=?", [id])
          yield* touch(f.at("cancel-go"))
          yield* Effect.sleep("300 millis") // Leave a control tick ready in both processes.
        })
      )
    )
    const answer = yield* Fiber.join(request)
    expect(answer).toStrictEqual({ status: 200, body: expect.any(Boolean) })
    yield* waitForReceipt(f, id)
    yield* shutdown(scanner.cli, f.db)
    yield* shutdown(remover.cli, f.db)
    expect((yield* attempts(f)).map((r) => r.key)).toStrictEqual(answer.body ? [] : [f.key])
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

describe("scheduled effect commands", () => {
  it.live(
    "the quiet check waits for an alarm that falls due during send and leaves future and unopened work pending",
    commandQuiet,
    30_000
  )

  it.live(
    "the qualified per-name tool timeout ends the packed effect and records its warning once",
    namedTimeout,
    30_000
  )

  it.live(
    "removal wins before claim and reads false while a claimed handler is still running",
    cancelAtBoundary,
    30_000
  )

  it.live("removal racing the worker has one winner and both outcomes agree with the durable row", raceRemoval, 30_000)
})
