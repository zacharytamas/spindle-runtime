import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import * as Statement from "effect/sql/Statement"
import { processId } from "#platform"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { pendingWake } from "#runtime/test/execution/durable-work-fixtures.ts"
import { seedChild } from "#runtime/test/execution/tree-fixtures.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

const seedIdle = SqlClient.use((sql) =>
  Effect.gen(function* () {
    // Both the 0017 baseline and the migrated schema can run the identical workload.
    const rooted = (yield* sql`PRAGMA table_info(threads)`).some((column) => column.name === "root_id")
    const id = "'idle-' || n"
    const parent = "CASE WHEN n%2=0 THEN 'idle-' || (n-1) END"
    yield* sql.unsafe(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<10000)
    INSERT INTO threads(id,parent_id,agent_id,arguments,created_at,initialized_at${rooted ? ",root_id" : ""})
    SELECT ${id},${parent},'assistant','{}',0,CASE WHEN n%2=0 THEN 1 END${rooted ? `,coalesce(${parent},${id})` : ""} FROM ids`)
    yield* sql`INSERT INTO queue(thread_id,kind,payload,queued_at,wake)
    SELECT id,'message','{"role":"user","content":"parked"}',0,0 FROM threads`
    yield* sql`INSERT INTO queue(thread_id,kind,payload,queued_at,wake,disposition)
      SELECT id,'message','null',0,1,'failed_delivery' FROM threads`
    expect(yield* sql`SELECT count(*) AS idle FROM threads WHERE run_state='idle'`).toEqual([{ idle: 10_000 }])
  }),
)

// Count the fixture rows selected by each partial index's actual predicate. An index
// covering every pending entry or every child is still proportional to idle threads.
const sparseIndexes = (table: "threads" | "queue", members: number) =>
  SqlClient.use((sql) =>
    Effect.gen(function* () {
      const schema = yield* sql<{ name: string; sql: string }>`SELECT name,sql FROM sqlite_schema
    WHERE type='index' AND tbl_name=${table} AND sql IS NOT NULL`
      const names: string[] = []
      for (const index of schema) {
        const predicate = index.sql.match(/\bWHERE\s+(?<predicate>[\s\S]+)$/iu)?.groups?.predicate
        if (!predicate) {
          continue
        }
        const [count] = yield* sql.unsafe<{ n: number }>(`SELECT count(*) AS n FROM ${table} WHERE ${predicate}`)
        if (count?.n === members) {
          names.push(index.name)
        }
      }
      return names
    }),
  )

// SQLite can print "SCAN c" for either a base table or a bounded materialized CTE aliased c.
// The bytecode identifies the physical b-tree. Temporary cursors have no sqlite_schema root page.
const plansFor = (statements: readonly ReturnType<Statement.Statement<unknown>["compile"]>[]) =>
  SqlClient.use((sql) =>
    Effect.gen(function* () {
      const schema = yield* sql<{
        rootpage: number
        name: string
      }>`SELECT rootpage,name FROM sqlite_schema WHERE rootpage>0`
      const names = new Map(schema.map((row) => [row.rootpage, row.name]))
      const details: string[] = []
      const walks: string[] = []
      for (const [query, params] of statements) {
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params)
        details.push(...plan.map((row) => row.detail))
        const code = yield* sql.unsafe<{ opcode: string; p1: number; p2: number; p3: number }>(
          `EXPLAIN ${query}`,
          params,
        )
        const cursors = new Map<number, string>()
        for (const { opcode, p1, p2, p3 } of code) {
          if (opcode === "OpenRead" && p3 === 0) {
            const name = names.get(p2)
            if (name) {
              cursors.set(p1, name)
            }
          } else if (opcode.startsWith("Open") || opcode === "Close") {
            cursors.delete(p1)
          } else if (opcode === "Rewind" || opcode === "Last") {
            const name = cursors.get(p1)
            if (name) {
              walks.push(name)
            }
          }
        }
      }
      return { details, walks }
    }),
  )

describe("database obligations", () => {
  it.effect("the production read finds both kinds of work through partial indexes among 10,000 idle threads", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadStore
      const runs = yield* RunStore
      const sql = yield* SqlClient
      yield* seedIdle
      const root = yield* threads.createThread({ agentId: "assistant" })
      const other = yield* threads.createThread({ agentId: "assistant" })
      const child = yield* seedChild(other.id)
      yield* pendingWake(root.id, "one")
      yield* pendingWake(root.id, "two")
      yield* sql`ANALYZE`
      const statements: ReturnType<Statement.Statement<unknown>["compile"]>[] = []
      const ids = yield* runs.treeObligations(null).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          Effect.sync(() => {
            statements.push(statement.compile())
            return statement
          }),
        ),
      )
      const { details, walks } = yield* plansFor(statements)
      const queueIndexes = yield* sparseIndexes("queue", 2)
      const childIndexes = yield* sparseIndexes("threads", 1)
      const used = (name: string) =>
        details.some((line) => line.includes(`INDEX ${name}`) && line.split(`INDEX ${name}`)[1]?.match(/^(?:\s|$)/u))
      const indexes = new Set([...childIndexes, ...queueIndexes])
      const fullScans = walks.filter((name) => !indexes.has(name))
      expect(
        {
          ids: [...ids].toSorted(),
          queue: queueIndexes.some(used),
          children: childIndexes.some(used),
          fullScans,
        },
        details.join("\n"),
      ).toStrictEqual({
        ids: [root.id, child.id].toSorted(),
        queue: true,
        children: true,
        fullScans: [],
      })
    }).pipe(Effect.provide(inMemory)),
  )
})

// Audit finding 11: a child that terminated or failed to start before its initialization is no obligation, so the
// file-wide read must not visit it. A zero-work file with 10,000 such children leaves both partial indexes empty.
it.effect("the production read visits no terminal child among 10,000 terminated or failed-start children", () =>
  Effect.gen(function* () {
    const runs = yield* RunStore
    const sql = yield* SqlClient
    const root = yield* ThreadStore.use((threads) => threads.createThread({ agentId: "assistant" }))
    yield* sql.unsafe(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<10000)
      INSERT INTO threads(id,parent_id,agent_id,arguments,created_at,terminated_at,start_failed_at)
      SELECT 'ended-' || n,'${root.id}','assistant','{}',0,CASE WHEN n%2=0 THEN 1 END,CASE WHEN n%2=1 THEN 1 END
      FROM ids`)
    yield* sql`ANALYZE`
    const ids = yield* runs.treeObligations(null)
    const members = yield* SqlClient.use((sql) =>
      Effect.gen(function* () {
        const schema = yield* sql<{ name: string; sql: string }>`SELECT name,sql FROM sqlite_schema
          WHERE type='index' AND name IN ('threads_unstarted','queue_woken')`
        const counts: Record<string, number> = {}
        for (const index of schema) {
          const predicate = index.sql.match(/\bWHERE\s+(?<predicate>[\s\S]+)$/iu)?.groups?.predicate ?? "1"
          const table = index.name === "queue_woken" ? "queue" : "threads"
          const [row] = yield* sql.unsafe<{ n: number }>(`SELECT count(*) AS n FROM ${table} WHERE ${predicate}`)
          counts[index.name] = row?.n ?? -1
        }
        return counts
      }),
    )
    expect({ ids, members }).toStrictEqual({ ids: [], members: { threads_unstarted: 0, queue_woken: 0 } })
  }).pipe(Effect.provide(inMemory)),
)

// Quality review, finding 5: the store refuses an ordinary start on a held tree under the write lock, so a caller that
// passes no stop of its own gets the same answer as the scan, and the claim changes nothing.
it.effect("finding 5 a bare claimStart on a held root with a pending wake refuses and leaves its run state", () =>
  Effect.gen(function* () {
    const runs = yield* RunStore
    const sql = yield* SqlClient
    const root = yield* ThreadStore.use((threads) => threads.createThread({ agentId: "assistant" }))
    yield* runs.acquireHolder({ id: "holder-1", pid: processId })
    yield* pendingWake(root.id, "woken")
    yield* sql`UPDATE threads SET work_held = 1 WHERE id = ${root.id}`
    const state = sql`SELECT run_state, holder_id, work_held FROM threads WHERE id = ${root.id}`
    const before = yield* state
    expect({
      scan: yield* runs.treeObligations(root.id),
      claimed: yield* runs.claimStart(root.id, { holder: "holder-1", flowId: "flow-1" }),
      state: yield* state,
    }).toStrictEqual({ scan: [], claimed: "held", state: before })
  }).pipe(Effect.provide(inMemory)),
)
