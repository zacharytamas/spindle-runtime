import { describe, expect, it } from "@effect/vitest"
import type { Message } from "@standardagents/spec"
import { Data, Deferred, Effect, Exit, Fiber, Latch, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { vi } from "vitest"
import { onlineRedactor, rulesFor } from "#runtime/execution/chunk-redactor.ts"
import type { threadProjector } from "#runtime/execution/projection.ts"
import { transferMembers } from "#runtime/execution/redact.ts"
import { makeHub } from "#runtime/server/hub.ts"
import type { Filter } from "#runtime/server/hub.ts"
import { installCapture } from "#runtime/store/capture.ts"
import { marked } from "#runtime/store/database.ts"
import { until } from "#runtime/test/cli/processes.ts"
import { insertMessage } from "#runtime/test/server/durable-frame-fixtures.ts"
import { registryLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

class WatchFailed extends Data.TaggedError("WatchFailed") {}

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
    const entered = Latch.makeUnsafe()
    const { withTransaction } = sql
    const spy = vi.spyOn(sql, "withTransaction").mockImplementationOnce((eff) => {
      entered.openUnsafe()
      return withTransaction.call(sql, eff)
    })
    const registration = yield* Effect.forkChild(hub.register("mine", filter))
    yield* entered.await.pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())))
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

  it.live("delivers an event after the rows committed before it and before the rows committed after it", () =>
    Effect.gen(function* () {
      const sql = yield* watchedThread
      const hub = makeHub(false)
      const sink = hub.sink(yield* Effect.context<Services>())
      const emit = (eventType: string) =>
        sink.event("mine", { eventType, data: {}, timestamp: 1, screen: Effect.succeed(new Set()) })
      // The stores write through this client, whose transactions announce their commit to the hub.
      const written = marked(sql)
      const store = (id: string) => written.withTransaction(insertMessage(written, id))
      const first: string[] = []
      const second: string[] = []
      const paused = Latch.makeUnsafe()
      const resume = Latch.makeUnsafe()
      const open = yield* hub.register("mine", filter)
      yield* hub.boundary(open)
      yield* hub.open(open, (text) =>
        Effect.gen(function* () {
          yield* labels(first)(text)
          if (first.length === 1) {
            paused.openUnsafe()
            yield* resume.await
          }
        }),
      )
      const joining = yield* hub.register("mine", filter)
      yield* hub.boundary(joining)
      yield* Effect.forkScoped(hub.run)
      // The first frame holds the hub's lock, so what follows waits for one pass of the hub.
      emit("pause")
      yield* paused.await.pipe(Effect.timeout("2 seconds"))
      yield* store("before")
      yield* Effect.exit(
        written.withTransaction(Effect.andThen(insertMessage(written, "rolled-back"), Effect.fail(new WatchFailed()))),
      )
      emit("one")
      emit("two")
      yield* store("between")
      emit("three")
      yield* store("after")
      resume.openUnsafe()
      yield* until(
        "the last row",
        Effect.sync(() => first.includes("message_data:after")),
      )
      yield* hub.open(joining, labels(second))
      const expected = [
        "event:pause",
        "message_data:before",
        "event:one",
        "event:two",
        "message_data:between",
        "event:three",
        "message_data:after",
      ]
      expect(first).toEqual(expected)
      expect(second).toEqual(expected)
    }).pipe(Effect.provide(hubLayer)),
  )

  it.live("delivers an event after a row whose transaction has committed but not yet returned", () =>
    Effect.gen(function* () {
      const sql = yield* watchedThread
      const hub = makeHub(false)
      const sink = hub.sink(yield* Effect.context<Services>())
      const received: string[] = []
      const open = yield* hub.register("mine", filter)
      yield* hub.boundary(open)
      yield* hub.open(open, labels(received))
      yield* Effect.forkScoped(hub.run)
      yield* Effect.yieldNow
      const written = marked(sql)
      yield* written.withTransaction(
        Effect.andThen(
          written.afterCommit(
            Effect.sync(() =>
              sink.event("mine", { eventType: "progress", data: {}, timestamp: 1, screen: Effect.succeed(new Set()) }),
            ),
          ),
          insertMessage(written, "before"),
        ),
      )
      yield* until(
        "the event",
        Effect.sync(() => received.includes("event:progress")),
      )
      expect(received).toEqual(["message_data:before", "event:progress"])
    }).pipe(Effect.provide(hubLayer)),
  )

  it.live("delivers an event emitted before a commit that fails", () =>
    Effect.gen(function* () {
      const sql = yield* watchedThread
      const hub = makeHub(false)
      const sink = hub.sink(yield* Effect.context<Services>())
      const received: string[] = []
      const open = yield* hub.register("mine", filter)
      yield* hub.boundary(open)
      yield* hub.open(open, labels(received))
      yield* Effect.forkScoped(hub.run)
      yield* Effect.yieldNow
      const { withTransaction } = sql
      const spy = vi.spyOn(sql, "withTransaction").mockImplementationOnce((eff) =>
        withTransaction.call(
          sql,
          Effect.andThen(
            eff,
            Effect.suspend(() => {
              sink.event("mine", { eventType: "progress", data: {}, timestamp: 1, screen: Effect.succeed(new Set()) })
              return Effect.fail(new WatchFailed())
            }),
          ),
        ),
      )
      const written = marked(sql)
      expect(Exit.isFailure(yield* Effect.exit(written.withTransaction(insertMessage(written, "lost"))))).toBe(true)
      spy.mockRestore()
      yield* until(
        "the event",
        Effect.sync(() => received.length > 0),
      )
      expect(received).toEqual(["event:progress"])
    }).pipe(Effect.provide(hubLayer)),
  )

  it.live("finishes delivering another thread's events when the connection that started the drain goes away", () =>
    Effect.gen(function* () {
      const sql = yield* watchedThread
      yield* sql`INSERT INTO threads (id, agent_id, arguments, created_at) VALUES ('other', 'sample/labeled', '{}', 1)`
      const hub = makeHub(false)
      const sink = hub.sink(yield* Effect.context<Services>())
      const received: string[] = []
      const screening = Latch.makeUnsafe()
      const resume = Latch.makeUnsafe()
      const open = yield* hub.register("mine", filter)
      yield* hub.boundary(open)
      yield* hub.open(open, labels(received))
      const leaving = yield* hub.register("other", filter)
      const emit = (eventType: string, screen: Effect.Effect<ReadonlySet<string>>) =>
        sink.event("mine", { eventType, data: {}, timestamp: 1, screen })
      emit(
        "start",
        Effect.suspend(() => {
          screening.openUnsafe()
          return Effect.as(resume.await, new Set<string>())
        }),
      )
      emit("progress", Effect.succeed(new Set()))
      const boundary = yield* Effect.forkChild(hub.boundary(leaving))
      yield* screening.await
      const interrupted = yield* Effect.forkChild(Fiber.interrupt(boundary))
      yield* Effect.yieldNow
      resume.openUnsafe()
      yield* Fiber.join(interrupted)
      yield* hub.unregister(leaving)
      expect(received).toEqual(["event:start", "event:progress"])
    }).pipe(Effect.provide(hubLayer)),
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
      const delivered = Latch.makeUnsafe()
      yield* hub.open(connection, (text) =>
        labels(received)(text).pipe(Effect.andThen(Effect.sync(() => delivered.openUnsafe()))),
      )
      yield* delivered.await.pipe(Effect.timeout("2 seconds"))
      expect(received).toEqual(["snapshot", "event:progress"])
    }).pipe(Effect.provide(hubLayer)),
  )

  // M5-2 (audit finding 3): when connection 2 registers while connection 1 is open and deliverEvents wins the hub
  // lock first, connection 1 gets the event once and connection 2 still gets it buffered for after its snapshot.
  it.live("delivers an event emitted during a second connection's registration once to each connection", () =>
    Effect.gen(function* () {
      const sql = yield* watchedThread
      const hub = makeHub(false)
      const sink = hub.sink(yield* Effect.context<Services>())
      const first: string[] = []
      const second: string[] = []
      const firstGotRace = Latch.makeUnsafe()
      const conn1 = yield* hub.register("mine", filter)
      yield* hub.boundary(conn1)
      const blockingEntered = Latch.makeUnsafe()
      const blockingRelease = Latch.makeUnsafe()
      yield* hub.open(conn1, (text) =>
        Effect.gen(function* () {
          const parsed = JSON.parse(text)
          if (parsed.eventType === "blocker") {
            blockingEntered.openUnsafe()
            yield* blockingRelease.await
            return
          }
          yield* labels(first)(text)
          if (parsed.eventType === "race") {
            firstGotRace.openUnsafe()
          }
        }),
      )
      yield* sql`INSERT INTO threads (id, agent_id, arguments, created_at) VALUES ('other', 'sample/labeled', '{}', 1)`
      const wakeOther = yield* hub.register("other", filter)
      yield* Effect.forkScoped(hub.run)
      const heldPush = yield* Effect.forkChild(hub.pushEvent("mine", "blocker", {}, 1))
      yield* blockingEntered.await.pipe(Effect.timeout("2 seconds"))
      // While heldPush holds hub.lock, wake hub.run so deliverEvents queues #1 on hub.lock ahead of reg2.
      const wakeRan = Latch.makeUnsafe()
      sink.event("other", {
        eventType: "wake",
        data: {},
        timestamp: 1,
        screen: Effect.sync(() => {
          wakeRan.openUnsafe()
          return new Set()
        }),
      })
      for (let i = 0; i < 10; i++) {
        yield* Effect.yieldNow
      }
      const reg2 = yield* Effect.forkChild(hub.register("mine", filter))
      yield* Effect.yieldNow
      let screens = 0
      const secondDelivered = Latch.makeUnsafe()
      sink.event("mine", {
        eventType: "race",
        data: {},
        timestamp: 2,
        screen: Effect.sync(() => {
          screens += 1
          if (screens === 2) {
            secondDelivered.openUnsafe()
          }
          return new Set()
        }),
      })
      blockingRelease.openUnsafe()
      yield* Fiber.join(heldPush)
      yield* wakeRan.await.pipe(Effect.timeout("2 seconds"))
      yield* firstGotRace.await.pipe(Effect.timeout("2 seconds"))
      const conn2 = yield* Fiber.join(reg2)
      yield* secondDelivered.await.pipe(Effect.timeout("2 seconds"))
      yield* hub.boundary(conn2)
      yield* hub.open(conn2, labels(second))
      yield* hub.unregister(wakeOther)
      expect(first).toEqual(["event:race"])
      expect(second).toEqual(["event:race"])
    }).pipe(Effect.provide(hubLayer)),
  )

  // M5-2 (audit finding 4): a queued event waiting on a failing registration retires with that registration and is
  // never delivered to a later subscriber on the same thread.
  it.live("retires a queued event when the registration that was pending fails before joining", () =>
    Effect.gen(function* () {
      const sql = yield* watchedThread
      const hub = makeHub(false)
      const sink = hub.sink(yield* Effect.context<Services>())
      yield* Effect.forkScoped(hub.run)
      const entered = Latch.makeUnsafe()
      const release = Latch.makeUnsafe()
      const { withTransaction } = sql
      const spy = vi.spyOn(sql, "withTransaction").mockImplementationOnce(() => {
        entered.openUnsafe()
        return release.await.pipe(Effect.andThen(Effect.fail(new WatchFailed()))) as ReturnType<typeof withTransaction>
      })
      const firstReg = yield* Effect.forkChild(Effect.exit(hub.register("mine", filter)))
      yield* entered.await.pipe(Effect.timeout("2 seconds"))
      sink.event("mine", { eventType: "old", data: {}, timestamp: 1, screen: Effect.succeed(new Set()) })
      release.openUnsafe()
      const firstExit = yield* Fiber.join(firstReg)
      spy.mockRestore()
      expect(Exit.isFailure(firstExit)).toBe(true)
      const second = yield* hub.register("mine", filter)
      yield* hub.boundary(second)
      const received: string[] = []
      const gotFresh = Latch.makeUnsafe()
      yield* hub.open(second, (text) =>
        labels(received)(text).pipe(
          Effect.andThen(Effect.sync(() => received.includes("event:fresh") && gotFresh.openUnsafe())),
        ),
      )
      sink.event("mine", { eventType: "fresh", data: {}, timestamp: 2, screen: Effect.succeed(new Set()) })
      yield* gotFresh.await.pipe(Effect.timeout("2 seconds"))
      expect(received).toEqual(["event:fresh"])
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
      const screen = { rules: Effect.succeed({ patterns: [], short: undefined, context: 0 }) }
      const chunk = { kind: "chunk", message: draft, channel: "message_chunk", chunk: "hi", screen } as const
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

  // A value classified after its start left arrives as that start and a marker. A connection that has not sent the start
  // yet sends one marker for all it still holds.
  for (const [title, value, steps, expected, before = []] of [
    [
      "buffers a long value's start",
      "abcdefghijkl",
      ["see abcdefgh", "rotate", "ijkl", "open", "again", " tail"],
      "[redacted] tail",
    ],
    ["buffers a short value's start", ["KEY", "abcd"], ["see ab", "rotate", "cd now", "open"], "[redacted] now"],
    [
      "holds a value's start after it opened",
      "abcdefghijkl",
      ["see abcdefgh", "rotate", "open", "ijkl tail"],
      "see [redacted] tail",
    ],
    [
      "buffers a value's start and a marker inside it",
      "prefix12341234suffix",
      ["see prefix12341234", "rotate", "suffix tail", "open"],
      "[redacted] tail",
      ["12341234"],
    ],
  ] as const) {
    it.live(`shows no part of a value to a connection that ${title}`, () =>
      Effect.gen(function* () {
        yield* watchedThread
        const hub = makeHub(false)
        const sink = hub.sink(yield* Effect.context<Services>())
        const received: string[] = []
        const known = new Set<string>(before)
        let rules = rulesFor(known)
        const screen = { rules: Effect.sync(() => rules) }
        const run = onlineRedactor(screen)
        const learn = (values: Iterable<string>) => {
          for (const item of values) {
            known.add(item)
          }
          rules = rulesFor(known)
        }
        const joining = yield* hub.register("mine", filter)
        yield* hub.boundary(joining)
        const open = hub.open(joining, (text) => Effect.sync(() => received.push(JSON.parse(text).chunk ?? "")))
        const publish = (chunk: string) =>
          sink.publish("mine", {
            kind: "chunk",
            message: draft,
            channel: "message_chunk",
            chunk,
            joins: run.joins(),
            screen,
          })
        for (const step of steps) {
          if (step === "rotate") {
            learn(typeof value === "string" ? [value] : transferMembers([value]))
          } else if (step === "again") {
            learn(["morewords"])
          } else {
            yield* step === "open" ? open : Effect.flatMap(run.push(step), publish)
          }
        }
        yield* Effect.flatMap(run.flush, publish)
        yield* sink.publish("mine", { kind: "draft", message: { ...draft, status: "failed" } })
        expect(received.join("")).toBe(expected)
      }).pipe(Effect.provide(hubLayer)),
    )
  }
})
