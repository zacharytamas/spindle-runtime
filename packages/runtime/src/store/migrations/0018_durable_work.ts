import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Server design note rules 22 and 23: the facts that let any process of the project start, hold, or configure a tree's
// work. Every thread stores its root, so a claim reads the root's hold and settings without a recursive query. The
// partial indexes hold only pending work, so a scan of the whole file costs what is pending, not what is stored.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`ALTER TABLE binding ADD COLUMN project_root TEXT`
  yield* sql`ALTER TABLE threads ADD COLUMN root_id TEXT`
  yield* sql`ALTER TABLE threads ADD COLUMN work_held INTEGER NOT NULL DEFAULT 0 CHECK (work_held IN (0, 1))`
  yield* sql`ALTER TABLE threads ADD COLUMN settings_seq INTEGER`
  yield* sql`ALTER TABLE threads ADD COLUMN settings_json TEXT`
  yield* sql`ALTER TABLE threads ADD COLUMN script_holder TEXT`
  yield* sql`WITH RECURSIVE tree(id, root) AS (SELECT id, id FROM threads WHERE parent_id IS NULL
      UNION ALL SELECT t.id, tree.root FROM threads t JOIN tree ON t.parent_id = tree.id)
    UPDATE threads SET root_id = tree.root FROM tree WHERE tree.id = threads.id`
  // Every insert path gets its root here, including a row a caller writes without naming one.
  yield* sql`CREATE TRIGGER threads_root AFTER INSERT ON threads WHEN NEW.root_id IS NULL BEGIN
      UPDATE threads SET root_id = coalesce((SELECT root_id FROM threads WHERE id = NEW.parent_id), NEW.id)
      WHERE id = NEW.id;
    END`
  yield* sql`CREATE INDEX queue_woken ON queue (thread_id) WHERE disposition = 'pending' AND wake = 1`
  // Audit finding 11: only an eligible child, so a terminated or failed start adds nothing to a poll.
  yield* sql`CREATE INDEX threads_unstarted ON threads (id) WHERE parent_id IS NOT NULL AND initialized_at IS NULL
    AND terminated_at IS NULL AND start_failed_at IS NULL`
  yield* sql`CREATE INDEX threads_scripted ON threads (script_holder) WHERE script_holder IS NOT NULL`
})
