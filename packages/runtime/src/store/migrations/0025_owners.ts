import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Client API design note section 1 and decision 2: a root's owner is the ThreadUser id of the key that created it, and
// null for a tree a CLI command created. A child takes its parent's owner on every insert path, as threads_root copies
// root_id, and nothing updates it. deleting_at and purged_at arrive before their first reader: rule 6's lookup treats a
// tombstone as missing. Every key M4 made becomes admin, and a new key is an owner key unless it says otherwise.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`ALTER TABLE threads ADD COLUMN owner TEXT`
  yield* sql`ALTER TABLE threads ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'`
  yield* sql`ALTER TABLE threads ADD COLUMN deleting_at INTEGER`
  yield* sql`ALTER TABLE threads ADD COLUMN purged_at INTEGER`
  yield* sql`CREATE TRIGGER threads_owner AFTER INSERT ON threads
      WHEN NEW.owner IS NULL AND NEW.parent_id IS NOT NULL BEGIN
      UPDATE threads SET owner = (SELECT owner FROM threads WHERE id = NEW.parent_id) WHERE id = NEW.id;
    END`
  yield* sql`ALTER TABLE api_keys ADD COLUMN scope TEXT NOT NULL DEFAULT 'owner' CHECK (scope IN ('owner', 'admin'))`
  yield* sql`UPDATE api_keys SET scope = 'admin'`
})
