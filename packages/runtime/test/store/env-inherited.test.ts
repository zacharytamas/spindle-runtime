import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { SqliteLive } from "#platform"
import { external } from "#runtime/store/model.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { inMemory, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { openPreM4 } from "#runtime/test/store/pre-m4-fixture.ts"
import { opened, randomKey } from "#runtime/test/store/sealed-fixtures.ts"

// M4-5 fix round 1, F1: the store records whether an ancestor supplied a row's current value.

const flags = (threadId: string) =>
  ThreadStore.use((store) =>
    Effect.map(store.listEnv(threadId), (rows) => rows.map((row) => [row.name, row.inherited] as const)),
  )

const childOf = (parentId: string, transfers: ReadonlyArray<{ name: string; value: string; type: "secret" }>) =>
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
      external,
    ),
  )

// A tree written by a pre-M4 process, whose rows carry no record of where their values came from.
const legacyTree = Effect.gen(function* () {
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

describe("inherited environment rows", () => {
  it.effect("a propagated or transferred value is inherited until the thread writes its own", () =>
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const { id } = yield* store.createThread({ agentId: "parent" })
      const child = yield* store.createThread({ agentId: "child", parentId: id })
      const walk = { declarers: [], problem: () => undefined }
      const initial = yield* store.setEnv(id, "TOKEN", "fixture-token", "secret", external, walk)
      const propagated = yield* flags(child.id)
      yield* store.setEnv(child.id, "TOKEN", "fixture-token", "secret", external)
      const local = yield* flags(child.id)
      const { reference } = yield* childOf(id, [{ name: initial.name, value: initial.value, type: "secret" }])
      expect({ root: yield* flags(id), propagated, local, transferred: yield* flags(reference) }).toEqual({
        root: [["TOKEN", false]],
        propagated: [["TOKEN", true]],
        local: [["TOKEN", false]],
        transferred: [["TOKEN", true]],
      })
    }).pipe(Effect.provide(inMemory)),
  )

  it.effect("0019 marks a legacy row inherited when it was transferred or an ancestor holds its name", () =>
    withDatabaseFile((db) =>
      Effect.gen(function* () {
        yield* legacyTree.pipe(Effect.provide(SqliteLive({ filename: db })))
        const rows = yield* Effect.forEach(["root", "child", "grandchild"], flags, { concurrency: 1 }).pipe(
          Effect.provide(opened(db, randomKey())),
        )
        expect(rows).toEqual([
          [["KEY", false]],
          [
            ["KEY", true],
            ["URL", false],
          ],
          [
            ["KEY", true],
            ["TOKEN", true],
          ],
        ])
      }),
    ),
  )
})
