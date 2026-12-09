import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { ChildProcess } from "effect/process"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { SqlClient } from "effect/sql/SqlClient"
import { CurrentTransformer } from "effect/sql/Statement"
import type { Statement } from "effect/sql/Statement"
import { appLayer } from "#runtime/test/server/app.ts"
import { listing } from "#runtime/test/server/listing-fixtures.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

type Read = ReturnType<Statement<unknown>["compile"]>
const counter = decodeURIComponent(new URL("listing-steps.py", import.meta.url).pathname)

const measure = Effect.fn(function* (file: string, reads: Read[], filters: string[]) {
  const sql = yield* SqlClient
  const matched = new Set<string>()
  const partial = yield* sql<{ name: string }>`SELECT name FROM pragma_index_list('threads') WHERE partial=1`
  for (const index of partial) {
    const columns = yield* sql<{ name: string }>`SELECT name FROM pragma_index_info(${index.name}) ORDER BY seqno`
    const names = columns.map((row) => row.name)
    if (
      names.slice(0, filters.length).toSorted().join(",") === filters.toSorted().join(",") &&
      names.slice(filters.length, filters.length + 2).join(",") === "last_activity_at,id"
    ) {
      matched.add(index.name)
    }
  }
  const details: string[] = []
  for (const [query, args] of reads) {
    const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, args)
    details.push(...plan.map((row) => row.detail))
  }
  expect(reads.map(([query]) => query).join("\n"), "actual request reads exact maintained totals").toMatch(
    /\bthread_counts\b/iu,
  )
  const indexes = details.flatMap(
    (detail) => /USING (?:COVERING )?INDEX (?<name>\S+)/iu.exec(detail)?.groups?.name ?? [],
  )
  expect(
    indexes.filter((name) => matched.has(name)),
    "page uses its live ordering index",
  ).not.toEqual([])
  const spawner = yield* ChildProcessSpawner
  const replay = JSON.stringify(reads, (_, value: unknown) => {
    if (value instanceof Uint8Array) {
      return { bytes: [...value] }
    }
    if (typeof value === "bigint") {
      return { integer: value.toString() }
    }
    return value
  })
  const output = yield* spawner
    .string(ChildProcess.make("python3", [counter, file, replay]), { includeStderr: true })
    .pipe(Effect.timeout("10 seconds"))
  expect(output.trim(), "VM steps").toMatch(/^[1-9]\d*$/u)
  return Number(output.trim())
})

const firstPages = (size: number) =>
  withDatabaseFile((file) =>
    Effect.gen(function* () {
      const reads: Read[] = []
      const { sql, page, scope } = yield* listing.pipe(
        Effect.provideService(CurrentTransformer, (statement) => {
          const compiled = statement.compile()
          if (/^\s*(?:SELECT|WITH)\b/iu.test(compiled[0])) {
            reads.push(compiled)
          }
          return Effect.succeed(statement)
        }),
      )
      // The newest 60% are tombstones. Distinct owners and agents grow the counts table too, exposing a scanned total.
      yield* sql`WITH RECURSIVE n(k) AS (VALUES(1) UNION ALL SELECT k+1 FROM n WHERE k<${size})
    INSERT INTO threads(id,agent_id,owner,arguments,created_at,purged_at)
    SELECT 't'||k, CASE k%2 WHEN 0 THEN 'assistant' ELSE 'agent-'||k END,
      CASE k%4 WHEN 0 THEN 'key:operator' WHEN 1 THEN 'key:operator' ELSE 'key:owner-'||k END,
      '{}',k,CASE WHEN k>${size * 0.4} THEN k END FROM n`
      const costs: number[] = []
      const levels = ["admin", "owner"] as const
      // Bun leaves an EXPLAIN QUERY PLAN statement in progress, which refuses a later VACUUM, so every snapshot comes first.
      for (const level of levels) {
        yield* scope(level)
        yield* sql`VACUUM INTO ${`${file}-${level}`}`
      }
      for (const level of levels) {
        yield* scope(level)
        const snapshot = `${file}-${level}`
        for (const agent of [false, true]) {
          reads.length = 0
          const result = yield* page(`?limit=3${agent ? "&agent_id=assistant" : ""}`)
          expect([result.threads.length, result.hasMore]).toEqual([3, true])
          const filters = [...(level === "owner" ? ["owner"] : []), ...(agent ? ["agent_id"] : [])]
          costs.push(yield* measure(snapshot, [...reads], filters))
        }
      }
      return costs
    }).pipe(Effect.provide(appLayer())),
  )

describe("listing query cost", () => {
  it.live(
    "bounds first-page and count VM steps across 100 and 10,000 threads for all four partial indexes",
    () =>
      Effect.gen(function* () {
        const small = yield* firstPages(100)
        const large = yield* firstPages(10_000)
        for (const [i, baseline] of small.entries()) {
          // A fixed-size page may take a few extra seek instructions on the taller B-tree.
          expect(large[i], `shape ${i}, 100 rows took ${baseline} VM steps`).toBeLessThanOrEqual(baseline + 100)
        }
      }),
    45_000,
  )
})
