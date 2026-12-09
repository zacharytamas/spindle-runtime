import { describe, expect } from "@effect/vitest"
import { Deferred, Effect } from "effect"
import { sha256Hex } from "#platform"
import { query, setupWithPrefix, spindle } from "#runtime/test/cli/processes.ts"
import { endpointFixture as fixture, json } from "#runtime/test/server/app.ts"
import { responses } from "#runtime/test/server/live.ts"
import { connect } from "#runtime/test/server/socket.ts"
import {
  accepted,
  bearer,
  closeCode,
  errorBody,
  frame,
  head,
  idle,
  openStream,
  path,
  refused,
  server,
  snapshot,
  streamClock,
  streamTest,
} from "#runtime/test/server/stream-fixtures.ts"

describe("stream handshake", () => {
  streamTest(
    "refuses an anonymous upgrade with JSON",
    Effect.gen(function* () {
      const s = yield* server()
      yield* refused(s.port, head(path()), 401)
    }),
  )

  streamTest(
    "refuses plain HTTP with JSON",
    Effect.gen(function* () {
      const s = yield* server()
      const res = yield* s.request(path(), { headers: bearer(s.key) })
      expect([res.status, yield* json(res)]).toEqual([400, errorBody])
    }),
  )

  // Each field reaches a distinct refusal in ws 8.23's handleUpgrade or subprotocol parser.
  for (const [label, change] of [
    ["h2c", (h: string) => h.replace("Upgrade: websocket", "Upgrade: h2c")],
    [
      "a malformed key",
      (h: string) => h.replace(/Sec-WebSocket-Key: [^\r]+/u, "Sec-WebSocket-Key: !AAAAAAAAAAAAAAAAAAAAA=="),
    ],
    [
      "an invalid subprotocol token",
      (h: string) => h.replace("\r\nHost:", "\r\nSec-WebSocket-Protocol: chat/v2\r\nHost:"),
    ],
    ["version 12", (h: string) => h.replace("Version: 13", "Version: 12")],
    [
      "a duplicate subprotocol",
      (h: string) => h.replace("\r\nHost:", "\r\nSec-WebSocket-Protocol: chat, chat\r\nHost:"),
    ],
    ["a non-GET method", (h: string) => h.replace(/^GET /u, "POST ")],
    ["a missing upgrade connection token", (h: string) => h.replace("Connection: Upgrade", "Connection: close")],
  ] as const) {
    streamTest(
      `refuses ${label} with a Spindle JSON error before upgrading`,
      Effect.gen(function* () {
        const s = yield* server()
        yield* refused(s.port, change(head(path(), s.key)), 400)
      }),
    )
  }

  streamTest(
    "accepts concurrent bearer upgrades to one thread with versions 8 and 13",
    Effect.gen(function* () {
      const s = yield* server()
      yield* Effect.forEach(
        ["8", "13"],
        (version) =>
          Effect.gen(function* () {
            const peer = yield* connect(s.port)
            yield* peer.write(
              head(path(), s.key).replace("Version: 13", `Version: ${version}\r\nSec-WebSocket-Protocol: chat, v2`),
            )
            yield* accepted(peer)
            yield* snapshot(peer, idle)
          }),
        { concurrency: 2 },
      )
    }),
  )

  streamTest(
    "counts a handshake blocked on authentication and releases a closed slot",
    Effect.gen(function* () {
      const reading = yield* Deferred.make<undefined>()
      const resume = yield* Deferred.make<undefined>()
      let holdHash: string | undefined
      const s = yield* server({
        flags: ["--max-streams", "2"],
        transform: (statement) => {
          if (holdHash === undefined || !statement.compile()[1].includes(holdHash)) {
            return Effect.succeed(statement)
          }
          holdHash = undefined
          return Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)), Effect.as(statement))
        },
      })
      const active = yield* openStream(s.port, path(), s.key)
      yield* snapshot(active, idle)
      const pending = yield* connect(s.port)
      const bob = yield* s.add("bob")
      holdHash = sha256Hex(bob)
      yield* Effect.addFinalizer(() => Deferred.succeed(resume, undefined))
      yield* pending.write(head(path("theirs"), bob))
      yield* Deferred.await(reading).pipe(Effect.timeout("3 seconds"))
      yield* refused(s.port, head(path(), s.key), 503)
      yield* Deferred.succeed(resume, undefined)
      yield* accepted(pending)
      yield* snapshot(pending, { ...idle, since: 456 })
      yield* refused(s.port, head(path(), s.key), 503)
      yield* active.write(frame(8, String.fromCodePoint(3, 232)))
      yield* closeCode(active, 1000)
      expect(yield* active.next()).toMatchObject({ op: "closed" })
      yield* snapshot(yield* openStream(s.port, path(), s.key), idle)
    }),
  )

  streamTest(
    "refuses an expired handshake with 504 JSON and releases its slot",
    Effect.gen(function* () {
      const { clock, timer } = yield* streamClock
      const reading = yield* Deferred.make<undefined>()
      const resume = yield* Deferred.make<undefined>()
      let holdHash: string | undefined
      const s = yield* server({
        clock,
        flags: ["--endpoint-timeout", "0.1", "--max-streams", "1"],
        transform: (statement) => {
          if (holdHash === undefined || !statement.compile()[1].includes(holdHash)) {
            return Effect.succeed(statement)
          }
          holdHash = undefined
          return Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)), Effect.as(statement))
        },
      })
      holdHash = sha256Hex(s.key)
      yield* Effect.addFinalizer(() => Deferred.succeed(resume, undefined))
      const pending = yield* connect(s.port)
      yield* pending.write(head(path(), s.key))
      yield* Deferred.await(reading).pipe(Effect.timeout("3 seconds"))
      yield* timer.adjust("1 second")
      yield* Deferred.succeed(resume, undefined)
      const event = yield* pending.next()
      expect.assert(event.op === "head")
      expect(event.head.split(" ")[1]).toBe("504")
      const closed = yield* pending.next()
      expect.assert(closed.op === "closed")
      const [response] = responses(`${event.head}\r\n\r\n${closed.rest}`)
      expect(JSON.parse(response?.body ?? "")).toEqual(errorBody)
      yield* snapshot(yield* openStream(s.port, path(), s.key), idle)
    }),
  )

  streamTest(
    "answers 500 JSON before upgrading when the initial snapshot read fails",
    Effect.gen(function* () {
      const s = yield* server()
      yield* query(s.db, "DROP TABLE thread_env")
      yield* refused(s.port, head(path(), s.key), 500)
    }),
  )

  for (const value of ["0", "-1", "1.5"]) {
    streamTest(
      `rejects --max-streams=${value} as an invalid flag value`,
      Effect.gen(function* () {
        const f = yield* setupWithPrefix("spindle-stream-flag-")
        const cli = yield* spindle(f.gate, ["serve", "--port", "0", "--db", f.db, `--max-streams=${value}`, fixture])
        expect(yield* cli.exit.pipe(Effect.timeout("5 seconds"))).toBe(1)
        const diagnostic = cli.err.join("\n")
        expect(diagnostic).toContain("--max-streams")
        expect(diagnostic).not.toMatch(/unrecognized|unknown flag/iu)
        expect(diagnostic).not.toContain("spindle: listening")
      }),
    )
  }
})
