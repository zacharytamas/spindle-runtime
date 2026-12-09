import { describe, expect, it } from "@effect/vitest"
import { Context, Duration, Effect, Exit, FileSystem, Layer, Queue, Scope } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import type { Socket } from "effect/socket"
import { HttpServerLive, outboundBytes, PlatformLive, platformName } from "#platform"
import { connect, handshake, upgrade } from "#runtime/test/server/socket.ts"
import type { Peer } from "#runtime/test/server/socket.ts"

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
    if (request.url === "/refused") {
      return HttpServerResponse.jsonUnsafe(refusal, { status: 401 })
    }
    if (request.headers.upgrade === undefined) {
      return HttpServerResponse.text(`ok ${(yield* request.text).length}`)
    }
    const socket = yield* request.upgrade
    const writer = yield* socket.writer
    const reader = yield* socket.reader
    yield* Queue.offer(opened, { request, writer })
    for (;;) {
      for (const frame of yield* reader.pull) {
        yield* writer.write(`${typeof frame}:${String(frame)}`)
      }
    }
  }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty()))

type ServeOptions = Omit<Parameters<typeof HttpServerLive>[0], "port" | "host" | "gracefulShutdownTimeout">
const serve = Effect.fn(function* (options?: ServeOptions) {
  const opened = yield* Queue.unbounded<Opened>()
  const server = yield* Layer.build(
    HttpServerLive({
      port: 0,
      host: "127.0.0.1",
      gracefulShutdownTimeout: "1 second",
      ...(options ?? { websocket: { maxPayload: 4096 } }),
    }),
  )
  yield* HttpServer.serveEffect(echo(opened)).pipe(Effect.provideContext(server))
  const address = HttpServer.formatAddress(Context.get(server, HttpServer.HttpServer).address)
  return { port: Number(new URL(address).port), opened: Queue.take(opened) }
})

const settles = (what: string, done: () => boolean) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 250; tries++) {
      if (done()) {
        return
      }
      yield* Effect.sleep("20 millis")
    }
    return yield* Effect.die(new Error(`timed out waiting for ${what}`))
  })

// The socket from local to remote on 127.0.0.1 as its kernel holds it: whether it has SO_KEEPALIVE, and the bytes in its
// send and receive queues. Linux arms its keepalive timer, which /proc/net/tcp reports as timer 02, on an idle socket.
// macOS has no /proc, and its lsof prints the option and both queues.
const tcp = Effect.fn(function* (local: number, remote: number) {
  const fs = yield* FileSystem.FileSystem
  const hex = (port: number) => `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`
  if (yield* fs.exists("/proc/net/tcp")) {
    const rows = (yield* fs.readFileString("/proc/net/tcp")).split("\n").map((row) => row.trim().split(/\s+/u))
    const row = rows.find(([, from, to]) => from === hex(local) && to === hex(remote))
    expect.assert(row, `no row for ${local} to ${remote}`)
    const [send = "", receive = ""] = (row[4] ?? "").split(":")
    const keepAlive = row[5]?.startsWith("02:") === true
    return { keepAlive, sendQueue: Number.parseInt(send, 16), receiveQueue: Number.parseInt(receive, 16) }
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const lines = (yield* spawner.string(ChildProcess.make("lsof", ["-nP", `-iTCP:${local}`, "-T", "fq"]))).split("\n")
  const line = lines.find((text) => text.includes(`127.0.0.1:${local}->127.0.0.1:${remote} `))
  expect.assert(line, `no socket for ${local} to ${remote} in ${lines.join("\n")}`)
  const queue = (name: string) => Number(new RegExp(`\\b${name}=(\\d+)`, "u").exec(line)?.[1])
  return { keepAlive: /\bKEEPALIVE\b/u.test(line), sendQueue: queue("QS"), receiveQueue: queue("QR") }
})

// Every byte sent is in one of four places: read by the client, in the client's receive queue, in the server's send
// queue, or still with the server's WebSocket. So the count must equal what the first three leave of the bytes sent.
// It may never run under. Node's count may run over: writableLength holds a write until it completes, and libuv's one
// write can carry every frame buffered behind it, so the part the kernel has taken still counts. That ran from 7 KB to
// 245 KB on macOS, and Bun ran exact, so the test allows half the count over, which still fails a doubled count. macOS
// grows both queues while the client sits paused, so the comparison waits for a count that holds still across a look at
// both queues, and sends another frame each time it moves.
const matchesKernel = Effect.fn(function* (options: {
  readonly port: number
  readonly peerPort: number
  // The bytes the client has taken from the kernel since the frames began.
  readonly read: Effect.Effect<number>
  readonly counted: () => number
  readonly send: Effect.Effect<void, Socket.SocketError>
  readonly sent: () => number
}) {
  const { port, peerPort, read, counted, send, sent } = options
  for (let tries = 0; tries < 64; tries++) {
    const before = counted()
    const taken = yield* read
    const [server, client] = yield* Effect.all([tcp(port, peerPort), tcp(peerPort, port)], { concurrency: 2 })
    if (counted() === before && before >= 1024 * 1024) {
      const over = before - (sent() - taken - client.receiveQueue - server.sendQueue)
      expect(over).toBeGreaterThanOrEqual(0)
      return expect(over).toBeLessThan(before / 2)
    }
    yield* send
  }
  return yield* Effect.die(new Error("the count never held still"))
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
    "upgrades without compression, and the reader reads a text frame as a string",
    Effect.gen(function* () {
      const { port } = yield* serve()
      const peer = yield* connect(port)
      // The handshake offers permessage-deflate, and rule 29 turns it down.
      yield* peer.write(handshake("/"))
      const head = yield* peer.next()
      expect(head).toMatchObject({ op: "head", head: expect.stringMatching(/^HTTP\/1\.1 101 /u) })
      expect(head.op === "head" && head.head.toLowerCase()).not.toContain("sec-websocket-extensions")
      yield* echoes(peer, "hi")
    }),
  )

  live(
    "answers a JSON 401 before the handshake",
    Effect.gen(function* () {
      const { port } = yield* serve()
      const peer = yield* connect(port)
      yield* peer.write(handshake("/refused"))
      const head = yield* peer.next()
      expect(head).toMatchObject({ op: "head", head: expect.stringMatching(/^HTTP\/1\.1 401 /u) })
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

  // Question 1. The count comes from the WebSocket that ws, or Bun's shim of it, hands the upgraded socket, so this
  // test also pins that hook on each runtime.
  live(
    "counts the bytes the peer has not read, which grow with each frame and fall to 0 as it drains",
    Effect.gen(function* () {
      const { port, opened } = yield* serve()
      const peer = yield* upgrade(port)
      const { request, writer } = yield* opened
      // A second connection that keeps reading keeps a count of its own.
      const reading = yield* upgrade(port)
      const other = yield* opened
      yield* peer.pause
      // The client has read the handshake's response, which the bytes sent below leave out.
      const handshakeBytes = yield* peer.count
      const frame = "x".repeat(64 * 1024)
      // A server frame of 64 KiB has a 10-byte header: 2 bytes, then the payload length in 8.
      const wire = frame.length + 10
      const counts: number[] = []
      const send = Effect.andThen(
        writer.write(frame),
        Effect.sync(() => counts.push(outboundBytes(request))),
      )
      while (counts.length < 256 && (counts.at(-1) ?? 0) < 1024 * 1024) {
        yield* send
      }
      const growing = counts.slice(counts.findIndex((count) => count > 0))
      expect(growing.at(-1)).toBeGreaterThanOrEqual(1024 * 1024)
      // Bun's count can fall while its kernel still takes bytes, so only Node's must rise with every frame.
      if (platformName === "node") {
        expect(growing.filter((count, at) => at > 0 && count <= (growing[at - 1] ?? 0))).toEqual([])
      }
      yield* matchesKernel({
        port,
        peerPort: peer.port,
        read: Effect.map(peer.count, (bytes) => bytes - handshakeBytes),
        counted: () => outboundBytes(request),
        send,
        sent: () => counts.length * wire,
      })
      expect(outboundBytes(other.request)).toBe(0)
      yield* echoes(reading, "still reading")
      yield* peer.resume
      for (const _ of counts) {
        expect(yield* peer.next()).toEqual({ op: "frame", opcode: 1, text: frame })
      }
      yield* settles("the outbound count to reach 0", () => outboundBytes(request) === 0)
    }),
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

  // Question 3, first half. Each control connection shows that one timeout is live while the upgraded one sits idle. The
  // headers control must close halfway to the request timeout, so it is the headers timeout that closes it.
  live(
    "keeps an idle upgraded connection past the keep-alive, headers, and request timeouts",
    Effect.gen(function* () {
      const timeouts = {
        keepAliveTimeout: 100,
        headersTimeout: 200,
        requestTimeout: 1000,
        connectionsCheckingInterval: 20,
      }
      const { port } = yield* serve({ websocket: { maxPayload: 4096 }, httpTimeouts: timeouts })
      const peer = yield* upgrade(port)
      const controls = [
        ["GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", "200", Infinity],
        ["GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n", "408", (timeouts.headersTimeout + timeouts.requestTimeout) / 2],
        ["POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 10\r\n\r\nabc", "408", Infinity],
      ] as const
      yield* Effect.forEach(
        controls,
        Effect.fnUntraced(function* ([request, status, before]) {
          const control = yield* connect(port)
          const [elapsed, head] = yield* Effect.timed(Effect.andThen(control.write(request), control.next()))
          expect(head).toMatchObject({ op: "head", head: expect.stringContaining(`HTTP/1.1 ${status} `) })
          expect(Duration.toMillis(elapsed)).toBeLessThan(before)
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
      expect((yield* tcp(port, peer.port)).keepAlive).toBe(true)
      // The client's end of the same connection never asked for keepalive, so the probe can read false.
      expect((yield* tcp(peer.port, port)).keepAlive).toBe(false)
    }),
    platformName === "bun",
  )
})
