import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { text, textColumn } from "#runtime/store/schema.ts"
import type { Text } from "#runtime/store/schema.ts"
import { boundId, sealEnv } from "#runtime/store/sealed.ts"

// Design note rule 34: the rename fails every statement a pre-M4 process prepared that reads or writes a value, the
// rows are sealed in place, and binding records the key. The migrator's client carries the key (store/sqlite.ts).
// Rule 35 and fix round 2, item A: created says that this migrator run applied 0001 under the write lock its transaction
// holds, so the file never held a legacy row and needs no scrub. Every other run leaves the scrub to the open.
export const sealEnvironment = (created: boolean) =>
  Effect.gen(function* sealEnvironment() {
    const sql = yield* SqlClient
    yield* sql`ALTER TABLE thread_env RENAME COLUMN value TO sealed`
    const rows = yield* sql<{ thread_id: string; name: Text; sealed: Text }>`
    SELECT thread_id, ${sql.literal(textColumn("name"))}, ${sql.literal(textColumn("sealed"))} FROM thread_env`
    for (const row of rows) {
      const name = text(row.name)
      const sealed = sealEnv(sql, row.thread_id, name, text(row.sealed))
      yield* sql`UPDATE thread_env SET sealed = ${sealed} WHERE thread_id = ${row.thread_id} AND name = ${name}`
    }
    // scrubbed records that the open after this migration rewrote the file without the legacy bytes (store/sqlite.ts).
    yield* sql`CREATE TABLE binding (id INTEGER PRIMARY KEY CHECK (id = 1), key_id TEXT NOT NULL,
    scrubbed INTEGER NOT NULL DEFAULT 0 CHECK (scrubbed IN (0, 1))) STRICT`
    yield* sql`INSERT INTO binding (id, key_id, scrubbed) VALUES (1, ${boundId(sql)}, ${created ? 1 : 0})`
  })

export default sealEnvironment(false)
