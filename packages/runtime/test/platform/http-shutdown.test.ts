import { describe, expect, it } from "@effect/vitest"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpServerLive, PlatformLive } from "#platform"
import { responses } from "#runtime/test/server/live.ts"
import { connect } from "#runtime/test/server/socket.ts"

describe("HttpServerLive graceful shutdown", () => {
  it.live(
    "drains a concurrent backpressured 8 MiB response completely when another response finishes during shutdown",
    () =>
      Effect.gen(function* () {
        const payload = new Uint8Array(8 * 1024 * 1024).fill(7)
        const bigEntered = yield* Deferred.make<undefined>()
        const releaseBig = yield* Deferred.make<undefined>()
        const fastEntered = yield* Deferred.make<undefined>()
        const releaseFast = yield* Deferred.make<undefined>()

        yield* Effect.addFinalizer(() =>
          Effect.all([Deferred.succeed(releaseBig, undefined), Deferred.succeed(releaseFast, undefined)], {
            concurrency: "unbounded",
            discard: true,
          }),
        )

        const app = Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          if (request.url === "/big") {
            yield* Deferred.succeed(bigEntered, undefined)
            yield* Deferred.await(releaseBig)
            return HttpServerResponse.uint8Array(payload)
          }
          if (request.url === "/fast") {
            yield* Deferred.succeed(fastEntered, undefined)
            yield* Deferred.await(releaseFast)
            return HttpServerResponse.text("fast")
          }
          return HttpServerResponse.text("idle")
        })

        const serverScope = yield* Scope.fork(yield* Effect.scope)
        const port = yield* Effect.gen(function* () {
          const server = yield* Layer.build(
            HttpServerLive({ port: 0, host: "127.0.0.1", gracefulShutdownTimeout: "5 seconds" }),
          )
          yield* HttpServer.serveEffect(app).pipe(Effect.provideContext(server))
          const address = HttpServer.formatAddress(Context.get(server, HttpServer.HttpServer).address)
          return Number(new URL(address).port)
        }).pipe(Scope.provide(serverScope))

        const idle = yield* Effect.promise(() => fetch(`http://127.0.0.1:${port}/idle`))
        expect([idle.status, yield* Effect.promise(() => idle.text())]).toStrictEqual([200, "idle"])

        const bigPeer = yield* connect(port)
        yield* bigPeer.write("GET /big HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n")
        yield* Deferred.await(bigEntered)
        yield* bigPeer.pause

        const fastFiber = yield* Effect.forkScoped(
          Effect.promise(() => fetch(`http://127.0.0.1:${port}/fast`).then((response) => response.text())),
        )
        yield* Deferred.await(fastEntered)

        const closing = yield* Effect.forkScoped(Scope.close(serverScope, Exit.void))
        yield* Effect.sleep("50 millis")

        yield* Deferred.succeed(releaseBig, undefined)
        yield* Effect.sleep("50 millis")

        yield* Deferred.succeed(releaseFast, undefined)
        expect(yield* Fiber.join(fastFiber)).toBe("fast")
        yield* Effect.sleep("50 millis")

        const started = performance.now()
        yield* bigPeer.resume
        const head = yield* bigPeer.next("15 seconds")
        expect(head.op).toBe("head")
        if (head.op === "head") {
          expect(head.head.startsWith("HTTP/1.1 200 ")).toBe(true)
        }
        const closed = yield* bigPeer.next("15 seconds")
        expect(closed.op).toBe("closed")
        if (closed.op === "closed") {
          expect(closed.rest).toHaveLength(payload.byteLength)
        }
        yield* Fiber.join(closing)
        expect(performance.now() - started).toBeLessThan(2000)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )

  it.live(
    "delivers both pipelined responses that entered before shutdown before closing the socket",
    () =>
      Effect.gen(function* () {
        const firstEntered = yield* Deferred.make<undefined>()
        const releaseFirst = yield* Deferred.make<undefined>()
        const secondEntered = yield* Deferred.make<undefined>()
        const releaseSecond = yield* Deferred.make<undefined>()

        yield* Effect.addFinalizer(() =>
          Effect.all([Deferred.succeed(releaseFirst, undefined), Deferred.succeed(releaseSecond, undefined)], {
            concurrency: "unbounded",
            discard: true,
          }),
        )

        const app = Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          if (request.url === "/first") {
            yield* Deferred.succeed(firstEntered, undefined)
            yield* Deferred.await(releaseFirst)
            return HttpServerResponse.text("first")
          }
          if (request.url === "/second") {
            yield* Deferred.succeed(secondEntered, undefined)
            yield* Deferred.await(releaseSecond)
            return HttpServerResponse.text("second")
          }
          return HttpServerResponse.text("unexpected")
        })

        const serverScope = yield* Scope.fork(yield* Effect.scope)
        const port = yield* Effect.gen(function* () {
          const server = yield* Layer.build(
            HttpServerLive({ port: 0, host: "127.0.0.1", gracefulShutdownTimeout: "5 seconds" }),
          )
          yield* HttpServer.serveEffect(app).pipe(Effect.provideContext(server))
          const address = HttpServer.formatAddress(Context.get(server, HttpServer.HttpServer).address)
          return Number(new URL(address).port)
        }).pipe(Scope.provide(serverScope))

        const peer = yield* connect(port)
        yield* peer.write(
          "GET /first HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\nGET /second HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n",
        )
        yield* Effect.all([Deferred.await(firstEntered), Deferred.await(secondEntered)], { concurrency: "unbounded" })

        const closing = yield* Effect.forkScoped(Scope.close(serverScope, Exit.void))
        yield* Effect.sleep("50 millis")

        yield* Deferred.succeed(releaseFirst, undefined)
        yield* Effect.sleep("50 millis")

        const started = performance.now()
        yield* Deferred.succeed(releaseSecond, undefined)

        const head = yield* peer.next("10 seconds")
        const closed = yield* peer.next("10 seconds")
        expect([head.op, closed.op]).toStrictEqual(["head", "closed"])
        if (head.op === "head" && closed.op === "closed") {
          expect(responses(`${head.head}\r\n\r\n${closed.rest}`)).toMatchObject([
            { status: "200", body: "first" },
            { status: "200", body: "second" },
          ])
        }
        yield* Fiber.join(closing)
        expect(performance.now() - started).toBeLessThan(2000)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )
})
