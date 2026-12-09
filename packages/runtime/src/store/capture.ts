import { Effect } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"

// Client API design note rule 33: TEMP triggers on the serving connection copy each change of a watched thread into
// temp.frames, in the writing transaction. Each row holds event-time values, so a later update or delete cannot change
// it, and a rollback removes its own rows. A message delete captures nothing (Client API section 13 item 4).

// The message columns a frame row holds, named as messages names them, so a read selects frames with messageColumns.
const MESSAGE = [
  "caller_seq",
  "id",
  "role",
  "content",
  "name",
  "tool_calls",
  "tool_call_id",
  "tool_status",
  "status",
  "attachments",
  "reasoning_content",
  "reasoning_details",
  "prompt",
  "created_at",
  "parent_id",
  "depth",
  "silent",
  "metadata",
  "subagent_id",
]

// SQLite refuses a qualified table name as the target of a trigger's INSERT. A TEMP trigger finds temp tables first.
const watched = (thread: string) => `${thread} IN (SELECT thread_id FROM temp.watched)`

const messageTrigger = (event: "INSERT" | "UPDATE") =>
  `CREATE TEMP TRIGGER IF NOT EXISTS frames_message_${event.toLowerCase()} AFTER ${event} ON main.messages
    WHEN ${watched("NEW.thread_id")}
    BEGIN INSERT INTO frames (kind, thread_id, ${MESSAGE.join(", ")})
      VALUES ('message', NEW.thread_id, ${MESSAGE.map((column) => `NEW.${column}`).join(", ")}); END`

// Rule 36: a client send's draft is the record its queue entry describes, under the id the send reserved.
const draft = (status: "pending" | "failed") =>
  `INSERT INTO frames (kind, thread_id, id, role, content, attachments, status, created_at, depth, silent, metadata)
    VALUES ('draft', NEW.thread_id, NEW.message_id, json_extract(NEW.payload, '$.role'),
      json_extract(NEW.payload, '$.content'), json_extract(NEW.payload, '$.attachments'), '${status}', NEW.queued_at,
      0, 0, '{}');`

const STATEMENTS = [
  "PRAGMA temp_store = MEMORY",
  "CREATE TEMP TABLE IF NOT EXISTS watched (thread_id TEXT PRIMARY KEY) WITHOUT ROWID",
  `CREATE TEMP TABLE IF NOT EXISTS frames (seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, thread_id TEXT NOT NULL,
    ${MESSAGE.join(", ")}, run_state, run_since, run_reason)`,
  messageTrigger("INSERT"),
  messageTrigger("UPDATE"),
  `CREATE TEMP TRIGGER IF NOT EXISTS frames_status AFTER UPDATE OF run_state, run_since, run_reason ON main.threads
    WHEN ${watched("NEW.id")} AND (OLD.run_state IS NOT NEW.run_state OR OLD.run_since IS NOT NEW.run_since
      OR OLD.run_reason IS NOT NEW.run_reason)
    BEGIN INSERT INTO frames (kind, thread_id, run_state, run_since, run_reason)
      VALUES ('status', NEW.id, NEW.run_state, NEW.run_since, NEW.run_reason); END`,
  `CREATE TEMP TRIGGER IF NOT EXISTS frames_send AFTER INSERT ON main.queue
    WHEN NEW.message_id IS NOT NULL AND ${watched("NEW.thread_id")}
    BEGIN ${draft("pending")} END`,
  `CREATE TEMP TRIGGER IF NOT EXISTS frames_send_failed AFTER UPDATE OF disposition ON main.queue
    WHEN NEW.message_id IS NOT NULL AND NEW.disposition = 'failed_delivery'
      AND OLD.disposition IS NOT 'failed_delivery' AND ${watched("NEW.thread_id")}
    BEGIN ${draft("failed")} END`,
]

// Run once at serve startup, on the one connection that serves. Nothing it creates reaches the file.
export const installCapture = (sql: SqlClient) =>
  Effect.forEach(STATEMENTS, (statement) => sql.unsafe(statement), { concurrency: 1, discard: true })

// Rule 30: a thread is watched while any connection holds it, from before its upgrade is accepted. Unwatching drops the
// frames no connection will take, so a later subscriber never receives them as history.
export const setWatched = (sql: SqlClient, threadId: string, watching: boolean) =>
  watching
    ? sql`INSERT OR IGNORE INTO temp.watched (thread_id) VALUES (${threadId})`
    : sql`DELETE FROM temp.watched WHERE thread_id = ${threadId}`.pipe(
        Effect.andThen(sql`DELETE FROM temp.frames WHERE thread_id = ${threadId}`),
      )
