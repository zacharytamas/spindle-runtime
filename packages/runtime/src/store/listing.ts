import { Effect } from "effect"
import { BeginTransaction, SqlClient } from "effect/sql/SqlClient"
import { unyielding } from "#runtime/store/database.ts"
import { text, textColumn, threadColumns, toThread } from "#runtime/store/schema.ts"
import type { Text, ThreadRow } from "#runtime/store/schema.ts"

export interface ListingQuery {
  readonly limit: number
  readonly offset: number
  // An owner key's ThreadUser id, or undefined for an admin key.
  readonly owner: string | undefined
  readonly agentId: string | undefined
}

type ListingRow = ThreadRow & {
  readonly last_activity_at: number
  readonly preview: Text | null
  readonly preview_at: number | null
}

// Client API design note rules 18 and 19 (Client API section 7): one deferred read transaction holds the total, which
// thread_counts keeps exact per filter shape, and the page in (last_activity_at, id) descending order. The filter
// spells the partial indexes' condition, so the shape's index serves the page and no tombstone is walked. Each thread
// joins its newest visible message, which messages_visible finds.
export const listThreads = ({ limit, offset, owner, agentId }: ListingQuery) =>
  SqlClient.use((sql) =>
    Effect.gen(function* () {
      const shape = [owner === undefined ? [] : ["owner"], agentId === undefined ? [] : ["agent"]].flat().join("_")
      const [count] = yield* sql<{ total: number }>`SELECT total FROM thread_counts
        WHERE shape = ${shape || "all"} AND owner = ${owner ?? ""} AND agent_id = ${agentId ?? ""}`
      const where = sql.and([
        sql`purged_at IS NULL`,
        ...(owner === undefined ? [] : [sql`owner = ${owner}`]),
        ...(agentId === undefined ? [] : [sql`agent_id = ${agentId}`]),
      ])
      const rows = yield* sql<ListingRow>`SELECT p.*, ${sql.literal(textColumn("m.content", "preview"))},
        m.created_at AS preview_at
        FROM (SELECT ${sql.literal(threadColumns)}, last_activity_at, (SELECT seq FROM messages
            WHERE thread_id = threads.id AND silent = 0 AND depth = 0 ORDER BY created_at DESC, seq DESC LIMIT 1) AS newest
          FROM threads WHERE ${where} ORDER BY last_activity_at DESC, id DESC LIMIT ${limit} OFFSET ${offset}) AS p
        LEFT JOIN messages AS m ON m.seq = p.newest ORDER BY p.last_activity_at DESC, p.id DESC`
      const total = count?.total ?? 0
      const threads = rows.map((row) => ({
        thread: toThread(row),
        lastActivityAt: row.last_activity_at,
        preview: text(row.preview),
        previewAt: row.preview_at,
      }))
      return { threads, total, hasMore: offset + rows.length < total }
    }).pipe(sql.withTransaction, Effect.provideService(BeginTransaction, "BEGIN"), unyielding),
  )
