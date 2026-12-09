import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Client API design note rule 23: a client send's entry reserves the id that POST messages returned, and no other entry
// can hold it. Every earlier entry reserves nothing, so its message_id is null and it decodes as before.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`ALTER TABLE queue ADD COLUMN message_id TEXT`
  yield* sql`CREATE UNIQUE INDEX queue_message_id ON queue (message_id) WHERE message_id IS NOT NULL`
})
