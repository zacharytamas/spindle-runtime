import { expect, it } from "@effect/vitest"
import { Effect, Result } from "effect"
import * as Migrator from "effect/sql/Migrator"
import { SqlClient } from "effect/sql/SqlClient"
import { gate } from "#conformance/scenarios/harness.ts"
import { SqliteLive } from "#platform"
import { createThread } from "#runtime/execution/trigger.ts"
import m0 from "#runtime/store/migrations/0001_threads.ts"
import m1 from "#runtime/store/migrations/0002_revision.ts"
import m2 from "#runtime/store/migrations/0003_claims.ts"
import m3 from "#runtime/store/migrations/0004_message_admission.ts"
import m4 from "#runtime/store/migrations/0005_result_prompt.ts"
import m5 from "#runtime/store/migrations/0006_waiting_senders.ts"
import m6 from "#runtime/store/migrations/0007_session_turns.ts"
import m7 from "#runtime/store/migrations/0008_handler_delivery.ts"
import m8 from "#runtime/store/migrations/0009_queue_agent.ts"
import m9 from "#runtime/store/migrations/0010_thread_env.ts"
import m10 from "#runtime/store/migrations/0011_handoff_entry.ts"
import m11 from "#runtime/store/migrations/0012_files.ts"
import { external } from "#runtime/store/model.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { createChild, registry, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { inMemory, storeAt, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const migrateTo12 = Migrator.make({})({
  loader: Migrator.fromRecord({
    "0001_threads": m0,
    "0002_revision": m1,
    "0003_claims": m2,
    "0004_message_admission": m3,
    "0005_result_prompt": m4,
    "0006_waiting_senders": m5,
    "0007_session_turns": m6,
    "0008_handler_delivery": m7,
    "0009_queue_agent": m8,
    "0010_thread_env": m9,
    "0011_handoff_entry": m10,
    "0012_files": m11,
  }),
})
const schema = Effect.gen(function* schema() {
  const sql = yield* SqlClient
  const cols = (table: string) => sql.unsafe<{ name: string; dflt_value: string | null }>(`PRAGMA table_info(${table})`)
  expect((yield* cols("subagents")).map((c) => c.name).sort()).toStrictEqual(
    [
      "reference",
      "side",
      "relationship",
      "agent",
      "title",
      "description",
      "blocking",
      "thread_name",
      "spawn_group_id",
      "parent_communication",
      "status_text",
    ].sort()
  )
  expect((yield* cols("threads")).map((c) => c.name)).toStrictEqual(
    expect.arrayContaining([
      "creation_arguments",
      "session_id",
      "session_due",
      "session_seq",
      "session_flow",
      "initialized_at",
      "start_failed_at",
    ])
  )
  expect(yield* cols("queue")).toContainEqual(expect.objectContaining({ name: "wake", dflt_value: "0" }))
  expect((yield* cols("messages")).map((c) => c.name)).toContain("subagent_id")
  expect(yield* sql`PRAGMA index_info(threads_by_parent)`).toMatchObject([{ name: "parent_id" }])
})

it.effect("section 1 installs migration 0013 on a fresh database", () => schema.pipe(Effect.provide(inMemory)))

it.effect("section 1 upgrades version 12 and keeps existing threads and queue entries", () =>
  withDatabaseFile((filename) =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient
        yield* migrateTo12
        yield* sql`INSERT INTO threads (id,agent_id,arguments,created_at) VALUES ('old','lead','{}',1)`
        yield* sql`INSERT INTO queue(thread_id,kind,payload,queued_at) VALUES ('old','message','{"role":"user","content":"saved"}',1)`
      }).pipe(Effect.provide(SqliteLive({ filename })))
      yield* Effect.gen(function* () {
        yield* schema
        const sql = yield* SqlClient
        expect(yield* sql`SELECT id, creation_arguments, initialized_at FROM threads`).toEqual([
          { id: "old", creation_arguments: null, initialized_at: null },
        ])
        expect(yield* sql`SELECT thread_id,wake,payload FROM queue`).toEqual([
          { thread_id: "old", wake: 0, payload: '{"role":"user","content":"saved"}' },
        ])
      }).pipe(Effect.provide(storeAt(filename)))
    })
  )
)

const root = () => ThreadStore.use((s) => s.createThread({ agentId: "assistant" }))
const storeModule = "#runtime/store/SubagentStore.ts" as const
const registryStore = Effect.gen(function* registryStore() {
  const sql = yield* SqlClient
  expect(yield* sql`SELECT name FROM sqlite_master WHERE name='subagents'`, "durable child registry").toHaveLength(1)
  const { SubagentStore } = yield* Effect.promise(
    (): Promise<typeof import("#runtime/store/SubagentStore.ts")> => import(storeModule)
  )
  return yield* SubagentStore
})
const create = (parentId: string, origin: WriteOrigin = external) =>
  Effect.gen(function* create() {
    const store = yield* registryStore
    return yield* store.create(
      parentId,
      {
        side: "a",
        relationship: "work_notes",
        agentId: "notes",
        title: null,
        description: "Work notebook",
        blocking: 0,
        threadName: "book",
        parentCommunication: "implicit",
        maxInstances: 1,
        creationArguments: { topic: "tides" },
        firstMessage: { role: "user", content: "tides", metadata: { forwarded_from: parentId } },
      },
      origin
    )
  })
const counts = SqlClient.use(
  (sql) =>
    sql`SELECT (SELECT COUNT(*) FROM threads WHERE parent_id IS NOT NULL) AS children,(SELECT COUNT(*) FROM subagents) AS registry,(SELECT COUNT(*) FROM queue) AS queued`
)

it.effect("rule 17 commits one child, registry row and forwarded user wake entry together", () =>
  Effect.gen(function* () {
    const { id } = yield* root()
    const { reference } = yield* create(id)
    const sql = yield* SqlClient
    expect(yield* counts).toEqual([{ children: 1, registry: 1, queued: 1 }])
    expect(yield* sql`SELECT * FROM threads WHERE parent_id=${id}`).toMatchObject([
      { id: reference, agent_id: "notes", arguments: '{"topic":"tides"}', creation_arguments: '{"topic":"tides"}' },
    ])
    expect(yield* sql`SELECT * FROM subagents`).toMatchObject([
      {
        reference,
        side: "a",
        relationship: "work_notes",
        agent: "notes",
        thread_name: "book",
        blocking: 0,
        parent_communication: "implicit",
      },
    ])
    const [entry] = yield* sql<{ payload: string }>`SELECT * FROM queue`
    expect(entry).toMatchObject({ thread_id: reference, wake: 1, kind: "message" })
    expect(JSON.parse(entry?.payload ?? "null")).toStrictEqual({
      role: "user",
      content: "tides",
      metadata: { forwarded_from: id },
    })
  }).pipe(Effect.provide(inMemory))
)

it.effect("rule 15 competing connections share a cap and termination releases the slot", () =>
  withDatabaseFile((filename) =>
    Effect.gen(function* () {
      const { id } = yield* root()
      const ready = gate()
      let opened = 0
      const compete = Effect.gen(function* compete() {
        yield* registryStore
        if (++opened === 2) {
          ready.release()
        }
        yield* Effect.promise(() => ready.opened)
        return yield* Effect.result(create(id))
      })
      const outcomes = yield* Effect.all([compete, compete.pipe(Effect.provide(storeAt(filename)))], { concurrency: 2 })
      const won = outcomes.find(Result.isSuccess)
      const refused = outcomes.find(Result.isFailure)
      expect.assert(won, "neither connection created a child")
      const ref = won.success.reference
      expect(refused?.failure).toMatchObject({
        _tag: "SubagentMaxInstances",
        relationship: "work_notes",
        maxInstances: 1,
        references: [ref],
      })
      expect(yield* counts).toEqual([{ children: 1, registry: 1, queued: 1 }])
      yield* RunStore.use((s) => s.terminate(ref, external))
      expect((yield* create(id)).reference).not.toBe(ref)
    }).pipe(Effect.provide(storeAt(filename)))
  )
)

it.effect("rule 17 a displaced origin, expiry at commit and termination roll back every child row", () =>
  Effect.gen(function* () {
    const { id } = yield* root()
    let checks = 0
    const late = { kind: "handle", flowId: null, terminated: null, expired: () => ++checks > 1 } as const
    for (const [origin, tag] of [
      [{ kind: "flow", flowId: "gone" }, "FlowEnded"],
      [late, "HandleExpired"],
    ] as const) {
      expect(yield* Effect.flip(create(id, origin))).toMatchObject({ _tag: tag })
      expect(yield* counts).toEqual([{ children: 0, registry: 0, queued: 0 }])
    }
    yield* RunStore.use((s) => s.terminate(id, external))
    expect(yield* Effect.flip(create(id))).toMatchObject({ _tag: "ThreadTerminated" })
    expect(yield* counts).toEqual([{ children: 0, registry: 0, queued: 0 }])
  }).pipe(Effect.provide(inMemory))
)

it.effect("section 1 lists in creation order and resolves only direct children of the addressed parent", () =>
  Effect.gen(function* () {
    const parent = yield* root()
    const other = yield* root()
    const a = yield* create(parent.id)
    const g = yield* create(a.reference)
    const b = yield* create(other.id)
    yield* RunStore.use((s) => s.terminate(a.reference, external))
    const c = yield* create(parent.id)
    const store = yield* registryStore
    expect((yield* store.list(parent.id)).map((r) => r.reference)).toStrictEqual([a.reference, c.reference])
    expect(yield* store.get(parent.id, a.reference)).toMatchObject(a)
    expect(yield* store.get(parent.id, g.reference)).toBeUndefined()
    expect(yield* store.get(parent.id, b.reference)).toBeUndefined()
  }).pipe(Effect.provide(inMemory))
)

it.effect(
  "section 1 lifecycle precedence preserves the raw label over idle, running, parked, failed and terminated states",
  () =>
    Effect.gen(function* () {
      const parent = yield* createThread("assistant")
      const ref = yield* createChild(parent.id, "asker")
      yield* settled(ref)
      const sql = yield* SqlClient
      for (const [state, session, due, terminated, status] of [
        ["idle", null, "b", null, "idle"],
        ["running", "open", "b", null, "running"],
        ["failed", null, null, null, "failed"],
        ["idle", "open", null, null, "idle"],
        ["failed", "open", "b", null, "awaiting_human"],
        ["failed", "open", "b", 1, "terminated"],
      ] as const) {
        yield* sql`UPDATE threads SET run_state=${state},run_reason=NULL,session_id=${session},session_due=${due},terminated_at=${terminated} WHERE id=${ref}`
        for (const label of [null, "working"]) {
          yield* sql`UPDATE subagents SET status_text=${label} WHERE reference=${ref}`
          const display = status === "idle" || status === "running" ? (label ?? status) : status
          expect(yield* registry(parent.id)).toMatchObject([{ reference: ref, status: display, statusText: label }])
        }
      }
    }).pipe(Effect.provide(treeSetup().layer))
)

it.effect("rule 3 a stop_on_response to asker's human side is visible through subagents from code", () =>
  Effect.gen(function* () {
    const parent = yield* createThread("assistant")
    const child = yield* createChild(parent.id, "asker")
    yield* settled(child)
    expect((yield* ThreadStore.use((s) => s.getThread(child))).status.reason).toBe("stop_on_response")
    expect(yield* registry(parent.id)).toMatchObject([{ reference: child, status: "awaiting_human" }])
  }).pipe(Effect.provide(treeSetup().layer))
)
