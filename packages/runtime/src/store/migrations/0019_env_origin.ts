import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// M4-5 fix round 2, F1: thread_env.origin records where a row's current value came from, a thread's id or 'instance',
// so a decision pairs a destination only with credentials of the same origin. The column has no foreign key, so the
// origin outlives its thread.
//
// A legacy row is its own thread's when nothing was transferred to it and no ancestor holds its name, since a value
// reaches a descendant only from an ancestor's row, and Spindle deletes no row. Every other legacy row stays null, an
// origin that cannot be told, which no decision pairs with another slot.
//
// A writer older than this column inserts without an origin. The trigger makes such a write leave the row's origin
// unknown, so an older process on the same file cannot set a false origin or keep one its value no longer has.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`ALTER TABLE thread_env ADD COLUMN origin TEXT`
  yield* sql`WITH RECURSIVE above(id, ancestor) AS (
      SELECT id, parent_id FROM threads WHERE parent_id IS NOT NULL
      UNION ALL SELECT above.id, t.parent_id FROM above JOIN threads t ON t.id = above.ancestor
        WHERE t.parent_id IS NOT NULL)
    UPDATE thread_env SET origin = thread_id WHERE transfer = 0 AND NOT EXISTS (
      SELECT 1 FROM above JOIN thread_env a ON a.thread_id = above.ancestor
      WHERE above.id = thread_env.thread_id AND a.name = thread_env.name)`
  yield* sql`CREATE TRIGGER thread_env_unknown_origin BEFORE INSERT ON thread_env WHEN NEW.origin IS NULL
    BEGIN UPDATE thread_env SET origin = NULL WHERE thread_id = NEW.thread_id AND name = NEW.name; END`
})
