import { Effect, Queue, Stream } from "effect"
import type { Cause, Duration } from "effect"
import { ChildProcess } from "effect/process"
import { platformName } from "#platform"

// M5-1: a WebSocket client in its own process, driven by scripts/ws-client.ts. A test reads what the client saw, one
// event at a time, each within a time limit. The client lives as long as the test's scope.
const script = decodeURIComponent(new URL("../../scripts/ws-client.ts", import.meta.url).pathname)

export type Event =
  | { readonly op: "connected"; readonly port: number }
  | { readonly op: "head"; readonly head: string }
  | { readonly op: "frame"; readonly opcode: number; readonly text?: string; readonly code?: number | null }
  | { readonly op: "paused" }
  | { readonly op: "count"; readonly bytes: number }
  | { readonly op: "closed"; readonly rest: string }

export interface Peer {
  // The client's local port, which names the connection on both sides.
  readonly port: number
  // Writes the text's characters as single bytes, such as a request head.
  readonly write: (bytes: string) => Effect.Effect<void>
  readonly send: (text: string) => Effect.Effect<void>
  // Stops reading the connection, and returns once the client has.
  readonly pause: Effect.Effect<void>
  readonly resume: Effect.Effect<void>
  // The bytes the client has taken from the kernel, including those a paused client has not read.
  readonly count: Effect.Effect<number>
  readonly next: (limit?: Duration.Input) => Effect.Effect<Event>
}

export const connect = Effect.fn(function* (serverPort: number) {
  const commands = yield* Queue.unbounded<Uint8Array, Cause.Done>()
  const events = yield* Queue.unbounded<Event>()
  const err: string[] = []
  const handle = yield* ChildProcess.make(platformName, ["--conditions=spindle-source", script, String(serverPort)], {
    env: { NODE_NO_WARNINGS: "1" },
    extendEnv: true,
    stdin: { stream: Stream.fromQueue(commands), endOnDone: true },
  })
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.splitLines(Stream.decodeText(handle.stdout)), (line) =>
      Queue.offer(events, JSON.parse(line)),
    ),
  )
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.decodeText(handle.stderr), (text) => Effect.sync(() => err.push(text))),
  )
  const command = (value: object) =>
    Effect.asVoid(Queue.offer(commands, new TextEncoder().encode(`${JSON.stringify(value)}\n`)))
  const nextEvent = (limit: Duration.Input = "5 seconds") =>
    Queue.take(events).pipe(
      Effect.timeoutOrElse({
        duration: limit,
        orElse: () => Effect.die(new Error(`the WebSocket client printed nothing more. ${err.join("")}`)),
      }),
    )
  const connected = yield* nextEvent()
  if (connected.op !== "connected") {
    return yield* Effect.die(new Error(`the client did not connect: ${JSON.stringify(connected)}`))
  }
  return {
    port: connected.port,
    write: (bytes) => command({ op: "write", bytes: btoa(bytes) }),
    send: (data) => command({ op: "text", data }),
    pause: Effect.andThen(command({ op: "pause" }), nextEvent()).pipe(
      Effect.flatMap((event) =>
        event.op === "paused" ? Effect.void : Effect.die(new Error(`not paused: ${JSON.stringify(event)}`)),
      ),
    ),
    resume: command({ op: "resume" }),
    count: Effect.andThen(command({ op: "count" }), nextEvent()).pipe(
      Effect.flatMap((event) =>
        event.op === "count"
          ? Effect.succeed(event.bytes)
          : Effect.die(new Error(`no count: ${JSON.stringify(event)}`)),
      ),
    ),
    next: nextEvent,
  } satisfies Peer
})

// It offers permessage-deflate, as browsers do, which client API rule 29 has the server decline.
export const handshake = (path: string) => {
  const key = btoa(String.fromCodePoint(...crypto.getRandomValues(new Uint8Array(16))))
  return `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n\r\n`
}

// Connects and completes the handshake, or dies with the head the server answered.
export const upgrade = Effect.fn(function* (serverPort: number, path = "/") {
  const peer = yield* connect(serverPort)
  yield* peer.write(handshake(path))
  const head = yield* peer.next()
  if (head.op !== "head" || !head.head.startsWith("HTTP/1.1 101 ")) {
    return yield* Effect.die(new Error(`the upgrade was refused: ${JSON.stringify(head)}`))
  }
  return peer
})
