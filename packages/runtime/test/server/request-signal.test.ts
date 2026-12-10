import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Exit, Fiber, FileSystem, Layer, Scope } from "effect"
import { HttpServer } from "effect/http"
import { vi } from "vitest"
import { HttpServerLive } from "#platform"
import { requestApp } from "#runtime/server/request.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { exists, setup, touch, until } from "#runtime/test/cli/processes.ts"
import { appLayer, text } from "#runtime/test/server/app.ts"

// M4-22: the request's scope closes with a failure exactly when the request did not complete, on Node's listener, which
// Bun serves through too. The endpoint fixtures mark "aborted" when req.signal aborts and wait for "release".
const listening = Effect.fn(function* (scope: Scope.Scope, options: Parameters<typeof requestApp>[0] = {}) {
  const { gate, at } = yield* setup
  vi.stubEnv("SPINDLE_GATE_DIR", gate)
  yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()))
  yield* Effect.addFinalizer(() => Effect.ignore(touch(at("release"))))
  const listener = yield* Layer.buildWithScope(
    HttpServerLive({ host: "127.0.0.1", port: 0, gracefulShutdownTimeout: "100 millis" }),
    scope,
  )
  yield* HttpServer.serveEffect(requestApp(options)).pipe(Effect.provideContext(listener), Scope.provide(scope))
  const { address } = Context.get(listener, HttpServer.HttpServer)
  expect.assert("port" in address)
  const { id } = yield* ThreadStore.use((store) => store.createThread({ agentId: "assistant" }))
  const call = (path: string, init?: RequestInit) =>
    Effect.promise(() => fetch(`http://127.0.0.1:${address.port}/threads/${id}/${path}`, init))
  return { at, call, aborted: exists(at("aborted")) }
})

describe("request signal", () => {
  it.live("stays unaborted after a buffered and a streamed 200 are sent whole", () =>
    Effect.gen(function* () {
      const s = yield* listening(yield* Effect.scope)
      yield* touch(s.at("release"))
      const buffered = yield* s.call("fault/resolve")
      expect([buffered.status, yield* text(buffered)]).toStrictEqual([200, "fixture error"])
      const streamed = yield* s.call("deadline")
      expect([streamed.status, yield* text(streamed)]).toStrictEqual([200, "AB"])
      yield* Effect.sleep("200 millis")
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

  it.live("aborts at the deadline and when the server shuts down during the handler", () =>
    Effect.gen(function* () {
      const timed = yield* listening(yield* Effect.scope, { endpointTimeoutMs: 200 })
      const late = yield* timed.call("fault/resolve")
      expect(late.status).toBe(504)
      yield* until("the request signal to abort at the deadline", timed.aborted)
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
