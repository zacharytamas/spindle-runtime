import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Client API design note rule 26: each deletion's recorded set, keyed by the addressed thread, until its final
// transaction. A retry reads the set it recorded.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`CREATE TABLE deletion_members (
    deletion TEXT NOT NULL,
    thread TEXT NOT NULL,
    PRIMARY KEY (deletion, thread)
  )`
})
