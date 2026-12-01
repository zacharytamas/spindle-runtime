import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import type { ExecutionEvent } from "#runtime/execution/step.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { seedChild, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

// Design note rules C2 and C3: the settings a run reports with are one entry per tree, keyed by its root, and only an
// admitted human send replaces it, at its commit.

const pendingWake = (threadId: string) =>
  SqlClient.use(
    (sql) =>
      sql`INSERT INTO queue(thread_id,kind,payload,queued_at,wake) VALUES (${threadId},'message','{"role":"user","content":"pending"}',0,1)`,
  )

const observer = (seen: Array<string>, name: string) => (event: ExecutionEvent) =>
  Effect.sync(() => {
    if (event.type === "message" && event.message.content?.endsWith("] pending")) seen.push(name)
  })

it.effect("rules C2 and C3 a send to one child sets the settings its sibling's takeover reports with", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadStore
    const sql = yield* SqlClient
    const supervisor = yield* ThreadSupervisor
    const { id } = yield* threads.createThread({ agentId: "assistant" })
    const [first, second] = [yield* seedChild(id), yield* seedChild(id)]
    expect.assert(first && second)
    yield* sql`UPDATE threads SET initialized_at=1 WHERE parent_id=${id}`
    supervisor.control(second.id)
    yield* supervisor.stopAll
    yield* pendingWake(second.id)
    const seen: Array<string> = []
    yield* supervisor.send(first.id, "replace", { observe: observer(seen, "first send") })
    yield* TestClock.adjust("250 millis")
    yield* supervisor.settled(second.id)
    expect(seen).toEqual(["first send"])
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("rule C3 a send that admission refuses leaves the tree's settings and the stop", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadStore
    const sql = yield* SqlClient
    const supervisor = yield* ThreadSupervisor
    const { id } = yield* threads.createThread({ agentId: "assistant" })
    const child = yield* seedChild(id)
    yield* sql`UPDATE threads SET initialized_at=1 WHERE id=${child.id}`
    const seen: Array<string> = []
    yield* supervisor.send(id, "install", { observe: observer(seen, "admitted send") })
    yield* supervisor.stopAll
    yield* pendingWake(child.id)
    const refused = yield* Effect.result(
      supervisor.send(id, "refused", { retries: -1, observe: observer(seen, "refused send") }),
    )
    expect(refused).toMatchObject({ _tag: "Failure", failure: { _tag: "InvalidOption" } })
    for (let n = 0; n < 2; n++) yield* TestClock.adjust("250 millis")
    expect(yield* sql`SELECT disposition FROM queue WHERE thread_id=${child.id}`).toEqual([{ disposition: "pending" }])
    yield* supervisor.send(id, "again", { observe: observer(seen, "second send") })
    yield* TestClock.adjust("250 millis")
    yield* supervisor.settled(child.id)
    expect(seen).toEqual(["second send"])
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("rule C3 a throwing onAdmitted is logged and the send's run still runs", () => {
  const logs: Array<string> = []
  return Effect.gen(function* () {
    const threads = yield* ThreadStore
    const supervisor = yield* ThreadSupervisor
    const { id } = yield* threads.createThread({ agentId: "assistant" })
    const delivery = yield* supervisor.send(id, "hello", {
      onAdmitted: () => {
        throw new Error("observer broke")
      },
    })
    expect(delivery.status).toMatchObject({ state: "idle" })
    expect(logs.join("\n")).toContain("onAdmitted threw: observer broke")
  }).pipe(Effect.provide(makeLayer(treeSetup().setup, { logs })))
})
