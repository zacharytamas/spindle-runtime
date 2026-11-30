import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// Thread files, design note docs/design/thread-files.md section 1. The root directory is implicit and has no row.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`CREATE TABLE files (
    thread_id TEXT NOT NULL REFERENCES threads (id),
    path TEXT NOT NULL,
    parent TEXT NOT NULL,
    name TEXT NOT NULL,
    is_directory INTEGER NOT NULL CHECK (is_directory IN (0, 1)),
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    content_id TEXT,
    metadata TEXT NOT NULL,
    width INTEGER,
    height INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, path)
  ) STRICT, WITHOUT ROWID`
  yield* sql`CREATE INDEX files_listing ON files (thread_id, parent, name)`
  yield* sql`CREATE INDEX files_content ON files (content_id)`
  yield* sql`CREATE TABLE file_chunks (
    content_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    data BLOB NOT NULL,
    UNIQUE (content_id, idx)
  ) STRICT`
})
