import { Effect } from "effect"
import { BeginTransaction } from "effect/sql/SqlClient"
import { unyielding } from "#runtime/store/database.ts"
import type { Database } from "#runtime/store/database.ts"
import { messageColumns, toMessage } from "#runtime/store/schema.ts"
import type { MessageRow } from "#runtime/store/schema.ts"
import { projected } from "#runtime/store/SubagentStore.ts"

export interface PageQuery {
  readonly limit: number
  readonly offset: number
  readonly order: "asc" | "desc"
  readonly includeSilent: boolean
  readonly depth: number
}

// Client API design note rule 17 (Client API section 11): a page orders by created_at, then seq, the same on every read.
// desc skips offset from the newest end, and every page is returned oldest first. One deferred read transaction holds
// the count and the page, so total and hasMore describe the page returned. The default filter spells messages_visible's
// condition, so that partial index serves it.
export const messagePages = ({ sql }: Database) => {
  const project = projected(sql)
  return (threadId: string, { limit, offset, order, includeSilent, depth }: PageQuery) =>
    Effect.gen(function* () {
      const where = sql.and([
        sql`thread_id = ${threadId}`,
        ...(includeSilent ? [] : [sql`silent = 0`]),
        depth === 0 ? sql`depth = 0` : sql`depth <= ${depth}`,
      ])
      const [count] = yield* sql<{ total: number }>`SELECT count(*) AS total FROM messages WHERE ${where}`
      const total = count?.total ?? 0
      const direction = sql.literal(order === "asc" ? "ASC" : "DESC")
      const rows = yield* sql<MessageRow>`SELECT ${sql.literal(messageColumns)} FROM messages WHERE ${where}
        ORDER BY created_at ${direction}, seq ${direction} LIMIT ${limit} OFFSET ${offset}`
      const oldestFirst = order === "asc" ? rows : rows.toReversed()
      const messages = yield* project(oldestFirst.map(toMessage))
      return { messages, total, hasMore: offset + rows.length < total }
    }).pipe(sql.withTransaction, Effect.provideService(BeginTransaction, "BEGIN"), unyielding)
}
