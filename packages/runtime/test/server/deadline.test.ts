import { describe, expect, it } from "@effect/vitest"
import { Clock, Duration, Effect, Exit, Fiber, FileSystem, Latch } from "effect"
import { vi } from "vitest"
import { spanned } from "#runtime/execution/call-context.ts"
import { HandleExpired } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { exists, setup, touch, until } from "#runtime/test/cli/processes.ts"
import { appLayer, body, json, open, text } from "#runtime/test/server/app.ts"

// M4-3b fix round 3: a platform timer that fires early. Each alarm the test rings sets the monotonic clock 0.9 ms short
// of the time it was set for, as a Node timer can be, which counts from the event loop's millisecond clock. An alarm
// set for less than 1 ms rings on time. Nothing advances the clock unless the test rings or sets it.
const earlyClock = (real: Clock.Clock) => {
  let now = 0n
  const alarms = new Set<{ readonly at: bigint; readonly ring: Latch.Latch }>()
  const sleep = (duration: Duration.Duration) =>
    Effect.suspend(() => {
      const alarm = { at: now + Duration.toNanosUnsafe(duration), ring: Latch.makeUnsafe() }
      alarms.add(alarm)
      return Effect.ensuring(
        alarm.ring.await,
        Effect.sync(() => alarms.delete(alarm)),
      )
    })
  const clock: Clock.Clock = Object.assign(Object.create(real), {
    monotonicTimeNanosUnsafe: () => now,
    monotonicTimeNanos: Effect.sync(() => now),
    sleep,
  })
  return {
    clock,
    pending: () => alarms.size,
    set: (millis: number) => {
      now = BigInt(Math.round(millis * 1_000_000))
    },
    ring: () => {
      for (const alarm of [...alarms]) {
        const early = alarm.at - now >= 1_000_000n ? 900_000n : 0n
        if (alarm.at - early > now) {
          now = alarm.at - early
        }
        alarm.ring.openUnsafe()
      }
    },
  }
}

const TIMEOUT_MS = 99.9

describe("the request deadline on an early platform clock", () => {
  for (const [arrival, status] of [
    [99.4, 200],
    [TIMEOUT_MS, 408],
  ] as const) {
    it.live(`answers ${status} to an upload whose last byte arrives at ${arrival} ms of ${TIMEOUT_MS}`, () =>
      Effect.gen(function* () {
        const early = earlyClock(yield* Clock.Clock)
        const app = yield* open({ endpointTimeoutMs: TIMEOUT_MS }).pipe(Effect.provideService(Clock.Clock, early.clock))
        let offer = () => {}
        const upload = new ReadableStream<Uint8Array>({
          start: (controller) => {
            // An upload the request already refused was cancelled, and takes no more bytes.
            offer = () => {
              try {
                controller.enqueue(new Uint8Array([65]))
                controller.close()
              } catch {
                // The upload stream was already cancelled when the request failed.
              }
            }
          },
        })
        const request = new Request(`http://test/threads/${app.id}/input?read`, {
          method: "POST",
          body: upload,
          duplex: "half",
        } as RequestInit)
        const answer = yield* Effect.forkChild(Effect.promise(() => app.handle(request)))
        yield* until(
          "the intake's alarm",
          Effect.sync(() => early.pending() > 0),
        )
        early.ring()
        yield* until(
          "the alarm set again or an answer",
          Effect.sync(() => early.pending() > 0 || answer.pollUnsafe() !== undefined),
        )
        early.set(arrival)
        offer()
        const r = yield* Fiber.join(answer)
        expect([r.status, yield* json(r)]).toStrictEqual(
          status === 200
            ? [200, { bytes: [65], header: null, method: "POST" }]
            : [408, body("body_timeout", "Request body timed out.")],
        )
      }).pipe(Effect.provide(appLayer())),
    )

    const handled = status === 200 ? 200 : 504

    it.live(`answers ${handled} to a handler that returns at ${arrival} ms of ${TIMEOUT_MS}`, () =>
      Effect.gen(function* () {
        const { gate, at } = yield* setup
        vi.stubEnv("SPINDLE_GATE_DIR", gate)
        yield* Effect.addFinalizer(() => Effect.ignore(touch(at("release"))))
        const early = earlyClock(yield* Clock.Clock)
        const app = yield* open({ endpointTimeoutMs: TIMEOUT_MS }).pipe(Effect.provideService(Clock.Clock, early.clock))
        const marker = crypto.randomUUID()
        const answer = yield* Effect.forkChild(app.call("fault/resolve", { headers: { "x-detail": marker } }))
        yield* until(
          "the handler and its alarm",
          Effect.map(exists(at("entered")), (in_) => in_ && early.pending() > 0),
        )
        early.ring()
        yield* until(
          "the alarm set again or an answer",
          Effect.sync(() => early.pending() > 0 || answer.pollUnsafe() !== undefined),
        )
        early.set(arrival)
        yield* touch(at("release"))
        const r = yield* Fiber.join(answer)
        expect([r.status, handled === 200 ? yield* text(r) : yield* json(r)]).toStrictEqual(
          handled === 200 ? [200, marker] : [504, body("endpoint_timeout", "Endpoint timed out.")],
        )
      }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())), Effect.provide(appLayer())),
    )
  }

  // M4-3b fix round 3: no alarm rings, so only the token's own reading of the clock can refuse the write.
  it.live("refuses a write the handle admits once the clock passes the deadline, before any timer reports it", () =>
    Effect.gen(function* () {
      const { gate, at } = yield* setup
      vi.stubEnv("SPINDLE_GATE_DIR", gate)
      yield* Effect.addFinalizer(() => Effect.ignore(touch(at("release"))))
      const early = earlyClock(yield* Clock.Clock)
      const app = yield* open({ endpointTimeoutMs: TIMEOUT_MS }).pipe(Effect.provideService(Clock.Clock, early.clock))
      const answer = yield* Effect.forkChild(app.call("disconnect/delayed"))
      yield* until("the handler", exists(at("entered")))
      early.set(TIMEOUT_MS)
      yield* touch(at("release"))
      yield* until("the write to settle", exists(at("write-finished")))
      const r = yield* Fiber.join(answer)
      expect({
        write: yield* (yield* FileSystem.FileSystem).readFileString(at("write-finished")),
        stored: yield* ThreadStore.use((store) => store.getValue(app.id, "late")),
        answer: [r.status, yield* json(r)],
      }).toStrictEqual({
        write: "refused",
        stored: null,
        answer: [504, body("endpoint_timeout", "Endpoint timed out.")],
      })
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())), Effect.provide(appLayer())),
  )
})

// M4-3b fix round 4, F8: the handler returns in time and its body's first byte is sent. The rest is ready only once the
// clock has passed the deadline, and no alarm rings, so only the read that delivers it can see the deadline. The body
// ends incomplete instead of completing a 200, the request's signal aborts, and the log names the timeout.
describe("the response body on an early platform clock", () => {
  it.live("ends a body whose last chunk and end arrive once the clock has passed the deadline", () => {
    const logs: string[] = []
    return Effect.gen(function* () {
      const { gate, at } = yield* setup
      vi.stubEnv("SPINDLE_GATE_DIR", gate)
      yield* Effect.addFinalizer(() => Effect.ignore(touch(at("release"))))
      const early = earlyClock(yield* Clock.Clock)
      const app = yield* open({ endpointTimeoutMs: TIMEOUT_MS }).pipe(Effect.provideService(Clock.Clock, early.clock))
      const r = yield* app.call("deadline")
      const reader = r.body?.getReader()
      expect.assert(reader)
      expect([r.status, yield* Effect.promise(() => reader.read())]).toStrictEqual([
        200,
        { value: new TextEncoder().encode("A"), done: false },
      ])
      yield* until(
        "the body's alarm",
        Effect.sync(() => early.pending() > 0),
      )
      early.set(TIMEOUT_MS)
      yield* touch(at("release"))
      const rest = yield* Effect.promise(() =>
        reader.read().then(
          (next) => (next.done ? "done" : new TextDecoder().decode(next.value)),
          () => "ended incomplete",
        ),
      )
      yield* until("the request signal to abort", exists(at("aborted")))
      expect({
        rest,
        logged: logs.some((line) => line.includes(`thread ${app.id} status 200 endpoint_timeout`)),
      }).toStrictEqual({
        rest: "ended incomplete",
        logged: true,
      })
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())), Effect.provide(appLayer(logs)))
  })
})

// Rule C42 shares the deadline module: a span ends its work when the monotonic clock reaches the deadline.
describe("the span deadline on an early platform clock", () => {
  it.live("ends the span's work only when the monotonic clock reaches its deadline", () =>
    Effect.gen(function* () {
      const early = earlyClock(yield* Clock.Clock)
      const span = yield* Effect.forkChild(
        Effect.exit(spanned(99_900_000n, Effect.never)).pipe(Effect.provideService(Clock.Clock, early.clock)),
      )
      yield* until(
        "the span's alarm",
        Effect.sync(() => early.pending() > 0),
      )
      early.ring()
      yield* until(
        "the alarm set again or the span's end",
        Effect.sync(() => early.pending() > 0 || span.pollUnsafe() !== undefined),
      )
      expect(span.pollUnsafe()).toBeUndefined()
      early.ring()
      expect(yield* Fiber.join(span)).toStrictEqual(Exit.fail(new HandleExpired()))
    }),
  )
})
