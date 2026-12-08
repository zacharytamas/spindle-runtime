import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Server design note rules 44 to 46: one row per refused create. A row binds one logical create, its parent, side,
// relationship entry, target and the graph its transfer resolved, and keeps the create's input apart from its validated
// arguments. sealed_values holds a request-bound envelope only while a POST stages its values, and is null otherwise.
// The partial indexes keep the deadline sweep and an owner change's sweep to the pending rows.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`
    CREATE TABLE env_requests (
      id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL REFERENCES threads (id),
      owner_agent TEXT NOT NULL,
      owner_flow TEXT,
      side TEXT NOT NULL CHECK (side IN ('a', 'b')),
      relationship TEXT NOT NULL,
      target TEXT NOT NULL,
      scope_json TEXT NOT NULL,
      input_json TEXT NOT NULL,
      validated_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'consumed', 'expired')),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      sealed_values TEXT
    ) STRICT`
  yield* sql`CREATE INDEX env_requests_due ON env_requests (expires_at) WHERE status = 'pending'`
  yield* sql`CREATE INDEX env_requests_by_parent ON env_requests (parent_id) WHERE status = 'pending'`
})
