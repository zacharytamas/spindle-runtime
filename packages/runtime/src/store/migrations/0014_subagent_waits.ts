import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Blocking waits, one row per waiting invocation (docs/design/subagents.md section 1 and rules 31 to 37). The origin is
// the parent flow, plus the stored call's message sequence and wire id when the call has one (pre-test review R2). The
// answer columns stay null until a close, a start failure, or a failed delivery writes them. secret_names is the JSON
// list of names the parent's definitions declared secret when it inserted the wait, so a repair made after its run is
// gone classifies the parent's rows as the run did. It holds names only, never a value.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`CREATE TABLE subagent_waits (
    wait_id TEXT PRIMARY KEY,
    child TEXT NOT NULL REFERENCES threads (id),
    origin_flow TEXT NOT NULL,
    origin_seq INTEGER,
    origin_call TEXT,
    entry_seq INTEGER NOT NULL,
    secret_names TEXT NOT NULL,
    session_id TEXT,
    outcome TEXT CHECK (outcome IN ('success', 'failure', 'limit', 'start_failed', 'failed_delivery')),
    result TEXT,
    attachments TEXT
  ) STRICT`
  yield* sql`CREATE INDEX subagent_waits_by_entry ON subagent_waits (child, entry_seq)`
  yield* sql`CREATE INDEX subagent_waits_by_origin ON subagent_waits (origin_flow, origin_seq)`
})
