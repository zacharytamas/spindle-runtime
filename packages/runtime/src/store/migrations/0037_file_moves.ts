import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Thread files rule 10: a move keeps a file's content id, and copies share one, so each move stamps the rows it moves
// with its own id. A row that was never moved has none.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`ALTER TABLE files ADD COLUMN move_id TEXT`
})
