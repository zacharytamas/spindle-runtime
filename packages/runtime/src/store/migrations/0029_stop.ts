import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Client API design note rule 25: the flow that a stop names. Every earlier thread names none, so it settles as before.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`ALTER TABLE threads ADD COLUMN stop_flow TEXT`
})
