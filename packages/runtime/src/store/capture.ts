import { Effect } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { textColumn } from "#runtime/store/schema.ts"
import type { ChildFacts } from "#runtime/store/SubagentStore.ts"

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

// Design note rule 24: the registry facts a read joins to a child's message, held at event time too, so a frame shows
// the child as it was when the message changed (fix round 1, finding 2). Each is a frame column child_<name>.
const CHILD = {
  reference: "s.reference",
  relationship: "s.relationship",
  agent: "s.agent",
  title: "s.title",
  description: "s.description",
  blocking: "s.blocking",
  thread_name: "s.thread_name",
  spawn_group_id: "s.spawn_group_id",
  status_text: "s.status_text",
  run_state: "t.run_state",
  terminated_at: "t.terminated_at",
  session_id: "t.session_id",
  session_due: "t.session_due",
}
const childColumns = Object.keys(CHILD).map((name) => `child_${name}`)
const CHILD_TEXT = new Set([
  "child_relationship",
  "child_agent",
  "child_title",
  "child_description",
  "child_thread_name",
  "child_status_text",
])

// What a drain selects of a frame's child facts, text read as a message read reads it.
export const childFrameColumns = childColumns
  .map((column) => (CHILD_TEXT.has(column) ? textColumn(column) : column))
  .join(", ")

export type ChildFrame =
  | { readonly child_reference: null }
  | ({ readonly child_reference: string } & { readonly [K in keyof ChildFacts as `child_${K}`]: ChildFacts[K] })

// A frame's child facts, or none for a message that names no child the registry held.
export const childOf = (row: ChildFrame): ChildFacts | undefined =>
  row.child_reference === null
    ? undefined
    : {
        relationship: row.child_relationship,
        agent: row.child_agent,
        title: row.child_title,
        description: row.child_description,
        blocking: row.child_blocking,
        thread_name: row.child_thread_name,
        spawn_group_id: row.child_spawn_group_id,
        status_text: row.child_status_text,
        run_state: row.child_run_state,
        terminated_at: row.child_terminated_at,
        session_id: row.child_session_id,
        session_due: row.child_session_due,
      }

// SQLite refuses a qualified table name as the target of a trigger's INSERT. A TEMP trigger finds temp tables first.
const watched = (thread: string) => `${thread} IN (SELECT thread_id FROM temp.watched)`

const messageTrigger = (event: "INSERT" | "UPDATE") =>
  `CREATE TEMP TRIGGER IF NOT EXISTS frames_message_${event.toLowerCase()} AFTER ${event} ON main.messages
    WHEN ${watched("NEW.thread_id")}
    BEGIN INSERT INTO frames (kind, thread_id, ${[...MESSAGE, ...childColumns].join(", ")})
      SELECT 'message', NEW.thread_id, ${[...MESSAGE.map((column) => `NEW.${column}`), ...Object.values(CHILD)].join(", ")}
      FROM (SELECT NEW.subagent_id AS reference) n LEFT JOIN main.subagents s ON s.reference = n.reference
      LEFT JOIN main.threads t ON t.id = s.reference; END`

// Rule 36: a client send's draft is the record its queue entry describes, under the id the send reserved.
const draft = (status: "pending" | "failed") =>
  `INSERT INTO frames (kind, thread_id, id, role, content, attachments, status, created_at, depth, silent, metadata)
    VALUES ('draft', NEW.thread_id, NEW.message_id, json_extract(NEW.payload, '$.role'),
      json_extract(NEW.payload, '$.content'), json_extract(NEW.payload, '$.attachments'), '${status}', NEW.queued_at,
      0, 0, '{}');`

const STATEMENTS = [
  "PRAGMA temp_store = MEMORY",
  "CREATE TEMP TABLE IF NOT EXISTS watched (thread_id TEXT PRIMARY KEY) WITHOUT ROWID",
  `CREATE TEMP TABLE IF NOT EXISTS frames (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, thread_id TEXT NOT NULL,
    ${MESSAGE.join(", ")}, run_state, run_since, run_reason, ${childColumns.join(", ")})`,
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

// The number of the last frame captured, drained or not. AUTOINCREMENT never gives a number twice.
export const newestFrame = (sql: SqlClient) =>
  sql<{ seq: number }>`SELECT seq FROM temp.sqlite_sequence WHERE name = 'frames'`.pipe(
    Effect.map(([row]) => row?.seq ?? 0),
    Effect.orElseSucceed(() => 0),
  )

// Rule 30: a thread is watched while any connection holds it, from before its upgrade is accepted. Unwatching drops the
// frames no connection will take, so a later subscriber never receives them as history.
export const setWatched = (sql: SqlClient, threadId: string, watching: boolean) =>
  watching
    ? sql`INSERT OR IGNORE INTO temp.watched (thread_id) VALUES (${threadId})`
    : sql`DELETE FROM temp.watched WHERE thread_id = ${threadId}`.pipe(
        Effect.andThen(sql`DELETE FROM temp.frames WHERE thread_id = ${threadId}`),
      )
