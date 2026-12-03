import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Design note rule 47 and decision D6: a row a parent transferred keeps its display type and carries the mark that
// decides disclosure. threads_by_parent already serves the setEnv walk, so no index is added (probe at d5583827).
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`ALTER TABLE thread_env ADD COLUMN transfer INTEGER NOT NULL DEFAULT 0 CHECK (transfer IN (0, 1))`
})
