import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`CREATE TABLE thread_env (
    thread_id TEXT NOT NULL REFERENCES threads (id),
    name TEXT NOT NULL,
    value TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('text', 'secret')),
    PRIMARY KEY (thread_id, name)
  ) STRICT, WITHOUT ROWID`
})
