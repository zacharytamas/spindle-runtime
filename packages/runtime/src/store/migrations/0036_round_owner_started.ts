import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// A null start time is one that was not known, or a round accepted before this column.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`ALTER TABLE invocation_rounds ADD COLUMN owner_started TEXT`
})
