import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Client API design note rule 27 (B10): the root and owner of each unfinished deletion, recorded at its first mark. Its
// retry takes the same lock and the same access check after an ancestor's deletion removed the addressed row.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`CREATE TABLE deletions (
    deletion TEXT PRIMARY KEY,
    root TEXT NOT NULL,
    owner TEXT
  )`
  yield* sql`INSERT INTO deletions (deletion, root, owner)
    SELECT DISTINCT t.id, t.root_id, t.owner FROM deletion_members m JOIN threads t ON t.id = m.deletion`
})
