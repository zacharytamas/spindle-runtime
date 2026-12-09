import { describe, expect, it } from "@effect/vitest"
import { Clock, Context, Effect, Fiber, Latch, Layer } from "effect"
import { HttpServer } from "effect/http"
import { SqlClient } from "effect/sql/SqlClient"
import { CurrentTransformer } from "effect/sql/Statement"
import type { Transformer } from "effect/sql/Statement"
import { TestClock } from "effect/testing"
import { HttpServerLive, sha256Hex } from "#platform"
import { makeStreams } from "#runtime/server/connections.ts"
import { requestApp } from "#runtime/server/request.ts"
import { installCapture } from "#runtime/store/capture.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { until } from "#runtime/test/cli/processes.ts"
import { deadlineAfter, deletion, expectMembers } from "#runtime/test/execution/deletion-fixtures.ts"
import { appLayer, credential } from "#runtime/test/server/app.ts"
import { sendClient } from "#runtime/test/server/client-send-fixtures.ts"
import { connect } from "#runtime/test/server/socket.ts"
import { closeCode, frame, head, openStream, path, prefix } from "#runtime/test/server/stream-fixtures.ts"

const listen = Effect.fn(function* (transform?: Transformer) {
  yield* SqlClient.use(installCapture)
  const streams = makeStreams()
  const listener = yield* Layer.build(
    HttpServerLive({ host: "127.0.0.1", port: 0, gracefulShutdownTimeout: "1 second" }),
  )
  yield* HttpServer.serveEffect(requestApp({ streams, prefix })).pipe(
    Effect.provideContext(listener),
    Effect.provideService(CurrentTransformer, transform),
  )
  const { address } = Context.get(listener, HttpServer.HttpServer)
  expect.assert("port" in address)
  const { key } = yield* credential
  const threads = yield* ThreadStore
  const { id } = yield* threads.createThread({ agentId: "assistant" })
  const { id: child } = yield* threads.createThread({ agentId: "assistant", parentId: id })
  return { key, id, child, streams, port: address.port }
})
type Listener = Effect.Success<ReturnType<typeof listen>>

const connected = Effect.fn(function* (s: Listener, id: string) {
  const peer = yield* openStream(s.port, path(id), s.key)
  expect(yield* peer.next()).toMatchObject({ op: "frame", opcode: 1 })
  return peer
})
const answerClose = frame(8, String.fromCodePoint(3, 232))
const refusedUpgrade = Effect.fn(function* (s: Listener, id: string) {
  const peer = yield* connect(s.port)
  yield* peer.write(head(path(id), s.key))
  const event = yield* peer.next()
  expect.assert(event.op === "head")
  expect(event.head).toMatch(/^HTTP\/1\.1 [45]\d\d /u)
})

describe("deletion clients", () => {
  it.live("refuses a client send after the durable mark without admitting its message", () =>
    Effect.gen(function* () {
      const { id, post } = yield* sendClient
      const sql = yield* SqlClient
      yield* sql`UPDATE threads SET deleting_at=1 WHERE id=${id}`
      const response = yield* post({ role: "user", content: "too late" })
      expect(response.status).toBeGreaterThanOrEqual(400)
      expect(response.status).toBeLessThan(500)
      expect(yield* sql`SELECT id FROM messages WHERE thread_id=${id}`).toEqual([])
      expect(yield* sql`SELECT seq FROM queue WHERE thread_id=${id}`).toEqual([])
    }).pipe(Effect.provide(appLayer())),
  )

  it.live("refuses a fresh WebSocket handshake on a durably marked thread before upgrade", () =>
    Effect.gen(function* () {
      const s = yield* listen()
      yield* SqlClient.use((sql) => sql`UPDATE threads SET deleting_at=1 WHERE id=${s.id}`)
      yield* refusedUpgrade(s, s.id)
    }).pipe(Effect.scoped, Effect.provide(appLayer())),
  )

  it.live("closes parent and child streams with 1000 and waits for the last peer before returning", () =>
    Effect.gen(function* () {
      const s = yield* listen()
      const root = yield* connected(s, s.id)
      const child = yield* connected(s, s.child)
      const mark = yield* deletion(s.streams)
      const deleting = yield* Effect.forkChild(mark(s.id))
      yield* Effect.forEach(
        [root, child],
        (peer) =>
          Effect.gen(function* () {
            yield* closeCode(peer, 1000)
            expect(deleting.pollUnsafe()).toBeUndefined()
            yield* peer.write(answerClose)
            expect(yield* peer.next()).toMatchObject({ op: "closed" })
          }),
        { concurrency: 2 },
      )
      yield* Fiber.join(deleting)
      yield* refusedUpgrade(s, s.child)
    }).pipe(Effect.scoped, Effect.provide(appLayer())),
  )

  it.live("times out with marks intact when a WebSocket peer never answers the close frame", () =>
    Effect.gen(function* () {
      const s = yield* listen()
      const peer = yield* connected(s, s.child)
      const mark = yield* deletion(s.streams)
      const timer = yield* TestClock.make()
      const deadline = yield* deadlineAfter(1000).pipe(Effect.provideService(Clock.Clock, timer))
      const deleting = yield* Effect.forkChild(
        Effect.result(mark(s.id, deadline)).pipe(Effect.provideService(Clock.Clock, timer)),
      )
      yield* closeCode(peer, 1000)
      expect(deleting.pollUnsafe()).toBeUndefined()
      yield* timer.adjust("1 second")
      expect(yield* Fiber.join(deleting)).toMatchObject({ _tag: "Failure", failure: "deletion deadline" })
      yield* expectMembers(s.id, [s.id, s.child])
      yield* peer.write(answerClose)
    }).pipe(Effect.scoped, Effect.provide(appLayer())),
  )

  it.live("fences a reserved handshake suspended in authentication across the mark", () =>
    Effect.gen(function* () {
      const entered = Latch.makeUnsafe()
      const release = Latch.makeUnsafe()
      let digest: string | undefined
      const s = yield* listen((statement) => {
        if (digest === undefined || !statement.compile()[1].includes(digest)) {
          return Effect.succeed(statement)
        }
        digest = undefined
        return Effect.andThen(entered.open, release.await).pipe(Effect.as(statement))
      })
      const pending = yield* connect(s.port)
      digest = sha256Hex(s.key)
      try {
        yield* pending.write(head(path(s.child), s.key))
        yield* entered.await.pipe(Effect.timeout("2 seconds"))
        const mark = yield* deletion(s.streams)
        const deleting = yield* Effect.forkChild(mark(s.id))
        const sql = yield* SqlClient
        yield* until(
          "the child deletion mark",
          Effect.map(
            sql`SELECT id FROM threads WHERE id=${s.child} AND deleting_at IS NOT NULL`,
            (rows) => rows.length === 1,
          ),
        ).pipe(Effect.timeout("2 seconds"))
        release.openUnsafe()
        const event = yield* pending.next()
        expect.assert(event.op === "head")
        if (event.head.startsWith("HTTP/1.1 101 ")) {
          const first = yield* pending.next()
          if (first.op === "frame" && first.opcode === 1) {
            yield* closeCode(pending, 1000)
          } else {
            expect(first).toEqual({ op: "frame", opcode: 8, code: 1000 })
          }
          expect(deleting.pollUnsafe()).toBeUndefined()
          yield* pending.write(answerClose)
        } else {
          expect(event.head).toMatch(/^HTTP\/1\.1 [45]\d\d /u)
        }
        yield* Fiber.join(deleting)
        yield* refusedUpgrade(s, s.child)
      } finally {
        release.openUnsafe()
      }
    }).pipe(Effect.scoped, Effect.provide(appLayer())),
  )

  it.live("serializes intersecting deletions through quiescence while a different root proceeds", () =>
    Effect.gen(function* () {
      const s = yield* listen()
      const peer = yield* connected(s, s.child)
      const mark = yield* deletion(s.streams)
      const other = yield* ThreadStore.use((store) => store.createThread({ agentId: "assistant" }))
      const parent = yield* Effect.forkChild(mark(s.id))
      yield* closeCode(peer, 1000)
      const child = yield* Effect.forkChild(mark(s.child), { startImmediately: true })
      yield* mark(other.id).pipe(Effect.timeout("2 seconds"))
      const sql = yield* SqlClient
      expect(yield* sql`SELECT thread FROM deletion_members WHERE deletion=${s.child}`).toEqual([])
      expect(child.pollUnsafe()).toBeUndefined()
      yield* peer.write(answerClose)
      yield* Fiber.join(parent)
      yield* Fiber.join(child)
      yield* expectMembers(s.id, [s.id, s.child])
      yield* expectMembers(s.child, [s.child])
    }).pipe(Effect.scoped, Effect.provide(appLayer())),
  )
})
