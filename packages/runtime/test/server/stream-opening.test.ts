import { describe, expect } from "@effect/vitest"
import { Deferred, Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import type { Socket } from "effect/socket/Socket"
import { vi } from "vitest"
import * as connections from "#runtime/server/connections.ts"
import type { Hub } from "#runtime/server/hub.ts"
import * as requestModule from "#runtime/server/request.ts"
import { frameServer, insertMessage, messageFrame, nextFrame } from "#runtime/test/server/durable-frame-fixtures.ts"
import { closeCode, idle, openStream, path, snapshot, streamTest } from "#runtime/test/server/stream-fixtures.ts"

// Gate only the socket operation at the chosen boundary. Both the handshake and the frames use the real transport.
const opening = Effect.fn(function* (at: "reader" | "snapshot" = "reader") {
  const reached = yield* Deferred.make<undefined>()
  const resume = yield* Deferred.make<undefined>()
  const pause = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(resume)))
  const gate = (socket: Socket): Socket => {
    if (at === "reader") {
      return { ...socket, reader: socket.reader.pipe(Effect.tap(() => pause)) }
    }
    let first = true
    return {
      ...socket,
      writer: Effect.map(socket.writer, (writer) => ({
        ...writer,
        write: (chunk) => {
          if (first && typeof chunk === "string") {
            first = false
            return pause.pipe(Effect.andThen(writer.write(chunk)))
          }
          return writer.write(chunk)
        },
      })),
    }
  }
  const serve = requestModule.requestApp
  const spy = vi
    .spyOn(requestModule, "requestApp")
    .mockImplementationOnce((options) =>
      serve(options).pipe(
        Effect.updateService(HttpServerRequest.HttpServerRequest, (request) =>
          Object.defineProperty(request, "upgrade", { value: Effect.map(request.upgrade, gate) }),
        ),
      ),
    )
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))
  const s = yield* frameServer()
  const release = Deferred.succeed(resume, undefined)
  yield* Effect.addFinalizer(() => release)
  const peer = yield* openStream(s.port, path(), s.key)
  yield* Deferred.await(reached).pipe(Effect.timeout("2 seconds"))
  return { peer, sql: s.sql, release }
})

describe("stream opening boundary", () => {
  streamTest(
    "delivers a first subscriber's post-upgrade message after the initial snapshot",
    Effect.gen(function* () {
      const { peer, sql, release } = yield* opening()
      yield* insertMessage(sql, "during-opening")
      yield* release
      yield* snapshot(peer, idle)
      yield* insertMessage(sql, "after-opening")
      for (const id of ["during-opening", "after-opening"]) {
        expect(yield* messageFrame(peer, id)).toMatchObject({ content: id })
      }
    }),
  )

  streamTest(
    "flushes durable messages committed while the snapshot write is held in commit order",
    Effect.gen(function* () {
      const { peer, sql, release } = yield* opening("snapshot")
      yield* insertMessage(sql, "opening-one")
      yield* insertMessage(sql, "opening-two")
      yield* release
      yield* snapshot(peer, idle)
      yield* insertMessage(sql, "already-open")
      for (const id of ["opening-one", "opening-two", "already-open"]) {
        yield* messageFrame(peer, id)
      }
    }),
  )

  streamTest(
    "delivers a live event pushed while the connection opens after the initial snapshot",
    Effect.gen(function* () {
      const hubs: Hub[] = []
      const make = connections.makeStreams
      const spy = vi.spyOn(connections, "makeStreams").mockImplementationOnce((...args) => {
        const streams = make(...args)
        hubs.push(streams.hub)
        return streams
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))
      const { peer, release } = yield* opening()
      const [hub] = hubs
      expect.assert(hub !== undefined, "serve made its streams")
      yield* hub.pushEvent("mine", "progress", { step: 1 }, 5_000_000)
      yield* release
      yield* snapshot(peer, idle)
      expect(yield* nextFrame(peer, "event")).toEqual({
        type: "event",
        eventType: "progress",
        data: { step: 1 },
        timestamp: 5000,
      })
    }),
  )

  streamTest(
    "folds a pre-boundary status into the snapshot exactly once and delivers the next status",
    Effect.gen(function* () {
      const { peer, sql, release } = yield* opening()
      yield* sql`UPDATE threads SET run_state='running', run_since=300 WHERE id='mine'`
      yield* release
      yield* snapshot(peer, { state: "running", since: 300, reason: null })
      yield* sql`UPDATE threads SET run_state='idle', run_since=301 WHERE id='mine'`
      expect(yield* nextFrame(peer, "post-boundary idle")).toEqual({
        type: "thread_status",
        status: { state: "idle", since: 301, reason: null },
      })
    }),
  )

  streamTest(
    "closes a deleting thread with 1000 before sending any snapshot",
    Effect.gen(function* () {
      const { port, key, sql } = yield* frameServer()
      yield* sql`UPDATE threads SET deleting_at=456 WHERE id='mine'`
      const peer = yield* openStream(port, path(), key)
      yield* closeCode(peer, 1000)
    }),
  )
})
