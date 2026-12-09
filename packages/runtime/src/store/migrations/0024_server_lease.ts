import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Client API design note rule 1: the serving holder's lease. The slot keeps at most one row, and the cascade deletes the
// row in the transaction that deletes its holder. started_at is printed in a refusal and decides nothing.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`
    CREATE TABLE server_lease (
      slot INTEGER PRIMARY KEY CHECK (slot = 1),
      holder_id TEXT NOT NULL REFERENCES holders (id) ON DELETE CASCADE,
      pid INTEGER NOT NULL,
      started_at INTEGER NOT NULL
    ) STRICT`
})
