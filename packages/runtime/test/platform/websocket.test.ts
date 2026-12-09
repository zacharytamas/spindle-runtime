import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Exit, FileSystem, Layer, Queue, Scope } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import type { Socket } from "effect/socket"
import { HttpServerLive, outboundBytes, PlatformLive, platformName } from "#platform"
import { connect, handshake, type Peer, upgrade } from "#runtime/test/server/socket.ts"

// M5-1, the WebSocket spike: an echo app served through HttpServerLive answers the brief's questions on each runtime.
interface Opened {
  readonly request: HttpServerRequest.HttpServerRequest
  readonly writer: Socket.Writer
}
const refusal = { error: { code: "unauthenticated", message: "Authentication required." } }

// A plain request gets 200 once its body is read, /refused gets a JSON 401 instead of a handshake, and an upgraded
// connection answers each frame with the type the reader gave it and its text.
const echo = (opened: Queue.Queue<Opened>) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.url === "/refused") return HttpServerResponse.jsonUnsafe(refusal, { status: 401 })
    if (request.headers.upgrade === undefined) return HttpServerResponse.text(`ok ${(yield* request.text).length}`)
    const socket = yield* request.upgrade
    const writer = yield* socket.writer
    const reader = yield* socket.reader
    yield* Queue.offer(opened, { request, writer })
    for (;;) {
      for (const frame of yield* reader.pull) yield* writer.write(`${typeof frame}:${String(frame)}`)
    }
  }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty()))

type ServeOptions = Omit<Parameters<typeof HttpServerLive>[0], "port" | "host" | "gracefulShutdownTimeout">
const serve = Effect.fn(function* (options: ServeOptions = { websocket: { maxPayload: 4096 } }) {
  const opened = yield* Queue.unbounded<Opened>()
  const server = yield* Layer.build(
    HttpServerLive({ port: 0, host: "127.0.0.1", gracefulShutdownTimeout: "1 second", ...options }),
  )
  yield* HttpServer.serveEffect(echo(opened)).pipe(Effect.provideContext(server))
  const address = HttpServer.formatAddress(Context.get(server, HttpServer.HttpServer).address)
  return { port: Number(new URL(address).port), opened: Queue.take(opened) }
})

const settles = (what: string, done: () => boolean) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 250; tries++) {
      if (done()) return
      yield* Effect.sleep("20 millis")
    }
    return yield* Effect.die(new Error(`timed out waiting for ${what}`))
  })

// Whether the socket from local to remote on 127.0.0.1 has SO_KEEPALIVE. Linux arms its keepalive timer, which
// /proc/net/tcp reports as timer 02, on an idle socket. macOS has no /proc, and its lsof prints the option.
const keepAlive = Effect.fn(function* (local: number, remote: number) {
  const fs = yield* FileSystem.FileSystem
  const hex = (port: number) => `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`
  if (yield* fs.exists("/proc/net/tcp")) {
    const rows = (yield* fs.readFileString("/proc/net/tcp")).split("\n").map((row) => row.trim().split(/\s+/))
    const row = rows.find(([, from, to]) => from === hex(local) && to === hex(remote))
    expect.assert(row, `no row for ${local} to ${remote}`)
    return row[5]?.startsWith("02:") === true
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const lines = (yield* spawner.string(ChildProcess.make("lsof", ["-nP", `-iTCP:${local}`, "-T", "f"]))).split("\n")
  const line = lines.find((text) => text.includes(`127.0.0.1:${local}->127.0.0.1:${remote} `))
  expect.assert(line, `no socket for ${local} to ${remote} in ${lines.join("\n")}`)
  return /\bKEEPALIVE\b/.test(line)
})

const echoes = (peer: Peer, text: string) =>
  Effect.andThen(peer.send(text), peer.next()).pipe(
    Effect.map((event) => expect(event).toEqual({ op: "frame", opcode: 1, text: `string:${text}` })),
  )
type Services = Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
const live = <A, E>(name: string, body: Effect.Effect<A, E, Services>, skip = false) =>
  it.live.skipIf(skip)(name, () => body.pipe(Effect.scoped, Effect.provide(PlatformLive)), 20_000)

describe("a WebSocket served through HttpServerLive", () => {
  live(
    "upgrades, and the reader reads a text frame as a string",
    Effect.gen(function* () {
      const { port } = yield* serve()
      yield* echoes(yield* upgrade(port), "hi")
    }),
  )

  live(
    "answers a JSON 401 before the handshake",
    Effect.gen(function* () {
      const { port } = yield* serve()
      const peer = yield* connect(port)
      yield* peer.write(handshake("/refused"))
      const head = yield* peer.next()
      expect(head).toMatchObject({ op: "head", head: expect.stringMatching(/^HTTP\/1\.1 401 /) })
      expect(head.op === "head" && head.head.toLowerCase()).toContain("content-type: application/json")
      const closed = yield* peer.next()
      expect(closed.op === "closed" && JSON.parse(closed.rest)).toEqual(refusal)
    }),
  )

  live(
    "closes an open connection with 1001 at shutdown",
    Effect.gen(function* () {
      // A child of the test's scope, so a failed assertion still closes the server.
      const scope = yield* Scope.fork(yield* Effect.scope)
      const { port } = yield* serve().pipe(Scope.provide(scope))
      const peer = yield* upgrade(port)
      yield* Scope.close(scope, Exit.void)
      expect(yield* peer.next()).toEqual({ op: "frame", opcode: 8, code: 1001 })
    }),
  )

  // Question 1. Bun fails it: its WebSocket writes beneath the node:http socket object, whose writableLength stays 0.
  live(
    "counts the bytes the peer has not read, which grow with each frame and fall to 0 as it drains",
    Effect.gen(function* () {
      const { port, opened } = yield* serve()
      const peer = yield* upgrade(port)
      const { request, writer } = yield* opened
      yield* peer.pause
      const frame = "x".repeat(64 * 1024)
      const counts: Array<number> = []
      while (counts.length < 256 && (counts.at(-1) ?? 0) < 1024 * 1024) {
        yield* writer.write(frame)
        counts.push(outboundBytes(request))
      }
      const growing = counts.slice(counts.findIndex((count) => count > 0))
      expect(growing.at(-1)).toBeGreaterThanOrEqual(1024 * 1024)
      expect(growing.filter((count, at) => at > 0 && count <= (growing[at - 1] ?? 0))).toEqual([])
      yield* peer.resume
      for (const _ of counts) expect(yield* peer.next()).toEqual({ op: "frame", opcode: 1, text: frame })
      yield* settles("the outbound count to reach 0", () => outboundBytes(request) === 0)
    }),
    platformName === "bun",
  )

  // Question 2.
  live(
    "closes a connection whose client frame passes maxPayload with 1009, and keeps serving",
    Effect.gen(function* () {
      const { port } = yield* serve()
      const peer = yield* upgrade(port)
      yield* echoes(peer, "y".repeat(4096))
      yield* peer.send("y".repeat(4097))
      expect(yield* peer.next()).toEqual({ op: "frame", opcode: 8, code: 1009 })
      expect(yield* peer.next()).toEqual({ op: "closed", rest: "" })
      yield* echoes(yield* upgrade(port), "still serving")
    }),
  )

  // Question 3, first half. Each control connection shows that one timeout is live while the upgraded one sits idle.
  live(
    "keeps an idle upgraded connection past the keep-alive, headers, and request timeouts",
    Effect.gen(function* () {
      const timeouts = {
        keepAliveTimeout: 100,
        headersTimeout: 200,
        requestTimeout: 300,
        connectionsCheckingInterval: 20,
      }
      const { port } = yield* serve({ websocket: { maxPayload: 4096 }, httpTimeouts: timeouts })
      const peer = yield* upgrade(port)
      const controls = [
        ["GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", "200"],
        ["GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n", "408"],
        ["POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 10\r\n\r\nabc", "408"],
      ] as const
      yield* Effect.forEach(
        controls,
        Effect.fnUntraced(function* ([request, status]) {
          const control = yield* connect(port)
          yield* control.write(request)
          expect(yield* control.next()).toMatchObject({
            op: "head",
            head: expect.stringContaining(`HTTP/1.1 ${status} `),
          })
          expect(yield* control.next()).toMatchObject({ op: "closed" })
        }),
        { concurrency: "unbounded" },
      )
      yield* echoes(peer, "still open")
    }),
  )

  // Question 3, second half. Bun fails it: its node:http sets no SO_KEEPALIVE, from the server option or setKeepAlive.
  live(
    "enables TCP keepalive on the upgraded connection's socket",
    Effect.gen(function* () {
      const { port } = yield* serve()
      const peer = yield* upgrade(port)
      expect(yield* keepAlive(port, peer.port)).toBe(true)
      // The client's end of the same connection never asked for keepalive, so the probe can read false.
      expect(yield* keepAlive(peer.port, port)).toBe(false)
    }),
    platformName === "bun",
  )
})
