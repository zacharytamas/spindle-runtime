import { Effect } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { openClassified, sealClassified } from "#runtime/store/sealed.ts"

// Follow-up items 10 and 16: an admission's secret set joins its tree's sealed classifications in the admission's
// transaction, and a claim reads them before its run starts. Values are only ever added, so older pending work keeps
// what it needs. A value no source classifies any more stays classified for the tree, which over-redacts.

const rootOf = (sql: SqlClient, threadId: string) =>
  Effect.map(
    sql<{ id: string; classified: string | null }>`SELECT r.id, r.classified FROM threads t
      JOIN threads r ON r.id = t.root_id WHERE t.id = ${threadId}`,
    ([row]) => row && { id: row.id, values: row.classified === null ? [] : openClassified(sql, row.id, row.classified) }
  )

export const classify = (sql: SqlClient, threadId: string, values: ReadonlySet<string>) =>
  Effect.gen(function* classify() {
    if (values.size === 0) {
      return
    }
    const root = yield* rootOf(sql, threadId)
    if (root === undefined) {
      return
    }
    const union = new Set(root.values)
    for (const value of values) {
      union.add(value)
    }
    if (union.size === root.values.length) {
      return
    }
    yield* sql`UPDATE threads SET classified = ${sealClassified(sql, root.id, [...union])} WHERE id = ${root.id}`
  })

export const classifiedOf = (sql: SqlClient, threadId: string) =>
  Effect.map(rootOf(sql, threadId), (root) => root?.values ?? [])
