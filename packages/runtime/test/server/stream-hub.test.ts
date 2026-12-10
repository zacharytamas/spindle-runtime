import { describe, expect, it } from "@effect/vitest"
import type { Message } from "@standardagents/spec"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import type { threadProjector } from "#runtime/execution/projection.ts"
import { makeHub } from "#runtime/server/hub.ts"
import type { Filter } from "#runtime/server/hub.ts"
import { installCapture } from "#runtime/store/capture.ts"
import { insertMessage } from "#runtime/test/server/durable-frame-fixtures.ts"
import { registryLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

const filter: Filter = { depth: 0, includeSilent: false, reasoning: false }

const into = (received: string[]) => (text: string) => Effect.sync(() => received.push(JSON.parse(text).message_id))

// Each frame as its type and the message id or event name it carries.
const labels = (received: string[]) => (text: string) =>
  Effect.sync(() => {
    const frame = JSON.parse(text)
    received.push(`${frame.type}:${frame.message_id ?? frame.eventType}`)
  })

const draft: Message = {
  id: "draft",
  role: "assistant",
  content: null,
  name: null,
  tool_calls: null,
  tool_call_id: null,
  tool_status: null,
  status: "pending",
  attachments: null,
  reasoning_content: null,
  reasoning_details: null,
  prompt: null,
  created_at: 1,
  parent_id: null,
  depth: 0,
  silent: false,
  metadata: {},
  subagent_id: null,
  subagent_relationship: null,
  subagent_name: null,
  subagent_title: null,
  subagent_description: null,
  subagent_status: null,
  subagent_blocking: null,
  subagent_thread_name: null,
  subagent_spawn_group_id: null,
}

// A held transaction keeps the one SQLite connection, so a registration takes the hub lock and then waits for the store
// inside its draining transaction. What `meanwhile` does happens inside register, and `before` commits ahead of its drain.
const duringRegistration = <A, E, R>(
  hub: ReturnType<typeof makeHub>,
  before: Effect.Effect<unknown, unknown, SqlClient>,
  meanwhile: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    const holding = yield* Deferred.make<undefined>()
    const commit = yield* Deferred.make<undefined>()
    const held = yield* Effect.forkChild(
      sql.withTransaction(
        before.pipe(Effect.andThen(Deferred.succeed(holding, undefined)), Effect.andThen(Deferred.await(commit))),
      ),
    )
    yield* Deferred.await(holding)
    const registration = yield* Effect.forkChild(hub.register("mine", filter))
    yield* Effect.sleep("20 millis")
    const value = yield* meanwhile
    yield* Deferred.succeed(commit, undefined)
    yield* Fiber.join(held)
    return [yield* Fiber.join(registration), value] as const
  })

const hubLayer = Layer.merge(inMemory, registryLayer([]))
type Services = Effect.Services<ReturnType<typeof threadProjector>> | SqlClient

const watchedThread = Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* installCapture(sql)
  yield* sql`INSERT INTO threads (id, agent_id, arguments, created_at) VALUES ('mine', 'sample/labeled', '{}', 1)`
  return sql
})

describe("stream hub registration", () => {
  it.effect("delivers a frame captured before a registration to the held connection and never to the new one", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient
      yield* installCapture(sql)
      yield* sql`INSERT INTO threads (id, agent_id, arguments, created_at) VALUES ('mine', 'sample/labeled', '{}', 1)`
      // No hub.run fiber, so a captured frame stays in temp.frames until a registration or a boundary drains it.
      const hub = makeHub(false)
      const first: string[] = []
      const second: string[] = []
      const held = yield* hub.register("mine", filter)
      yield* hub.boundary(held)
      yield* hub.open(held, into(first))
      yield* insertMessage(sql, "before-registration")
      expect(yield* sql`SELECT id FROM temp.frames`).toEqual([{ id: "before-registration" }])
      const joining = yield* hub.register("mine", filter)
      yield* insertMessage(sql, "after-registration")
      yield* hub.boundary(joining)
      yield* hub.open(joining, into(second))
      expect(first).toEqual(["before-registration", "after-registration"])
      expect(second).toEqual(["after-registration"])
    }).pipe(Effect.provide(Layer.merge(inMemory, registryLayer([])))),
  )

  it.live("buffers an event emitted while the first connection registers and delivers it after the snapshot", () =>
    Effect.gen(function* () {
      yield* watchedThread
      const hub = makeHub(false)
      const sink = hub.sink(yield* Effect.context<Services>())
      yield* Effect.forkScoped(hub.run)
      const [connection] = yield* duringRegistration(
        hub,
        Effect.void,
        Effect.sync(() =>
          sink.event("mine", { eventType: "progress", data: {}, timestamp: 1, screen: Effect.succeed(new Set()) }),
        ),
      )
      expect(yield* hub.boundary(connection)).toMatchObject({ deleting: false })
      const received = ["snapshot"]
      yield* hub.open(connection, labels(received))
      yield* Effect.sleep("150 millis")
      expect(received).toEqual(["snapshot", "event:progress"])
    }).pipe(Effect.provide(hubLayer)),
  )

  it.live("delivers live frames published during a registration after the rows it drains, to every connection", () =>
    Effect.gen(function* () {
      const sql = yield* watchedThread
      // No hub.run fiber, so the stored row waits in temp.frames for the registration to drain it.
      const hub = makeHub(false)
      const sink = hub.sink(yield* Effect.context<Services>())
      const first: string[] = []
      const second: string[] = []
      const held = yield* hub.register("mine", filter)
      yield* hub.boundary(held)
      yield* hub.open(held, labels(first))
      const patterns = Effect.succeed([])
      const chunk = { kind: "chunk", message: draft, channel: "message_chunk", chunk: "hi", patterns } as const
      const failed = { kind: "draft", message: { ...draft, status: "failed" } } as const
      const [joining, published] = yield* duringRegistration(
        hub,
        insertMessage(sql, "durable"),
        Effect.forkChild(Effect.andThen(sink.publish("mine", chunk), sink.publish("mine", failed))),
      )
      yield* Fiber.join(published)
      yield* hub.boundary(joining)
      yield* hub.open(joining, labels(second))
      const live = ["message_chunk:draft", "message_data:draft"]
      expect(first).toEqual(["message_data:durable", ...live])
      expect(second).toEqual(live)
    }).pipe(Effect.provide(hubLayer)),
  )
})
