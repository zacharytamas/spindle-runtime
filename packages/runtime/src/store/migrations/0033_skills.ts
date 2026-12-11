import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// M7 design note section 3: Agent Skills belong to a principal, not a thread. owner_id is '' outside scope 'owner', so
// the unique key never compares a NULL.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`CREATE TABLE skills (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN ('owner', 'local', 'shared')),
    owner_id TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    version TEXT,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    updated_at INTEGER NOT NULL,
    UNIQUE (scope, owner_id, name)
  )`
  yield* sql`CREATE TABLE skill_files (
    skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    content TEXT NOT NULL,
    PRIMARY KEY (skill_id, path)
  )`
  yield* sql`CREATE INDEX skills_scope_owner ON skills(scope, owner_id, enabled, name)`
})
