import { describe, expect } from "@effect/vitest"
import { Deferred, Effect } from "effect"
import { vi } from "vitest"
import * as delivery from "#runtime/execution/next-delivery.ts"
import { receipt } from "#runtime/test/server/client-send-fixtures.ts"
import { writeBody } from "#runtime/test/server/client-write-fixtures.ts"
import { frameServer, nextFrame } from "#runtime/test/server/durable-frame-fixtures.ts"
import type { Peer } from "#runtime/test/server/socket.ts"
import { bearer, prefix, streamTest } from "#runtime/test/server/stream-fixtures.ts"

const sendFixture = Effect.fn(function* (project: string, agent: string) {
  const gate = yield* Deferred.make<undefined>()
  // Hold the worker outside its transaction. The hub can drain the queued draft before storage.
  const read = delivery.nextDelivery
  const spy = vi
    .spyOn(delivery, "nextDelivery")
    .mockImplementation((...args) => Deferred.await(gate).pipe(Effect.andThen(read(...args))))
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))
  const fixture = new URL(`../../../conformance/fixtures/${project}`, import.meta.url)
  const s = yield* frameServer({ project: decodeURIComponent(fixture.pathname) })
  const drain = Deferred.succeed(gate, undefined)
  yield* Effect.addFinalizer(() => drain)
  yield* s.sql`UPDATE threads SET agent_id=${agent} WHERE id='mine'`
  const post = (content: string) =>
    s
      .request(`${prefix}/threads/mine/messages`, writeBody("POST", { role: "assistant", content }, bearer(s.key)))
      .pipe(Effect.flatMap(receipt))
  return { ...s, post, drain }
})

// Run status may interleave with a send. Keep every message frame so a leaked or duplicated draft fails in place.
const expectRecord = Effect.fn(function* (
  peer: Peer,
  id: string,
  status: "pending" | "completed" | "failed",
  content: string,
) {
  let frame = yield* nextFrame(peer, `${status} draft or stored record`)
  while (frame.type === "thread_status") {
    frame = yield* nextFrame(peer, `${status} draft or stored record`)
  }
  expect(frame).toMatchObject({
    type: "message_data",
    message_id: id,
    data: { id, role: "assistant", status, content },
  })
})

describe("client send stream drafts", () => {
  streamTest(
    "publishes pending then completed under the HTTP 202 messageId",
    Effect.gen(function* () {
      const s = yield* sendFixture("client-api", "sample/labeled")
      const peer = yield* s.subscribe()
      const id = yield* s.post("accepted")
      expect(yield* s.sql`SELECT message_id FROM queue WHERE message_id=${id} AND disposition='pending'`).toEqual([
        { message_id: id },
      ])
      yield* expectRecord(peer, id, "pending", "accepted")
      expect(yield* s.sql`SELECT id FROM messages WHERE id=${id}`).toEqual([])
      yield* s.drain
      yield* expectRecord(peer, id, "completed", "accepted")
      expect(yield* s.sql`SELECT status FROM messages WHERE id=${id}`).toEqual([{ status: "completed" }])
    }),
  )

  streamTest(
    "ends a failed_delivery draft with failed under the HTTP 202 messageId",
    Effect.gen(function* () {
      const s = yield* sendFixture("client-api", "sample/labeled")
      const peer = yield* s.subscribe()
      const id = yield* s.post("undeliverable")
      expect(
        yield* s.sql`UPDATE queue SET disposition='failed_delivery' WHERE message_id=${id}
        AND disposition='pending' RETURNING message_id`,
      ).toEqual([{ message_id: id }])
      expect(yield* s.sql`SELECT id FROM messages WHERE id=${id}`).toEqual([])
      yield* expectRecord(peer, id, "pending", "undeliverable")
      yield* expectRecord(peer, id, "failed", "undeliverable")
    }),
  )

  streamTest(
    "stores a send completed when a create hook returns it pending",
    Effect.gen(function* () {
      const s = yield* sendFixture("stream-drafts", "recipient")
      const inclusive = yield* s.subscribe("?includeSilent=true")
      const id = yield* s.post("unsettled")
      yield* expectRecord(inclusive, id, "pending", "unsettled")
      yield* s.drain
      yield* expectRecord(inclusive, id, "completed", "unsettled")
      expect(yield* s.sql`SELECT status FROM messages WHERE id=${id}`).toEqual([{ status: "completed" }])
    }),
  )

  for (const [agent, owner] of [
    ["recipient", "current agent"],
    ["assistant", "reachable handoff agent"],
  ] as const) {
    streamTest(
      `withholds the pending draft from ordinary subscribers when the ${owner} has a create hook`,
      Effect.gen(function* () {
        const s = yield* sendFixture("stream-drafts", agent)
        const ordinary = yield* s.subscribe()
        const inclusive = yield* s.subscribe("?includeSilent=true")
        const id = yield* s.post("visible")
        yield* expectRecord(inclusive, id, "pending", "visible")
        yield* s.drain
        yield* expectRecord(inclusive, id, "completed", "visible")
        yield* expectRecord(ordinary, id, "completed", "visible")
      }),
    )
  }
})
