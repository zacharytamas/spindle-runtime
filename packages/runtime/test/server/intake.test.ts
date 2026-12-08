import { describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, FileSystem } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { vi } from "vitest"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { exists, setup, touch, until } from "#runtime/test/cli/processes.ts"
import { appLayer, body, failed, json, open } from "#runtime/test/server/app.ts"

const invoked = (id: string) => ThreadStore.use((s) => s.getValue(id, "invoked"))
const runState = (id: string) =>
  SqlClient.use((sql) =>
    Effect.map(sql<{ run_state: string }>`SELECT run_state FROM threads WHERE id=${id}`, ([row]) => row?.run_state),
  )
const streamRequest = (
  url: string,
  pull: (c: ReadableStreamDefaultController<Uint8Array>) => void,
  headers?: Record<string, string>,
) => {
  const init = {
    method: "POST",
    body: new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 }),
    duplex: "half" as const,
    ...(headers && { headers }),
  }
  return new Request(url, init)
}

describe("request intake", () => {
  for (const declared of [true, false]) {
    it.live(
      `refuses overflow ${declared ? "from Content-Length without reading" : "while counting streamed bytes"} before handler entry`,
      () =>
        Effect.gen(function* () {
          const app = yield* open({ maxBody: 4, endpointTimeoutMs: 500 })
          let pulls = 0
          const req = streamRequest(
            `http://test/threads/${app.id}/input`,
            (c) => {
              pulls++
              if (declared) {
                return
              }
              c.enqueue(new Uint8Array(pulls === 1 ? [1, 2, 3, 4] : [5]))
              if (pulls > 2) {
                c.close()
              }
            },
            declared ? { "content-length": "5" } : {},
          )
          const r = yield* Effect.promise(() => app.handle(req))
          expect([r.status, yield* json(r), yield* invoked(app.id), pulls]).toStrictEqual([
            413,
            body("body_too_large", "Request body too large."),
            null,
            declared ? 0 : 2,
          ])
        }).pipe(Effect.provide(appLayer())),
    )
  }

  it.live("times out an unfinished body before invoking the endpoint", () =>
    Effect.gen(function* () {
      const app = yield* open({ maxBody: 4, endpointTimeoutMs: 75 })
      let sent = false
      const r = yield* Effect.promise(() =>
        app.handle(
          streamRequest(`http://test/threads/${app.id}/input`, (c) => {
            if (!sent) {
              c.enqueue(new Uint8Array([1]))
            }
            sent = true
          }),
        ),
      )
      expect([r.status, yield* json(r), yield* invoked(app.id)]).toStrictEqual([
        408,
        body("body_timeout", "Request body timed out."),
        null,
      ])
    }).pipe(Effect.provide(appLayer())),
  )
})

describe("accepted request bodies", () => {
  it.effect("reconstructs the accepted request with exact bytes, URL, method and headers at the cap", () =>
    Effect.gen(function* () {
      const app = yield* open({ maxBody: 4 })
      const r = yield* app.call("input?read", {
        method: "POST",
        headers: { "x-test": "opaque" },
        body: new Uint8Array([0, 255, 128, 1]),
      })
      expect([r.status, yield* json(r), yield* invoked(app.id)]).toStrictEqual([
        200,
        { bytes: [0, 255, 128, 1], method: "POST", header: "opaque" },
        true,
      ])
    }).pipe(Effect.provide(appLayer())),
  )
})

describe("request ownership", () => {
  for (const mode of ["resolve", "reject"]) {
    it.live(`discards a promise that settles by ${mode} after the deadline`, () => {
      const logs: string[] = []
      return Effect.gen(function* () {
        const { gate, at } = yield* setup
        vi.stubEnv("SPINDLE_GATE_DIR", gate)
        yield* Effect.addFinalizer(() => Effect.ignore(touch(at("release"))))
        const app = yield* open({ endpointTimeoutMs: 200 })
        const marker = crypto.randomUUID()
        const r = yield* app.call(`fault/${mode}`, { headers: { "x-detail": marker } })
        expect(yield* exists(at("entered"))).toBe(true)
        expect([r.status, yield* json(r)]).toStrictEqual([504, body("endpoint_timeout", "Endpoint timed out.")])
        yield* touch(at("release"))
        yield* until("late settlement", exists(at("settling")))
        expect(yield* (yield* FileSystem.FileSystem).readFileString(at("settling"))).toBe("true")
        // M4-3b fix round 1, F13: the late line holds the route key, the thread and the status the caller got.
        if (mode === "reject") {
          yield* until(
            "fixed late rejection log",
            Effect.sync(() =>
              logs.some((line) =>
                ["GET /fault/[]", app.id, "status 504", "late_endpoint_rejection"].every((s) => line.includes(s)),
              ),
            ),
          )
        }
        const next = yield* app.call("public")
        expect([next.status, yield* json(next)]).toStrictEqual([200, { caller: null, threadAccess: false }])
        expect(logs.join("\n")).not.toContain(marker)
      }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())), Effect.provide(appLayer(logs)))
    })
  }

  // M4-3b fix round 1, F13: a caller that left before any status gets a late line that says so.
  it.live("logs a late rejection after a disconnect as disconnected, with no status", () => {
    const logs: string[] = []
    return Effect.gen(function* () {
      const { gate, at } = yield* setup
      vi.stubEnv("SPINDLE_GATE_DIR", gate)
      yield* Effect.addFinalizer(() => Effect.ignore(touch(at("release"))))
      const app = yield* open()
      const leave = new AbortController()
      const request = new Request(`http://test/threads/${app.id}/fault/reject`, { signal: leave.signal })
      yield* Effect.forkChild(Effect.promise(() => app.handle(request)))
      yield* until("the handler", exists(at("entered")))
      leave.abort()
      yield* until("the request signal to abort", exists(at("aborted")))
      yield* touch(at("release"))
      yield* until(
        "the late line",
        Effect.sync(() => logs.some((line) => line.includes("late_endpoint_rejection"))),
      )
      const line = logs.find((line) => line.includes("late_endpoint_rejection")) ?? ""
      expect([line.includes(`GET /fault/[] thread ${app.id} disconnected`), line.includes("status")]).toStrictEqual([
        true,
        false,
      ])
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())), Effect.provide(appLayer(logs)))
  })

  // M4-3b fix round 3: the handler first produces its stream after the request stopped waiting for it, at the deadline
  // or at a disconnect. The runtime never reads that stream, so only its cancellation releases what the package holds.
  for (const ending of ["deadline", "disconnect"] as const) {
    it.live(`cancels a stream the handler first produces after the request ended, at ${ending}`, () =>
      Effect.gen(function* () {
        const { gate, at } = yield* setup
        vi.stubEnv("SPINDLE_GATE_DIR", gate)
        yield* Effect.addFinalizer(() => Effect.ignore(touch(at("release"))))
        const app = yield* open({ endpointTimeoutMs: ending === "deadline" ? 200 : 5000 })
        const leave = new AbortController()
        const request = new Request(`http://test/threads/${app.id}/fault/stream`, { signal: leave.signal })
        const response = yield* Effect.forkChild(Effect.promise(() => app.handle(request)))
        yield* until("the handler", exists(at("entered")))
        if (ending === "disconnect") {
          leave.abort()
        } else {
          const r = yield* Fiber.join(response)
          expect([r.status, yield* json(r)]).toStrictEqual([504, body("endpoint_timeout", "Endpoint timed out.")])
        }
        yield* until("the request signal to abort", exists(at("aborted")))
        yield* touch(at("release"))
        yield* until("the handler to return its stream", exists(at("settling")))
        let cancelled = false
        for (let tries = 0; tries < 50 && !cancelled; tries++) {
          yield* Effect.sleep("20 millis")
          cancelled = yield* exists(at("cancelled"))
        }
        expect(cancelled).toBe(true)
      }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())), Effect.provide(appLayer())),
    )
  }

  it.effect("returns fixed failures for throws and non-Responses and logs only request metadata", () => {
    const logs: string[] = []
    return Effect.gen(function* () {
      const app = yield* open()
      const marker = crypto.randomUUID()
      for (const mode of ["throw", "wrong"]) {
        const r = yield* app.call(`fault/${mode}?value=${marker}`, { headers: { "x-detail": marker } })
        expect([r.status, yield* json(r)]).toStrictEqual([500, failed])
      }
      const line = logs.find((line) =>
        ["GET /fault/[]", app.id, "500", "endpoint_failed"].every((s) => line.includes(s)),
      )
      expect(line).toBeDefined()
      expect(logs.join("\n")).not.toContain(marker)
    }).pipe(Effect.provide(appLayer(logs)))
  })

  // M4-3b fix rounds 1 and 2, F8: the endpoint returns as soon as a direct tool that never settles on its own does. The
  // request's deadline bounds the tool's callback, and the request's closure aborts its run, so the thread's claim ends
  // with the request, and the deadline, not the tool's inherited timer, decides the status.
  for (const ending of ["deadline", "disconnect"] as const) {
    it.live(`a direct tool an endpoint started holds the thread no longer than its request, at ${ending}`, () =>
      Effect.gen(function* () {
        const { gate, at } = yield* setup
        vi.stubEnv("SPINDLE_GATE_DIR", gate)
        yield* Effect.addFinalizer(() => Effect.ignore(touch(at("tool-release"))))
        const app = yield* open({ endpointTimeoutMs: ending === "deadline" ? 300 : 1500 })
        const leave = new AbortController()
        const request = new Request(`http://test/threads/${app.id}/direct`, { signal: leave.signal })
        const response = yield* Effect.forkChild(Effect.promise(() => app.handle(request)))
        yield* until("the tool to start", exists(at("tool-entered")))
        expect(yield* runState(app.id)).toBe("running")
        if (ending === "disconnect") {
          leave.abort()
        } else {
          const r = yield* Fiber.join(response)
          expect([r.status, yield* json(r)]).toStrictEqual([504, body("endpoint_timeout", "Endpoint timed out.")])
        }
        let state = yield* runState(app.id)
        for (let tries = 0; tries < 250 && state === "running"; tries++) {
          yield* Effect.sleep("20 millis")
          state = yield* runState(app.id)
        }
        expect({ state, released: yield* exists(at("tool-release")) }).toStrictEqual({ state: "idle", released: false })
        yield* touch(at("tool-release"))
        yield* until("the tool to finish", exists(at("tool-done")))
      }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())), Effect.provide(appLayer())),
    )
  }
})
