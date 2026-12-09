import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { fixture } from "#runtime/test/cli/chat-process.ts"
import { query, spindle, threadIn } from "#runtime/test/cli/processes.ts"
import { leaseTest } from "#runtime/test/server/lease-fixtures.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

describe("root creation", () => {
  it.effect("createThread immediately returns the inherited owner of a child", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const store = yield* ThreadStore
      yield* sql`INSERT INTO threads(id, agent_id, arguments, created_at, owner)
        VALUES ('parent', 'assistant', '{}', 1, 'key:writer')`
      const child = yield* store.createThread({ parentId: "parent", agentId: "worker" })
      expect((yield* store.getThread(child.id)).owner).toBe("key:writer")
      expect(child.owner).toBe("key:writer")
    }).pipe(Effect.provide(inMemory)),
  )

  leaseTest("spindle run creates an ownerless root and starts its immediate children with one birth hook each", (f) =>
    Effect.gen(function* () {
      const dir = fixture("subagents")
      const run = yield* spindle(f.gate, [
        "run",
        "hub",
        "-m",
        "hello",
        "--dir",
        dir,
        "--db",
        f.db,
        "--script",
        `${dir}/scripts/09-takeover.json`,
      ])
      expect(yield* run.exit, run.err.join("\n")).toBe(0)
      const root = yield* threadIn(run)
      const rows = yield* query(
        f.db,
        `SELECT t.id, t.agent_id, t.parent_id, t.owner, kv.value AS starts
        FROM threads t LEFT JOIN kv ON kv.thread_id=t.id AND kv.key='starts'`,
      )
      expect(rows.filter((r) => r.parent_id === null)).toEqual([
        { id: root, agent_id: "hub", parent_id: null, owner: null, starts: JSON.stringify([root]) },
      ])
      const children = rows.filter((r) => r.parent_id === root)
      expect(children.map((r) => r.agent_id).toSorted()).toEqual(["hub_branch", "hub_leaf"])
      for (const child of children) {
        expect(child.owner).toBeNull()
        expect(child.starts).toBe(JSON.stringify([child.id]))
      }
    }),
  )
})
