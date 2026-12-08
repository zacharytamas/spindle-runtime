import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { SqliteLive } from "#platform"
import { external, INSTANCE_ORIGIN } from "#runtime/store/model.ts"
import type { ThreadEnv } from "#runtime/store/model.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { inMemory, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { openPreM4 } from "#runtime/test/store/pre-m4-fixture.ts"
import { opened, randomKey } from "#runtime/test/store/sealed-fixtures.ts"

// M4-5 fix round 2, F1: the store records the origin of each row's current value, the thread that chose it or the
// instance, and keeps it through propagation and transfer.

const origins = (threadId: string) =>
  ThreadStore.use((store) =>
    Effect.map(store.listEnv(threadId), (rows) => rows.map((row) => [row.name, row.origin] as const))
  )

const childOf = (parentId: string, transfers: readonly Omit<ThreadEnv, "transfer">[]) =>
  SubagentStore.use((store) =>
    store.create(
      parentId,
      {
        relationship: "child",
        agentId: "child",
        description: "Child",
        side: "a",
        title: null,
        threadName: "child",
        creationArguments: {},
        blocking: 0,
        maxInstances: 2,
        parentCommunication: "implicit",
        firstMessage: { role: "user", content: "start" },
        transfers,
      },
      external
    )
  )

// A tree written by a pre-M4 process, whose rows carry no record of where their values came from.
const legacyTree = Effect.gen(function* legacyTree() {
  const sql = yield* SqlClient
  yield* openPreM4
  yield* sql`INSERT INTO threads(id, parent_id, agent_id, arguments, created_at) VALUES
    ('root', NULL, 'assistant', '{}', 0), ('child', 'root', 'assistant', '{}', 0),
    ('grandchild', 'child', 'assistant', '{}', 0)`
  yield* sql`INSERT INTO thread_env(thread_id, name, value, type, transfer) VALUES
    ('root', 'KEY', 'fixture-root-key', 'secret', 0), ('child', 'KEY', 'fixture-root-key', 'secret', 0),
    ('child', 'URL', 'https://child.invalid', 'text', 0), ('grandchild', 'KEY', 'fixture-root-key', 'secret', 0),
    ('grandchild', 'TOKEN', 'fixture-transferred', 'secret', 1)`
})

// What a process older than the origin column writes: its setEnv, its propagation and its transfer. The transfer's
// copied seal does not open under its new name, so the origins are read from the column itself.
const olderWrites = (threadId: string) =>
  Effect.gen(function* olderWrites() {
    const sql = yield* SqlClient
    yield* sql`INSERT INTO thread_env (thread_id, name, sealed, type)
      SELECT thread_id, name, sealed, type FROM thread_env WHERE thread_id = ${threadId} AND name = 'OWN'
      ON CONFLICT (thread_id, name) DO UPDATE SET sealed = excluded.sealed, type = coalesce(NULL, thread_env.type)`
    yield* sql`INSERT INTO thread_env (thread_id, name, sealed, type, transfer)
      SELECT thread_id, name, sealed, type, 0 FROM thread_env WHERE thread_id = ${threadId} AND name = 'PROPAGATED'
      ON CONFLICT (thread_id, name) DO UPDATE SET sealed = excluded.sealed, type = excluded.type,
        transfer = max(thread_env.transfer, excluded.transfer)`
    yield* sql`INSERT INTO thread_env (thread_id, name, sealed, type, transfer)
      SELECT thread_id, 'COPIED', sealed, type, 1 FROM thread_env WHERE thread_id = ${threadId} AND name = 'OWN'`
    return yield* sql<{ name: string; origin: string | null }>`SELECT name, origin FROM thread_env
      WHERE thread_id = ${threadId} ORDER BY name`
  })

function keptOrigins() {
  return Effect.gen(function* () {
    const store = yield* ThreadStore
    const { id } = yield* store.createThread({ agentId: "parent" })
    const child = yield* store.createThread({ agentId: "child", parentId: id })
    const walk = { declarers: [], problem: () => undefined }
    const initial = yield* store.setEnv(id, "TOKEN", "fixture-token", "secret", external, walk)
    const propagated = yield* origins(child.id)
    yield* store.setEnv(child.id, "TOKEN", "fixture-token", "secret", external)
    const local = yield* origins(child.id)
    const instance = {
      name: "FROM_INSTANCE",
      value: "fixture-instance",
      type: "secret",
      origin: INSTANCE_ORIGIN,
    } as const
    const { reference } = yield* childOf(id, [{ ...initial, type: "secret" }, instance])
    const grand = yield* childOf(reference, [{ name: "LEGACY", value: "fixture-legacy", type: "secret", origin: null }])
    expect({
      root: yield* origins(id),
      propagated,
      local,
      transferred: yield* origins(reference),
      unknown: yield* origins(grand.reference),
    }).toStrictEqual({
      root: [["TOKEN", id]],
      propagated: [["TOKEN", id]],
      local: [["TOKEN", child.id]],
      transferred: [
        ["FROM_INSTANCE", INSTANCE_ORIGIN],
        ["TOKEN", id],
      ],
      unknown: [["LEGACY", null]],
    })
  }).pipe(Effect.provide(inMemory))
}

describe("environment row origins", () => {
  it.effect(
    "a value keeps the origin of the thread or instance that chose it through propagation and transfer",
    keptOrigins
  )

  it.effect("a write by a process older than the origin column leaves the row's origin unknown", () =>
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const { id } = yield* store.createThread({ agentId: "parent" })
      yield* store.setEnv(id, "OWN", "fixture-own", "secret", external)
      yield* store.setEnv(id, "PROPAGATED", "fixture-propagated", "secret", external)
      expect(yield* olderWrites(id)).toEqual([
        { name: "COPIED", origin: null },
        { name: "OWN", origin: null },
        { name: "PROPAGATED", origin: null },
      ])
    }).pipe(Effect.provide(inMemory))
  )

  it.effect("0019 gives a legacy row its thread's origin only when no ancestor could have supplied it", () =>
    withDatabaseFile((db) =>
      Effect.gen(function* () {
        yield* legacyTree.pipe(Effect.provide(SqliteLive({ filename: db })))
        const rows = yield* Effect.forEach(["root", "child", "grandchild"], origins, { concurrency: 1 }).pipe(
          Effect.provide(opened(db, randomKey()))
        )
        expect(rows).toStrictEqual([
          [["KEY", "root"]],
          [
            ["KEY", null],
            ["URL", "child"],
          ],
          [
            ["KEY", null],
            ["TOKEN", null],
          ],
        ])
      })
    )
  )
})
