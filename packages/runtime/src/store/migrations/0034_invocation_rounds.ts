import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`CREATE TABLE invocation_conversation (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    store TEXT NOT NULL,
    digest TEXT NOT NULL,
    root_id TEXT NOT NULL UNIQUE REFERENCES threads(id) ON DELETE CASCADE,
    question_binding TEXT NOT NULL
  )`
  yield* sql`CREATE TRIGGER invocation_conversation_fixed BEFORE UPDATE ON invocation_conversation
    BEGIN SELECT RAISE(ABORT, 'a conversation binding never changes'); END`
  yield* sql`CREATE TABLE invocation_rounds (
    id TEXT PRIMARY KEY NOT NULL,
    root_id TEXT NOT NULL REFERENCES invocation_conversation(root_id) ON DELETE CASCADE,
    session TEXT NOT NULL,
    due TEXT NOT NULL CHECK (due IN ('a', 'b')),
    last_seq INTEGER NOT NULL,
    questions TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('waiting', 'accepted', 'published')),
    expires_at INTEGER,
    answers TEXT,
    owner_worker TEXT,
    owner_pid INTEGER,
    response TEXT,
    CHECK (state = 'accepted' OR expires_at IS NOT NULL),
    CHECK ((state = 'waiting') = (answers IS NULL)),
    CHECK ((answers IS NULL) = (owner_worker IS NULL) AND (answers IS NULL) = (owner_pid IS NULL)),
    CHECK ((state = 'published') = (response IS NOT NULL))
  )`
})
