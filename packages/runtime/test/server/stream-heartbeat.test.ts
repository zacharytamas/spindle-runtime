import { describe, expect } from "@effect/vitest"
import { Effect, Fiber, Latch } from "effect"
import { vi } from "vitest"
import * as platform from "#platform"
import * as connections from "#runtime/server/connections.ts"
import type { Streams } from "#runtime/server/connections.ts"
import {
  closeCode,
  idle,
  openStream,
  path,
  server,
  snapshot,
  streamClock,
  streamTest,
} from "#runtime/test/server/stream-fixtures.ts"

// The streams serve makes, so a test can fence a thread as a deletion's quiescence does.
const servedStreams = Effect.gen(function* () {
  const made: Streams[] = []
  const make = connections.makeStreams
  const spy = vi.spyOn(connections, "makeStreams").mockImplementationOnce((...args) => {
    const streams = make(...args)
    made.push(streams)
    return streams
  })
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))
  return () => {
    const [streams] = made
    expect.assert(streams !== undefined, "serve made its streams")
    return streams
  }
})

// Client API design note rule 31: Bun sets no TCP keepalive, so a server ping finds a vanished peer. The test client
// never answers a ping, as a vanished peer would not.
describe("stream heartbeat", () => {
  streamTest(
    "pings a stream and cuts it off when the ping has no pong by the next, freeing its slot",
    Effect.gen(function* () {
      const { clock, timer } = yield* streamClock
      const s = yield* server({ clock, flags: ["--max-streams", "1"] })
      const peer = yield* openStream(s.port, path(), s.key)
      yield* snapshot(peer, idle)
      yield* timer.adjust("30 seconds")
      expect(yield* peer.next()).toMatchObject({ op: "frame", opcode: 9 })
      yield* timer.adjust("30 seconds")
      expect(yield* peer.next()).toMatchObject({ op: "closed" })
      yield* snapshot(yield* openStream(s.port, path(), s.key), idle)
    }),
  )

  // M5-3: a lingering close stops the heartbeat, and a peer that never answers the Close frame is cut off after the
  // close timeout, which frees its slot and ends the deletion's quiescence.
  streamTest(
    "stops pinging a lingering close and cuts off a peer that stalls on the close handshake",
    Effect.gen(function* () {
      const { clock, timer } = yield* streamClock
      const streams = yield* servedStreams
      const s = yield* server({ clock, flags: ["--max-streams", "1"] })
      const peer = yield* openStream(s.port, path(), s.key)
      yield* snapshot(peer, idle)
      const quiescing = yield* Effect.forkChild(streams().quiesce(new Set(["mine"])))
      yield* closeCode(peer, 1000)
      const pings = vi.spyOn(platform, "heartbeat")
      yield* Effect.addFinalizer(() => Effect.sync(() => pings.mockRestore()))
      yield* timer.adjust("30 seconds")
      expect(yield* peer.next()).toMatchObject({ op: "closed" })
      expect(pings).not.toHaveBeenCalled()
      yield* Fiber.join(quiescing).pipe(Effect.timeout("2 seconds"))
      yield* snapshot(yield* openStream(s.port, path(), s.key), idle)
    }),
  )

  // M5-3: a deletion's fence that lands while opening reads the boundary sends no snapshot and never opens the hub.
  streamTest(
    "closes with 1000 without a snapshot when quiescence fences a stream during its opening",
    Effect.gen(function* () {
      const streams = yield* servedStreams
      const s = yield* server()
      const { hub } = streams()
      const entered = Latch.makeUnsafe()
      const release = Latch.makeUnsafe()
      yield* Effect.addFinalizer(() => release.open)
      const { boundary } = hub
      const held = vi
        .spyOn(hub, "boundary")
        .mockImplementationOnce((connection) =>
          entered.open.pipe(Effect.andThen(release.await), Effect.andThen(boundary(connection))),
        )
      const opened = vi.spyOn(hub, "open")
      const peer = yield* openStream(s.port, path(), s.key)
      yield* entered.await.pipe(Effect.timeout("2 seconds"))
      const quiescing = yield* Effect.forkChild(streams().quiesce(new Set(["mine"])))
      yield* closeCode(peer, 1000)
      yield* release.open
      yield* peer.write(String.fromCodePoint(0x88, 0x82, 0, 0, 0, 0, 3, 232))
      expect(yield* peer.next()).toMatchObject({ op: "closed" })
      yield* Fiber.join(quiescing).pipe(Effect.timeout("2 seconds"))
      expect(held).toHaveBeenCalledOnce()
      expect(opened).not.toHaveBeenCalled()
    }),
  )
})
