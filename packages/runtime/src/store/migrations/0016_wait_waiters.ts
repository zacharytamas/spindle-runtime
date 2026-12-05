import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Design note rule C34: a blocking wait's waiters, the flow its call runs in and every flow of the call's chain, as a JSON
// array, so a wait that would close a cycle is found in any process. A row from before this column reads as waited on
// by its origin flow alone.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`ALTER TABLE subagent_waits ADD COLUMN waiters TEXT`
})
