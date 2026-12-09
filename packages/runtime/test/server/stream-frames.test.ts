import { describe, expect } from "@effect/vitest"
import { Deferred, Effect } from "effect"
import { vi } from "vitest"
import * as platform from "#platform"
import { CONTROL_POLL } from "#runtime/execution/abort-link.ts"
import { external } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { query, stored, until } from "#runtime/test/cli/processes.ts"
import { connect } from "#runtime/test/server/socket.ts"
import {
  accepted,
  bearer,
  closeCode,
  frame,
  head,
  idle,
  openStream,
  path,
  prefix,
  refused,
  server,
  snapshot,
  streamClock,
  streamTest,
  withTicket,
} from "#runtime/test/server/stream-fixtures.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"

const pong = { op: "frame", opcode: 1, text: "stream_pong" }
const mib = 1024 * 1024
const failed = (db: string, reason: string) =>
  query(db, "UPDATE threads SET run_state='failed', run_reason=?, run_since=765 WHERE id='mine'", [reason])

describe("stream frames", () => {
  streamTest(
    "projects the stored status into the first text frame of each connection",
    Effect.gen(function* () {
      const s = yield* server()
      yield* snapshot(yield* openStream(s.port, path(), s.key), idle)
      const marker = "classified-status-value"
      yield* ThreadStore.use((store) => store.setEnv("mine", "FAILURE_DETAIL", marker, "secret", external)).pipe(
        Effect.provide(storeAt(s.db)),
      )
      yield* failed(s.db, `reason: ${marker}`)
      const wire = yield* snapshot(yield* openStream(s.port, path(), s.key), {
        state: "failed",
        since: 765,
        reason: "reason: [redacted]",
      })
      expect(wire).not.toContain(marker)
    }),
  )

  streamTest(
    "answers only the sender's exact text ping and leaves execution untouched",
    Effect.gen(function* () {
      const s = yield* server()
      const before = yield* stored(s.db, "mine")
      yield* query(s.db, "CREATE TABLE observed_run_changes(thread_id TEXT)")
      yield* query(
        s.db,
        `CREATE TRIGGER observe_run AFTER UPDATE ON threads
        WHEN OLD.run_state IS NOT NEW.run_state OR OLD.run_since IS NOT NEW.run_since
          OR OLD.run_reason IS NOT NEW.run_reason OR OLD.flow_id IS NOT NEW.flow_id
        BEGIN INSERT INTO observed_run_changes VALUES (NEW.id); END`,
      )
      const sender = yield* openStream(s.port, path(), s.key)
      const other = yield* openStream(s.port, path(), s.key)
      yield* snapshot(sender, idle)
      yield* snapshot(other, idle)
      yield* sender.send("stream_ping ")
      yield* sender.send(JSON.stringify("stream_ping"))
      yield* sender.write(frame(2, "stream_ping"))
      yield* sender.send("stream_ping")
      expect(yield* sender.next()).toEqual(pong)
      // Once the ordered ping has been handled, both queues must be quiet: no broadcast or replies to ignored frames.
      for (const peer of [sender, other]) {
        expect(yield* peer.next().pipe(Effect.timeoutOption("150 millis"))).toMatchObject({ _tag: "None" })
      }
      expect(yield* stored(s.db, "mine")).toEqual(before)
      expect(yield* query(s.db, "SELECT * FROM observed_run_changes")).toEqual([])
    }),
  )

  streamTest(
    "keeps the upgraded reader alive past the HTTP request deadline",
    Effect.gen(function* () {
      const { clock, timer } = yield* streamClock
      const s = yield* server({ clock, flags: ["--endpoint-timeout", "0.1"] })
      const peer = yield* openStream(s.port, path(), s.key)
      yield* snapshot(peer, idle)
      yield* timer.adjust("1 second")
      yield* peer.send("stream_ping")
      expect(yield* peer.next()).toEqual(pong)
    }),
  )

  streamTest(
    "accepts 4096 client bytes and closes on 4097 with 1009",
    Effect.gen(function* () {
      const s = yield* server()
      const peer = yield* openStream(s.port, path(), s.key)
      yield* snapshot(peer, idle)
      yield* peer.send("x".repeat(4096))
      yield* peer.send("stream_ping")
      expect(yield* peer.next()).toEqual(pong)
      yield* peer.send("x".repeat(4097))
      yield* closeCode(peer, 1009)
    }),
  )

  streamTest(
    "sends a complete 5 MiB text snapshot when nothing is buffered",
    Effect.gen(function* () {
      const s = yield* server()
      const status = { state: "failed", since: 765, reason: "" }
      const overhead = JSON.stringify({ type: "thread_status", status }).length
      const reason = "x".repeat(5 * mib - overhead)
      yield* failed(s.db, reason)
      const peer = yield* openStream(s.port, path(), s.key)
      const event = yield* peer.next()
      expect.assert(event.op === "frame" && event.opcode === 1 && typeof event.text === "string")
      expect(event.text).toHaveLength(5 * mib)
      const value = JSON.parse(event.text)
      expect(value.type).toBe("thread_status")
      expect(value.status.reason).toBe(reason)
    }),
  )

  streamTest(
    "allows an exact 4 MiB total and closes when a pong would exceed it by one byte",
    Effect.gen(function* () {
      const s = yield* server()
      const peer = yield* openStream(s.port, path(), s.key)
      yield* snapshot(peer, idle)
      // Pin the two adjacent totals that a kernel buffer cannot reliably reproduce on demand.
      const spy = vi.spyOn(platform, "outboundBytes").mockReturnValue(4 * mib - "stream_pong".length)
      yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))
      yield* peer.send("stream_ping")
      expect(yield* peer.next()).toEqual(pong)
      spy.mockReturnValue(4 * mib - "stream_pong".length + 1)
      yield* peer.send("stream_ping")
      yield* closeCode(peer, 1013)
    }),
  )

  streamTest(
    "closes a paused reader with 1013 when its next pong would exceed 4 MiB",
    Effect.gen(function* () {
      const s = yield* server()
      yield* snapshot(yield* openStream(s.port, path(), s.key), idle)
      // Pause before sending the request, so the first, oversized snapshot fills the real socket buffer.
      // Observe its actual gauge when the server tries the pong; then resume to read the queued snapshot and close.
      const observed = yield* Deferred.make<Parameters<typeof platform.outboundBytes>[0]>()
      const overflow = yield* Deferred.make<undefined>()
      const gauge = platform.outboundBytes
      const spy = vi.spyOn(platform, "outboundBytes").mockImplementation((request) => {
        Deferred.doneUnsafe(observed, Effect.succeed(request))
        const bytes = gauge(request)
        if (bytes + "stream_pong".length > 4 * mib) {
          Deferred.doneUnsafe(overflow, Effect.undefined)
        }
        return bytes
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))
      yield* failed(s.db, "x".repeat(16 * mib))
      const slow = yield* connect(s.port)
      yield* slow.pause
      yield* slow.write(head(path(), s.key))
      const request = yield* Deferred.await(observed).pipe(Effect.timeout("5 seconds"))
      yield* until(
        "the paused reader to back up",
        Effect.sync(() => gauge(request) > 4 * mib),
      ).pipe(Effect.timeout("5 seconds"))
      yield* slow.send("stream_ping")
      yield* Deferred.await(overflow).pipe(Effect.timeout("5 seconds"))
      yield* slow.resume
      yield* accepted(slow)
      const first = yield* slow.next()
      expect.assert(first.op === "frame" && first.opcode === 1)
      expect(first.text?.length).toBeGreaterThan(16 * mib)
      yield* closeCode(slow, 1013)
    }),
  )

  streamTest(
    "one control poll after a wall-clock rollback closes revoked streams and discards unused tickets",
    Effect.gen(function* () {
      const { clock, timer, wall } = yield* streamClock
      const s = yield* server({ clock })
      const bob = yield* s.add("bob")
      const bearer = yield* openStream(s.port, path(), s.key)
      yield* snapshot(bearer, idle)
      const ticket = yield* openStream(s.port, withTicket(yield* s.issue()))
      yield* snapshot(ticket, idle)
      const unused = yield* s.issue()
      const ticketOnly = yield* s.issue(path("theirs"), bob)
      yield* timer.adjust(CONTROL_POLL)
      yield* bearer.send("stream_ping")
      expect(yield* bearer.next()).toEqual(pong)
      yield* wall.setTime(wall.currentTimeMillisUnsafe() - 86_400_000)
      yield* query(s.db, "UPDATE api_keys SET revoked_at=?", [wall.currentTimeMillisUnsafe() * 1000])
      yield* timer.adjust(CONTROL_POLL)
      for (const peer of [bearer, ticket]) {
        yield* closeCode(peer, 1008)
      }
      // Restore the digests only in this fixture. A lazy active-key check would now accept any ticket the poll left behind.
      yield* query(s.db, "UPDATE api_keys SET revoked_at=NULL")
      yield* snapshot(yield* openStream(s.port, path(), s.key), idle)
      yield* refused(s.port, head(withTicket(unused)), 401)
      yield* refused(s.port, head(withTicket(ticketOnly, path("theirs"))), 401)
    }),
  )

  streamTest(
    "graceful serve shutdown closes every stream with 1001",
    Effect.gen(function* () {
      const s = yield* server()
      const peers = [yield* openStream(s.port, path(), s.key), yield* openStream(s.port, path(), s.key)]
      for (const peer of peers) {
        yield* snapshot(peer, idle)
      }
      yield* s.stop
      for (const peer of peers) {
        yield* closeCode(peer, 1001)
        yield* peer.write(frame(8, String.fromCodePoint(3, 233)))
      }
      yield* s.exit.pipe(Effect.timeout("5 seconds"))
    }),
  )

  streamTest(
    "stopping an idle thread sends no stream frame",
    Effect.gen(function* () {
      const s = yield* server()
      const peer = yield* openStream(s.port, path(), s.key)
      yield* snapshot(peer, idle)
      const response = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${s.port}${prefix}/threads/mine/stop`, {
          method: "POST",
          headers: bearer(s.key),
        }),
      )
      expect(response.status).toBe(200)
      yield* peer.send("stream_ping")
      expect(yield* peer.next()).toEqual(pong)
    }),
  )
})
