import { describe, expect, it } from "@effect/vitest"
import { Clock, Context, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Scope } from "effect"
import { HttpServer } from "effect/http"
import { TestClock } from "effect/testing"
import { vi } from "vitest"
import { HttpServerLive } from "#platform"
import { collectGarbage } from "#runtime/scripts/collect-garbage.ts"
import { requestApp } from "#runtime/server/request.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { exists, setup, touch, until } from "#runtime/test/cli/processes.ts"
import { appLayer, text } from "#runtime/test/server/app.ts"

// M4-22: the request's scope closes with a failure exactly when the request did not complete, on Node's listener, which
// Bun serves through too. The endpoint fixtures mark "aborted" when req.signal aborts and wait for "release".
const listening = Effect.fn(function* (
  scope: Scope.Scope,
  options: Parameters<typeof requestApp>[0] & { readonly clock?: Clock.Clock } = {},
) {
  const { gate, at } = yield* setup
  vi.stubEnv("SPINDLE_GATE_DIR", gate)
  yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()))
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      if (yield* exists(at("entered"))) {
        yield* touch(at("release"))
        yield* until("fixture settling", exists(at("settling")))
      }
    }).pipe(Effect.ignore),
  )
  const listener = yield* Layer.buildWithScope(
    HttpServerLive({ host: "127.0.0.1", port: 0, gracefulShutdownTimeout: "100 millis" }),
    scope,
  )
  const closed: Deferred.Deferred<undefined>[] = []
  const app = requestApp(options)
  const tracked = Effect.gen(function* () {
    const reqScope = yield* Effect.scope
    const done = yield* Deferred.make<undefined>()
    closed.push(done)
    yield* Scope.addFinalizer(reqScope, Effect.asVoid(Deferred.succeed(done, undefined)))
    return yield* options.clock ? Effect.provideService(app, Clock.Clock, options.clock) : app
  })
  yield* HttpServer.serveEffect(tracked).pipe(Effect.provideContext(listener), Scope.provide(scope))
  const { address } = Context.get(listener, HttpServer.HttpServer)
  expect.assert("port" in address)
  const { id } = yield* ThreadStore.use((store) => store.createThread({ agentId: "assistant" }))
  const call = (path: string, init?: RequestInit) =>
    Effect.promise(() => fetch(`http://127.0.0.1:${address.port}/threads/${id}/${path}`, init))
  const finishScope = (index: number) =>
    Effect.suspend(() => {
      const done = closed[index]
      expect.assert(done !== undefined)
      return Deferred.await(done).pipe(Effect.timeout("2 seconds"))
    })
  return { at, call, aborted: exists(at("aborted")), finishScope }
})

describe("request signal", () => {
  it.live("stays unaborted after a buffered and a streamed 200 are sent whole", () =>
    Effect.gen(function* () {
      const s = yield* listening(yield* Effect.scope)
      yield* touch(s.at("release"))
      const buffered = yield* s.call("fault/resolve")
      expect([buffered.status, yield* text(buffered)]).toStrictEqual([200, "fixture error"])
      yield* s.finishScope(0)
      const streamed = yield* s.call("deadline")
      expect([streamed.status, yield* text(streamed)]).toStrictEqual([200, "AB"])
      yield* s.finishScope(1)
      expect(yield* s.aborted).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(appLayer())),
  )

  it.live("aborts when the client leaves during the handler and during the body", () =>
    Effect.gen(function* () {
      const s = yield* listening(yield* Effect.scope)
      const leave = new AbortController()
      const waiting = yield* Effect.forkChild(Effect.exit(s.call("fault/resolve", { signal: leave.signal })))
      yield* until("the handler", exists(s.at("entered")))
      leave.abort()
      yield* until("the request signal to abort in the handler", s.aborted)
      yield* Fiber.join(waiting)
      yield* (yield* FileSystem.FileSystem).remove(s.at("aborted"))
      const midBody = new AbortController()
      const streamed = yield* s.call("deadline", { signal: midBody.signal })
      const reader = streamed.body?.getReader()
      expect.assert(reader)
      expect(yield* Effect.promise(() => reader.read())).toStrictEqual({ value: new Uint8Array([65]), done: false })
      midBody.abort()
      yield* until("the request signal to abort in the body", s.aborted)
    }).pipe(Effect.scoped, Effect.provide(appLayer())),
  )

  it.live("aborts during the body after the handler's Request could be collected", () =>
    Effect.gen(function* () {
      const s = yield* listening(yield* Effect.scope)
      const leave = new AbortController()
      const streamed = yield* s.call("deadline", { signal: leave.signal })
      const reader = streamed.body?.getReader()
      expect.assert(reader)
      yield* Effect.promise(() => reader.read())
      for (let pass = 0; pass < 3; pass += 1) {
        yield* Effect.sleep("20 millis")
        collectGarbage()
      }
      leave.abort()
      yield* until("the request signal to abort after a collection", s.aborted)
    }).pipe(Effect.scoped, Effect.provide(appLayer())),
  )

  it.live("aborts at the deadline and when the server shuts down during the handler", () =>
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const timer = yield* TestClock.make()
          const timed = yield* listening(yield* Effect.scope, { endpointTimeoutMs: 500, clock: timer })
          const late = yield* Effect.forkChild(timed.call("fault/resolve"))
          yield* until("the handler", exists(timed.at("entered")))
          yield* timer.adjust("500 millis")
          expect((yield* Fiber.join(late)).status).toBe(504)
          yield* until("the request signal to abort at the deadline", timed.aborted)
        }),
      )
      const server = yield* Scope.make()
      const s = yield* listening(server)
      const pending = yield* Effect.forkChild(Effect.exit(s.call("fault/resolve")))
      yield* until("the handler", exists(s.at("entered")))
      yield* Scope.close(server, Exit.void)
      yield* until("the request signal to abort at shutdown", s.aborted)
      yield* Fiber.join(pending)
    }).pipe(Effect.scoped, Effect.provide(appLayer())),
  )
})
