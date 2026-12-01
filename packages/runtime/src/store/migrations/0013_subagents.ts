import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// The child registry, sessions, the durable wake, and message provenance. Design note docs/design/subagents.md section 1.
// The registry is a rowid table, so its rowid is creation order. Its parent, creation time, and initial arguments live
// on the child's threads row.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`CREATE TABLE subagents (
    reference TEXT PRIMARY KEY REFERENCES threads (id),
    side TEXT NOT NULL CHECK (side IN ('a', 'b')),
    relationship TEXT NOT NULL,
    agent TEXT NOT NULL,
    title TEXT,
    description TEXT NOT NULL,
    blocking INTEGER NOT NULL CHECK (blocking IN (0, 1)),
    thread_name TEXT NOT NULL,
    spawn_group_id TEXT,
    parent_communication TEXT NOT NULL CHECK (parent_communication IN ('implicit', 'explicit')),
    status_text TEXT
  ) STRICT`
  yield* sql`CREATE INDEX threads_by_parent ON threads (parent_id)`
  yield* sql`ALTER TABLE threads ADD COLUMN creation_arguments TEXT`
  yield* sql`ALTER TABLE threads ADD COLUMN session_id TEXT`
  yield* sql`ALTER TABLE threads ADD COLUMN session_due TEXT CHECK (session_due IN ('a', 'b'))`
  yield* sql`ALTER TABLE threads ADD COLUMN session_seq INTEGER`
  yield* sql`ALTER TABLE threads ADD COLUMN session_flow TEXT`
  yield* sql`ALTER TABLE threads ADD COLUMN initialized_at INTEGER`
  yield* sql`ALTER TABLE threads ADD COLUMN start_failed_at INTEGER`
  yield* sql`ALTER TABLE queue ADD COLUMN wake INTEGER NOT NULL DEFAULT 0 CHECK (wake IN (0, 1))`
  yield* sql`ALTER TABLE messages ADD COLUMN subagent_id TEXT REFERENCES subagents (reference)`
})
