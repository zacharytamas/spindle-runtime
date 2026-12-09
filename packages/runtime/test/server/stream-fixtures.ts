import { expect, it } from "@effect/vitest"
import type { ThreadStatus } from "@standardagents/spec"
import { Clock, ConfigProvider, Console, Deferred, Effect, Fiber, Queue } from "effect"
import type { Layer, Scope } from "effect"
import { Command } from "effect/cli"
import { SqlClient } from "effect/sql/SqlClient"
import { CurrentTransformer } from "effect/sql/Statement"
import type { Transformer } from "effect/sql/Statement"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { PlatformLive, SqliteLive, Terminations } from "#platform"
import { serveCommand } from "#runtime/cli/serve.ts"
import { commandEnvironment } from "#runtime/execution/config-snapshot.ts"
import { addKey } from "#runtime/store/keys.ts"
import { query, setupWithPrefix } from "#runtime/test/cli/processes.ts"
import { endpointFixture as fixture, json } from "#runtime/test/server/app.ts"
import { writeBody } from "#runtime/test/server/client-write-fixtures.ts"
import { responses } from "#runtime/test/server/live.ts"
import { connect, handshake } from "#runtime/test/server/socket.ts"
import type { Peer } from "#runtime/test/server/socket.ts"

export const prefix = "/service/v1"
export const path = (id = "mine") => `${prefix}/threads/${id}/stream`
export const bearer = (key: string) => ({ authorization: `Bearer ${key}` })
export const streamTest = <E, A>(
  title: string,
  body: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof PlatformLive>>,
) => it.live(title, () => body.pipe(Effect.scoped, Effect.provide(PlatformLive)), 30_000)

export const server = Effect.fn(function* (
  options: {
    readonly project?: string
    readonly prefix?: string
    readonly flags?: string[]
    readonly clock?: Clock.Clock
    readonly transform?: Transformer
  } = {},
) {
  const mount = options.prefix ?? prefix
  const files = yield* setupWithPrefix("spindle-stream-")
  const listening = yield* Deferred.make<string>()
  const terminate = yield* Queue.make<undefined>()
  const output = yield* Console.Console
  const errors: unknown[] = []
  const capture: Console.Console = Object.assign(Object.create(output), {
    error: (line: unknown) => {
      const url =
        typeof line === "string" && /^spindle: listening (?<url>http:\/\/127\.0\.0\.1:\d+)$/u.exec(line)?.groups?.url
      if (url) {
        Deferred.doneUnsafe(listening, Effect.succeed(url))
      } else {
        errors.push(line)
      }
    },
  })
  const cli = yield* Command.runWith(serveCommand, { version: "test", renderErrors: false })([
    "--port",
    "0",
    "--db",
    files.db,
    "--prefix",
    mount,
    ...(options.flags ?? []),
    options.project ?? fixture,
  ]).pipe(
    Effect.catchTag("ShowHelp", ({ errors }) => Effect.die(new Error(errors.map((error) => error.message).join("\n")))),
    Effect.provideService(Clock.Clock, options.clock ?? (yield* Clock.Clock)),
    Effect.provideService(CurrentTransformer, options.transform),
    Effect.provideService(Terminations, { listen: Effect.succeed(terminate) }),
    Effect.provideService(Console.Console, capture),
    Effect.provide(ConfigProvider.layer(commandEnvironment)),
    Effect.forkScoped,
  )
  const url = yield* Effect.raceFirst(
    Deferred.await(listening),
    Fiber.join(cli).pipe(
      Effect.andThen(() => Effect.die(new Error(`serve exited before listening: ${errors.join("\n")}`))),
    ),
  )
  const port = Number(new URL(url).port)
  const { db } = files
  yield* query(
    db,
    `INSERT INTO threads(id, agent_id, arguments, created_at, run_since, owner)
    VALUES ('mine','assistant','{}',1,123,'key:alice'), ('theirs','assistant','{}',1,456,'key:bob')`,
  )
  const add = Effect.fn(function* (name: string) {
    const key = yield* SqlClient.use((sql) => addKey(sql, name)).pipe(Effect.provide(SqliteLive({ filename: db })))
    expect.assert(key, `expected a new key for ${name}`)
    return key
  })
  const key = yield* add("alice")
  const request = (target: string, init?: RequestInit) =>
    Effect.promise((signal) => fetch(url + target, { ...init, signal }))
  const post = (body: unknown, as = key) =>
    request(`${mount}/auth/websocket-ticket`, writeBody("POST", body, bearer(as)))
  const issue = Effect.fn(function* (pathname = path(), as = key) {
    const res = yield* post({ pathname }, as)
    expect(res.status, "issue a stream ticket").toBe(200)
    return z.object({ ticket: z.string().min(1) }).parse(yield* json(res)).ticket
  })
  return { db, port, key, add, request, post, issue, stop: Queue.offer(terminate, undefined), exit: Fiber.join(cli) }
})

export const withTicket = (ticket: string, pathname = path()) => `${pathname}?ticket=${encodeURIComponent(ticket)}`
export const head = (target: string, key?: string) => {
  const wire = handshake(target)
  return key ? wire.replace("\r\nHost:", `\r\nAuthorization: Bearer ${key}\r\nHost:`) : wire
}
export const accepted = Effect.fn(function* (peer: Peer) {
  const event = yield* peer.next()
  expect.assert(event.op === "head")
  expect(event.head.split(" ")[1], "WebSocket handshake").toBe("101")
  expect(event.head.toLowerCase()).not.toContain("sec-websocket-extensions")
})
export const openStream = Effect.fn(function* (port: number, target: string, key?: string) {
  const peer = yield* connect(port)
  yield* peer.write(head(target, key))
  yield* accepted(peer)
  return peer
})
export const errorBody = { error: { code: expect.any(String), message: expect.any(String) } }
export const refused = Effect.fn(function* (port: number, wire: string, status: number) {
  const peer = yield* connect(port)
  yield* peer.write(wire)
  const event = yield* peer.next()
  expect.assert(event.op === "head")
  expect(event.head.split(" ")[1]).toBe(String(status))
  expect(event.head).toMatch(/\r\ncontent-type:\s*application\/json\b/iu)
  const closed = yield* peer.next()
  expect.assert(closed.op === "closed")
  const [response] = responses(`${event.head}\r\n\r\n${closed.rest}`)
  expect(JSON.parse(response?.body ?? "")).toEqual(
    status === 404 ? { error: { code: "thread_not_found", message: expect.any(String) } } : errorBody,
  )
})
export const snapshot = Effect.fn(function* (peer: Peer, status: ThreadStatus) {
  const event = yield* peer.next()
  expect.assert(
    event.op === "frame" && event.opcode === 1 && typeof event.text === "string",
    "expected a text snapshot",
  )
  expect(JSON.parse(event.text)).toEqual({ type: "thread_status", status })
  return event.text
})
export const idle = { state: "idle", since: 123, reason: null } satisfies ThreadStatus
export const closeCode = (peer: Peer, code: number) =>
  Effect.map(peer.next(), (event) => expect(event).toEqual({ op: "frame", opcode: 8, code }))

// A masked client control or binary frame with an all-zero mask and a short ASCII payload.
export const frame = (opcode: number, payload = "") =>
  String.fromCodePoint(0x80 | opcode, 0x80 | payload.length, 0, 0, 0, 0) + payload

export const streamClock = Effect.gen(function* () {
  const timer = yield* TestClock.make()
  const wall = yield* TestClock.make()
  yield* wall.setTime(1_800_000_000_000)
  const clock: Clock.Clock = {
    ...timer,
    currentTimeMillisUnsafe: wall.currentTimeMillisUnsafe,
    currentTimeMillis: wall.currentTimeMillis,
    currentTimeNanosUnsafe: wall.currentTimeNanosUnsafe,
    currentTimeNanos: wall.currentTimeNanos,
  }
  return { clock, timer, wall }
})
