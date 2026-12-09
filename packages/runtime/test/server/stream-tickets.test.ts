import { describe, expect } from "@effect/vitest"
import { Effect } from "effect"
import { z } from "zod"
import { query } from "#runtime/test/cli/processes.ts"
import { json } from "#runtime/test/server/app.ts"
import {
  bearer,
  errorBody,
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

describe("stream tickets", () => {
  streamTest(
    "issues an authenticated no-store ticket for at most 60 seconds",
    Effect.gen(function* () {
      const s = yield* server()
      const res = yield* s.post({ pathname: path() })
      expect(res.status).toBe(200)
      expect(res.headers.get("cache-control")).toMatch(/\bno-store\b/iu)
      z.strictObject({
        ticket: z.string().regex(/^(?:[A-Fa-f0-9]{64}|[A-Za-z0-9_-]{43}=?)$/u),
        expires_in: z.number().positive().max(60),
      }).parse(yield* json(res))
      const anonymous = yield* s.request(`${prefix}/auth/websocket-ticket`, {
        method: "POST",
        body: JSON.stringify({ pathname: path() }),
        headers: { "content-type": "application/json" },
      })
      expect([anonymous.status, yield* json(anonymous)]).toEqual([401, errorBody])
    }),
  )

  streamTest(
    "rejects missing, non-normalized, out-of-prefix and non-stream pathnames with JSON",
    Effect.gen(function* () {
      const s = yield* server()
      for (const pathname of [
        undefined,
        path("."),
        path(".."),
        path(""),
        path().replace("/mine", "/./mine"),
        path().replace("/mine", "/extra/../mine"),
        path().replace("/mine", "//mine"),
        `${path()}/`,
        `${path()}?depth=1`,
        `${path()}#stream`,
        ...["%2e", "%2E", "%2f", "%2F", "%5c", "%5C"].map((escape) => path(`mi${escape}ne`)),
        "/threads/mine/stream",
        `${prefix}x/threads/mine/stream`,
        `${prefix}/threads/mine/messages`,
      ]) {
        const res = yield* s.post({ pathname })
        expect.soft([res.status, yield* json(res)], pathname ?? "absent").toEqual([400, errorBody])
      }
    }),
  )

  streamTest(
    "evicts only the oldest of 33 unused tickets for one key",
    Effect.gen(function* () {
      const s = yield* server()
      const bob = yield* s.add("bob")
      const other = yield* s.issue(path("theirs"), bob)
      const oldest = yield* s.issue()
      const kept = yield* Effect.forEach(Array.from({ length: 32 }), () => s.issue(), { concurrency: 1 })
      expect(new Set([oldest, ...kept]).size).toBe(33)
      yield* refused(s.port, head(withTicket(oldest)), 401)
      for (const ticket of kept) {
        yield* Effect.scoped(openStream(s.port, withTicket(ticket)))
      }
      yield* openStream(s.port, withTicket(other, path("theirs")))
    }),
  )

  streamTest(
    "rejects a ticket as a bearer credential on HTTP routes",
    Effect.gen(function* () {
      const s = yield* server()
      const ticket = yield* s.issue()
      const read = yield* s.request(`${prefix}/threads/mine`, { headers: bearer(ticket) })
      const issue = yield* s.post({ pathname: path() }, ticket)
      for (const res of [read, issue]) {
        expect([res.status, yield* json(res)]).toEqual([401, errorBody])
      }
    }),
  )

  streamTest(
    "authenticates a ticket with depth and reasoning as its owner exactly once",
    Effect.gen(function* () {
      const s = yield* server()
      const target = `${withTicket(yield* s.issue())}&depth=1&reasoning=1`
      yield* snapshot(yield* openStream(s.port, target), idle)
      yield* refused(s.port, head(target), 401)
    }),
  )

  for (const [label, target] of [
    ["trailing slash", `${path()}/`],
    ["encoded dot segment", path().replace("/stream", "/%2e/stream")],
  ] as const) {
    streamTest(
      `burns the ticket on a raw ${label} mismatch`,
      Effect.gen(function* () {
        const s = yield* server()
        const ticket = yield* s.issue()
        yield* refused(s.port, head(withTicket(ticket, target)), 401)
        yield* refused(s.port, head(withTicket(ticket)), 401)
      }),
    )
  }

  streamTest(
    "expires by monotonic time across forward and backward wall-clock jumps",
    Effect.gen(function* () {
      const { clock, timer, wall } = yield* streamClock
      const s = yield* server({ clock })
      const fresh = yield* s.issue()
      const later = yield* s.issue()
      yield* wall.adjust("1 day")
      yield* Effect.scoped(openStream(s.port, withTicket(fresh)))
      yield* wall.setTime(wall.currentTimeMillisUnsafe() - 2 * 86_400_000)
      yield* timer.adjust("61 seconds")
      yield* refused(s.port, head(withTicket(later)), 401)
    }),
  )

  streamTest(
    "checks the issuing key on consumption before the next poll",
    Effect.gen(function* () {
      const { clock } = yield* streamClock
      const s = yield* server({ clock })
      const target = withTicket(yield* s.issue())
      yield* query(s.db, "UPDATE api_keys SET revoked_at=1 WHERE name='alice'")
      yield* refused(s.port, head(target), 401)
      yield* query(s.db, "UPDATE api_keys SET revoked_at=NULL WHERE name='alice'")
      yield* refused(s.port, head(target), 401)
    }),
  )

  streamTest(
    "refuses another owner's thread and hides missing and tombstoned threads before upgrade",
    Effect.gen(function* () {
      const s = yield* server()
      yield* query(s.db, "UPDATE threads SET purged_at=10 WHERE id='mine'")
      for (const [id, status] of [
        ["theirs", 403],
        ["absent", 404],
        ["mine", 404],
      ] as const) {
        const target = path(id)
        yield* refused(s.port, head(withTicket(yield* s.issue(target), target)), status)
      }
    }),
  )

  streamTest(
    "rejects a pathname with an empty segment in the configured prefix",
    Effect.gen(function* () {
      const s = yield* server({ prefix: "/service//v1" })
      const res = yield* s.post({ pathname: "/service//v1/threads/mine/stream" })
      expect(res.status).toBe(400)
      expect(yield* json(res)).toEqual(errorBody)
    }),
  )
})
