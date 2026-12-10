import { describe, expect } from "@effect/vitest"
import { Effect, Fiber, Latch, Option } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { vi } from "vitest"
import * as platform from "#platform"
import { SqliteLive } from "#platform"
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
  const made: { readonly streams: Streams; readonly slots: connections.Slot[] }[] = []
  const make = connections.makeStreams
  const spy = vi.spyOn(connections, "makeStreams").mockImplementationOnce((...args) => {
    const streams = make(...args)
    const slots: connections.Slot[] = []
    const { reserve } = streams
    const entry = {
      streams: {
        ...streams,
        reserve: (threadId: string) => {
          const slot = reserve(threadId)
          if (slot !== undefined) {
            slots.push(slot)
          }
          return slot
        },
      },
      slots,
    }
    made.push(entry)
    return entry.streams
  })
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))
  return () => {
    const [entry] = made
    expect.assert(entry !== undefined, "serve made its streams")
    return entry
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
      const served = yield* servedStreams
      const s = yield* server({ clock, flags: ["--max-streams", "1"] })
      const peer = yield* openStream(s.port, path(), s.key)
      yield* snapshot(peer, idle)
      const quiescing = yield* Effect.forkChild(served().streams.quiesce(new Set(["mine"])))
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
      const served = yield* servedStreams
      const s = yield* server()
      const { hub } = served().streams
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
      const quiescing = yield* Effect.forkChild(served().streams.quiesce(new Set(["mine"])))
      yield* closeCode(peer, 1000)
      yield* release.open
      yield* peer.write(String.fromCodePoint(0x88, 0x82, 0, 0, 0, 0, 3, 232))
      expect(yield* peer.next()).toMatchObject({ op: "closed" })
      yield* Fiber.join(quiescing).pipe(Effect.timeout("2 seconds"))
      expect(held).toHaveBeenCalledOnce()
      expect(opened).not.toHaveBeenCalled()
    }),
  )

  // M5-3 (audit finding 1): closing with 1000 while opening is still waiting arms the 30s close timer right away,
  // so a stalled peer is cut off at 30s even if opening never returns.
  streamTest(
    "cuts off a lingering close armed during opening after 30 s even when opening does not return",
    Effect.gen(function* () {
      const { clock, timer } = yield* streamClock
      const served = yield* servedStreams
      const s = yield* server({ clock, flags: ["--max-streams", "1"] })
      const { hub } = served().streams
      const entered = Latch.makeUnsafe()
      const release = Latch.makeUnsafe()
      yield* Effect.addFinalizer(() => release.open)
      const { boundary } = hub
      vi.spyOn(hub, "boundary").mockImplementationOnce((connection) =>
        entered.open.pipe(Effect.andThen(release.await), Effect.andThen(boundary(connection))),
      )
      const peer = yield* openStream(s.port, path(), s.key)
      yield* entered.await.pipe(Effect.timeout("2 seconds"))
      const pings = vi.spyOn(platform, "heartbeat")
      yield* Effect.addFinalizer(() => Effect.sync(() => pings.mockRestore()))
      const quiescing = yield* Effect.forkChild(served().streams.quiesce(new Set(["mine"])))
      yield* closeCode(peer, 1000)
      yield* timer.adjust("30 seconds")
      expect(yield* peer.next()).toMatchObject({ op: "closed" })
      expect(pings).not.toHaveBeenCalled()
      yield* Fiber.join(quiescing).pipe(Effect.timeout("2 seconds"))
      yield* snapshot(yield* openStream(s.port, path(), s.key), idle)
    }),
  )

  // M5-3 (audit finding 2): key revocation landing while a lingering deletion close is in progress during opening
  // preserves the close wait instead of releasing the slot before the peer closes.
  streamTest(
    "keeps waiting for peer close when key revocation arrives after deletion quiescence started during opening",
    Effect.gen(function* () {
      const { clock, timer } = yield* streamClock
      const served = yield* servedStreams
      const s = yield* server({ clock })
      const { hub } = served().streams
      const entered = Latch.makeUnsafe()
      const boundaryDone = Latch.makeUnsafe()
      const release = Latch.makeUnsafe()
      yield* Effect.addFinalizer(() => release.open)
      const { boundary } = hub
      vi.spyOn(hub, "boundary").mockImplementationOnce((connection) =>
        entered.open.pipe(
          Effect.andThen(release.await),
          Effect.andThen(boundary(connection)),
          Effect.tap(() => boundaryDone.open),
        ),
      )
      const peer = yield* openStream(s.port, path(), s.key)
      yield* entered.await.pipe(Effect.timeout("2 seconds"))
      const quiescing = yield* Effect.forkChild(served().streams.quiesce(new Set(["mine"])))
      yield* closeCode(peer, 1000)
      const [slot] = served().slots
      expect.assert(slot?.close)
      const revokedClose = Latch.makeUnsafe()
      const { close } = slot
      slot.close = (code, linger) =>
        close(code, linger).pipe(Effect.andThen(Effect.sync(() => code === 1008 && revokedClose.openUnsafe())))
      yield* SqlClient.use((sql) => sql`UPDATE api_keys SET revoked_at = 1 WHERE name = 'alice'`).pipe(
        Effect.provide(SqliteLive({ filename: s.db })),
      )
      yield* timer.adjust("250 millis")
      yield* revokedClose.await.pipe(Effect.timeout("2 seconds"))
      yield* release.open
      yield* boundaryDone.await.pipe(Effect.timeout("2 seconds"))
      expect(yield* Effect.timeoutOption(Fiber.join(quiescing), "50 millis")).toEqual(Option.none())
      yield* peer.write(String.fromCodePoint(0x88, 0x82, 0, 0, 0, 0, 3, 232))
      expect(yield* peer.next()).toMatchObject({ op: "closed" })
      yield* Fiber.join(quiescing).pipe(Effect.timeout("2 seconds"))
    }),
  )
})
