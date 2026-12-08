import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Follow-up items 10 and 16: a root holds, sealed, the classifications its tree's admitted work needs, so a claim in
// any process redacts what the admitting process classified.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`ALTER TABLE threads ADD COLUMN classified TEXT`
})
