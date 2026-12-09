import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Client API design note rule 17: message reads order by created_at, then seq. messages_visible serves the default
// read, which leaves out silent and nested messages, and M5-6's preview.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`CREATE INDEX messages_by_time ON messages (thread_id, created_at, seq)`
  yield* sql`CREATE INDEX messages_visible ON messages (thread_id, created_at, seq) WHERE silent = 0 AND depth = 0`
})
