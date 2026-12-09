import { Config, ConfigProvider, Effect, Layer, Result } from "effect"
import { Base64 } from "effect/encoding"
import { SqlClient } from "effect/sql/SqlClient"
import { open, SqliteLive, seal } from "#platform"
import type { Configuration } from "#runtime/execution/config-snapshot.ts"
import { text, textColumn } from "#runtime/store/schema.ts"
import type { Text } from "#runtime/store/schema.ts"
import { processKey } from "#runtime/store/sealed.ts"

// Design note rule 32: SQL cannot read or write a sealed value, so a test that inspects or seeds thread_env directly
// does it here, with the key the store used: the process's own for a :memory: database, the suite's for a file
// (vitest.config.ts).
const encoded = Effect.runSync(
  Config.String("SPINDLE_ENCRYPTION_KEY").pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv()))),
)
const suiteKey = Result.getOrThrow(Base64.decode(encoded))

// The suite's key as a command reads it, for a test that gives a command an environment of its own, and as the startup
// record of rule 26 holds it.
export const suiteEnv = { SPINDLE_ENCRYPTION_KEY: encoded }
export const suiteSettings: Configuration["settings"] = new Map<string, Result.Result<string | undefined>>([
  ["SPINDLE_ENCRYPTION_KEY", Result.succeed(encoded)],
  ["SPINDLE_ENCRYPTION_KEY_FILE", Result.succeed(undefined)],
])

const keyFor = (sql: SqlClient) =>
  Effect.map(sql<{ file: string }>`PRAGMA database_list`, ([main]) => (main?.file ? suiteKey : processKey))

export interface PlainRow {
  readonly thread_id: string
  readonly name: string
  readonly value: string
  readonly type: "text" | "secret"
  readonly transfer: number
}

// Every row, opened in place, in primary key order.
const plainRows = (sql: SqlClient) =>
  Effect.gen(function* () {
    const key = yield* keyFor(sql)
    const rows = yield* sql<Omit<PlainRow, "name" | "value"> & { name: Text; sealed: Text }>`
      SELECT thread_id, ${sql.literal(textColumn("name"))}, ${sql.literal(textColumn("sealed"))}, type, transfer
      FROM thread_env ORDER BY thread_id, name`
    return rows.map(({ sealed, ...row }): PlainRow => {
      const name = text(row.name)
      return { ...row, name, value: open(key, row.thread_id, name, text(sealed)) }
    })
  })

// The columns a test names, of the rows it picks, as a SELECT of those columns returns them.
export const plainSelect = <K extends keyof PlainRow>(
  sql: SqlClient,
  columns: readonly K[],
  where: (row: PlainRow) => boolean = () => true,
) =>
  Effect.map(plainRows(sql), (rows) =>
    rows.filter(where).map((row) => Object.fromEntries(columns.map((c) => [c, row[c]])) as Pick<PlainRow, K>),
  )

// The same, on a connection of the test's own to a database file.
export const plainSelectAt = <K extends keyof PlainRow>(
  db: string,
  columns: readonly K[],
  where?: (row: PlainRow) => boolean,
) =>
  SqlClient.use((sql) => plainSelect(sql, columns, where)).pipe(
    Effect.provide(Layer.fresh(SqliteLive({ filename: db }))),
  )

// A value sealed for its row, for a test that writes thread_env itself.
export const sealedFor = (sql: SqlClient, threadId: string, name: string, value: string) =>
  Effect.map(keyFor(sql), (key) => seal(key, threadId, name, value))
export const sealedAt = (threadId: string, name: string, value: string) => seal(suiteKey, threadId, name, value)
