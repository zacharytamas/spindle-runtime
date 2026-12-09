import { describe, expect } from "@effect/vitest"
import { Effect } from "effect"
import {
  idle,
  openStream,
  path,
  server,
  snapshot,
  streamClock,
  streamTest,
} from "#runtime/test/server/stream-fixtures.ts"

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
})
