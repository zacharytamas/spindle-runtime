import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// M4-5 fix round 1, F1: a row whose current value an ancestor supplied, by a propagated setEnv or a scopedEnv transfer,
// is inherited configuration, never the thread's own, so a decision cannot pair it with the thread's destination. The
// transfer mark cannot say this, because it stays after a local write. A row written before this migration whose origin
// cannot be told is inherited when it was transferred or when an ancestor holds a row of the same name.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`ALTER TABLE thread_env ADD COLUMN inherited INTEGER NOT NULL DEFAULT 0 CHECK (inherited IN (0, 1))`
  yield* sql`WITH RECURSIVE above(id, ancestor) AS (
      SELECT id, parent_id FROM threads WHERE parent_id IS NOT NULL
      UNION ALL SELECT above.id, t.parent_id FROM above JOIN threads t ON t.id = above.ancestor
        WHERE t.parent_id IS NOT NULL)
    UPDATE thread_env SET inherited = 1 WHERE transfer = 1 OR EXISTS (
      SELECT 1 FROM above JOIN thread_env a ON a.thread_id = above.ancestor
      WHERE above.id = thread_env.thread_id AND a.name = thread_env.name)`
})
