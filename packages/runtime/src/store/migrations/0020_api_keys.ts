import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Server design note decision 1 and rule 10: a key is stored as the SHA-256 of the printed credential, never in plain
// text. A revoked key keeps its row, so its name stays taken.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`
    CREATE TABLE api_keys (
      name TEXT NOT NULL UNIQUE,
      hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER
    ) STRICT`
})
