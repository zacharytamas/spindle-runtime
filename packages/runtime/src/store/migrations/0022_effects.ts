import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Server design note section 1 and rules 36 to 39: a scheduled effect lives here from scheduleEffect to its run's
// receipt. flow_id is null until a run claims the row, so the due index holds only unclaimed rows. M4-4 fix round 1, F9:
// attempts counts the row's claims, which a bound stops. Fix round 3, F5: the thread index adds the flow and the due order, so a
// settlement and a claim read only their own rows and the claim's order comes from the index.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`
    CREATE TABLE effects (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id),
      name TEXT NOT NULL,
      target TEXT NOT NULL,
      args TEXT NOT NULL,
      scheduled_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      flow_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0
    ) STRICT`
  yield* sql`CREATE INDEX effects_due ON effects (scheduled_at) WHERE flow_id IS NULL`
  yield* sql`CREATE INDEX effects_thread ON effects (thread_id, flow_id, scheduled_at, created_at)`
})
