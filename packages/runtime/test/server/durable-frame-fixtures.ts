import { expect } from "@effect/vitest"
import { Context, Deferred, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { vi } from "vitest"
import { z } from "zod"
import * as platform from "#platform"
import type { Peer } from "#runtime/test/server/socket.ts"
import { idle, openStream, path, server, snapshot } from "#runtime/test/server/stream-fixtures.ts"

// TEMP triggers and tables belong to the serving connection. Keep the actual client when serve opens its layer.
export const frameServer = Effect.fn(function* (options?: Parameters<typeof server>[0]) {
  const opened = yield* Deferred.make<SqlClient>()
  const live = platform.SqliteLive
  const spy = vi
    .spyOn(platform, "SqliteLive")
    .mockImplementationOnce((settings) =>
      live(settings).pipe(Layer.tap((services) => Deferred.succeed(opened, Context.get(services, SqlClient)))),
    )
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))
  const s = yield* server(options)
  const sql = yield* Deferred.await(opened).pipe(Effect.timeout("2 seconds"))
  const subscribe = Effect.fn(function* (query = "") {
    const peer = yield* openStream(s.port, path() + query, s.key)
    yield* snapshot(peer, idle)
    return peer
  })
  return { ...s, sql, subscribe }
})

export const insertMessage = (sql: SqlClient, id: string, thread = "mine") =>
  sql`INSERT INTO messages(id, thread_id, role, content, created_at, status)
      VALUES (${id}, ${thread}, 'user', ${id}, 1000, 'completed')`

export const nextFrame = Effect.fn(function* (peer: Peer, expected: string) {
  const received = yield* peer.next().pipe(Effect.timeoutOption("2 seconds"))
  expect.assert(received._tag === "Some", `expected ${expected} within two seconds`)
  const event = received.value
  expect.assert(event.op === "frame" && event.opcode === 1 && typeof event.text === "string", `expected ${expected}`)
  return z.looseObject({ type: z.string() }).parse(JSON.parse(event.text))
})

export const messageFrame = Effect.fn(function* (peer: Peer, id: string) {
  const value = yield* nextFrame(peer, `message_data for ${id}`)
  expect(value).toMatchObject({ type: "message_data", message_id: id, data: { id } })
  return value.data
})
