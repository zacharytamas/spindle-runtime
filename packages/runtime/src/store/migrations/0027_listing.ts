import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// The four filter shapes of a listing: every live thread, by agent, by owner, and by both. An unused key is ''.
const shapes = (owner: string, agent: string) => `SELECT 'all' AS shape, '' AS owner, '' AS agent_id
  UNION ALL SELECT 'agent', '', ${agent}
  UNION ALL SELECT 'owner', ${owner}, '' WHERE ${owner} IS NOT NULL
  UNION ALL SELECT 'owner_agent', ${owner}, ${agent} WHERE ${owner} IS NOT NULL`

// Adds delta to each total a live row counts in. A row with no owner counts only in the admin shapes.
const bump = (row: "NEW" | "OLD", delta: 1 | -1, owner = `${row}.owner`) => `INSERT INTO thread_counts
  SELECT shape, owner, agent_id, ${delta} FROM (${shapes(owner, `${row}.agent_id`)}) WHERE ${row}.purged_at IS NULL
  ON CONFLICT (shape, owner, agent_id) DO UPDATE SET total = total + excluded.total;`

// Client API design note rules 18 and 19 (Client API section 7). last_activity_at is the newest of creation, a run's
// start, and a message's created_at, in microseconds, and only ever rises. thread_counts holds the exact total of each
// filter shape, so a listing reads its total without a scan. Each partial index skips tombstones and serves one shape's
// page in (last_activity_at, id) order, so the first page costs the same at any number of threads.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`ALTER TABLE threads ADD COLUMN last_activity_at INTEGER`
  yield* sql`UPDATE threads SET last_activity_at = max(created_at, run_since,
    coalesce((SELECT max(created_at) FROM messages WHERE thread_id = threads.id), 0))`
  yield* sql`CREATE TABLE thread_counts (shape TEXT NOT NULL, owner TEXT NOT NULL, agent_id TEXT NOT NULL,
    total INTEGER NOT NULL, PRIMARY KEY (shape, owner, agent_id)) WITHOUT ROWID`
  yield* sql`INSERT INTO thread_counts
    SELECT 'all', '', '', count(*) FROM threads WHERE purged_at IS NULL
    UNION ALL SELECT 'agent', '', agent_id, count(*) FROM threads WHERE purged_at IS NULL GROUP BY agent_id
    UNION ALL SELECT 'owner', owner, '', count(*) FROM threads
      WHERE purged_at IS NULL AND owner IS NOT NULL GROUP BY owner
    UNION ALL SELECT 'owner_agent', owner, agent_id, count(*) FROM threads
      WHERE purged_at IS NULL AND owner IS NOT NULL GROUP BY owner, agent_id`
  // 0025's one insert trigger, extended: a child takes its parent's owner, and is counted under that owner.
  yield* sql`DROP TRIGGER threads_owner`
  yield* sql.unsafe(`CREATE TRIGGER threads_owner AFTER INSERT ON threads BEGIN
    UPDATE threads SET owner = coalesce(NEW.owner, (SELECT owner FROM threads WHERE id = NEW.parent_id)),
      last_activity_at = coalesce(NEW.last_activity_at, NEW.created_at) WHERE id = NEW.id;
    ${bump("NEW", 1, "(SELECT owner FROM threads WHERE id = NEW.id)")}
  END`)
  yield* sql.unsafe(`CREATE TRIGGER threads_counts_update AFTER UPDATE OF agent_id, purged_at ON threads
    WHEN OLD.agent_id IS NOT NEW.agent_id OR (OLD.purged_at IS NULL) <> (NEW.purged_at IS NULL) BEGIN
    ${bump("OLD", -1)}
    ${bump("NEW", 1)}
  END`)
  yield* sql.unsafe(`CREATE TRIGGER threads_counts_delete AFTER DELETE ON threads BEGIN ${bump("OLD", -1)} END`)
  yield* sql`CREATE TRIGGER threads_run_activity AFTER UPDATE OF run_since ON threads
    WHEN NEW.run_since > NEW.last_activity_at BEGIN
    UPDATE threads SET last_activity_at = NEW.run_since WHERE id = NEW.id;
  END`
  // The message write path already updates its thread's revision, so the same statement raises the activity.
  yield* sql`DROP TRIGGER messages_insert_revision`
  yield* sql`CREATE TRIGGER messages_insert_revision AFTER INSERT ON messages BEGIN
    UPDATE threads SET revision = revision + 1,
      last_activity_at = max(coalesce(last_activity_at, 0), NEW.created_at) WHERE id = NEW.thread_id;
  END`
  for (const [name, keys] of [
    ["threads_listing_all", ""],
    ["threads_listing_agent", "agent_id, "],
    ["threads_listing_owner", "owner, "],
    ["threads_listing_owner_agent", "owner, agent_id, "],
  ]) {
    yield* sql.unsafe(`CREATE INDEX ${name} ON threads (${keys}last_activity_at, id) WHERE purged_at IS NULL`)
  }
})
