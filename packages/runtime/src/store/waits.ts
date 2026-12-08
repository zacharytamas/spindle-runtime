import type { AttachmentRef } from "@standardagents/spec"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { nowMicros, pendingEffect, startObligation } from "#runtime/store/database.ts"
import { text, textColumn } from "#runtime/store/schema.ts"
import { someIndex } from "#runtime/untrusted.ts"

// Pre-test review R2: a wait names one call. A stored call is its caller message's sequence and its wire id. A call with
// no stored message, from a hook, a handler, a direct run, or a nested invokeTool, has neither.
export interface WaitOrigin {
  readonly flowId: string
  readonly call?: { readonly seq: number; readonly id: string } | undefined
  // Design note rule C34: the flows that cannot settle before the call returns, its own and every flow of its chain.
  readonly waiters?: readonly string[] | undefined
}

export type Outcome = "success" | "failure" | "limit" | "start_failed" | "failed_delivery"

export interface Answer {
  readonly outcome: Outcome
  readonly result: string
  // R1: the parent-local copies of a close's result attachments, the same references the implicit entry names.
  readonly attachments?: readonly AttachmentRef[] | undefined
}

// R1: the stored column holds the references as JSON, or null when the answer has none.
const refsOf = (column: string | null): readonly AttachmentRef[] | undefined =>
  column === null ? undefined : JSON.parse(column)

// What an observer reads in one snapshot (review R6): the answer, the binding, termination, the open session, and
// whether anything in the child's subtree runs, holds a start obligation, or awaits a human (rule 36).
export interface WaitSnapshot {
  readonly answer: Answer | undefined
  readonly bound: string | null
  readonly terminated: boolean
  readonly session: string | null
  readonly state: string
  readonly reason: string | null
  readonly live: boolean
}

type Text = string | Uint8Array
interface SnapshotRow {
  readonly outcome: Outcome | null
  readonly result: Text | null
  readonly attachments: string | null
  readonly bound: string | null
  readonly terminated_at: number | null
  readonly session_id: string | null
  readonly run_state: string
  readonly run_reason: Text | null
  readonly live: number
}

// The subtree of a child, following every parent link, so a terminated thread still connects its descendants.
const subtree = (sql: SqlClient, child: string) =>
  sql`WITH RECURSIVE tree(id) AS (SELECT ${child} UNION SELECT t.id FROM threads t JOIN tree ON t.parent_id = tree.id)`

// Rule 36: a thread of the subtree is live when it is not terminated and runs, holds a start obligation, or awaits a
// human. The same read serves the observer and the command's human ask (ownership decision 5). Server rule 40 and M4-4
// fix round 1, F3: an effect that is due or claimed is work left to run, which may still answer the wait.
const liveThread = (sql: SqlClient, alias: string, now: number) =>
  sql`(${sql.literal(`${alias}.terminated_at IS NULL AND (${alias}.run_state = 'running'
    OR (${alias}.session_id IS NOT NULL AND ${alias}.session_due IS NOT NULL) OR ${startObligation(alias)}`)}
    OR ${pendingEffect(sql, now, alias)}))`

// Rule 36 and review R6: a terminated child refuses messages, so its end does not say it can be reached. A failed
// delivery leaves the child reachable.
export const terminatedText = (child: string) =>
  `The child (reference: ${child}) was terminated before it answered, so this call has no result.`
export const failedDeliveryText = (child: string) =>
  `The message to the child (reference: ${child}) failed delivery, so the child never took it and this call has no result. The child can still be reached with subagent_message.`

// The writes that admit, bind, answer, and end a wait. Each runs in its caller's transaction.
const lifecycle = (sql: SqlClient) => ({
  // Rule 31: in the transaction that admits the entry.
  insert: (waitId: string, child: string, origin: WaitOrigin, entrySeq: number, secretNames: ReadonlySet<string>) =>
    sql`INSERT INTO subagent_waits ${sql.insert({
      wait_id: waitId,
      child,
      origin_flow: origin.flowId,
      origin_seq: origin.call?.seq ?? null,
      origin_call: origin.call?.id ?? null,
      entry_seq: entrySeq,
      secret_names: JSON.stringify([...secretNames]),
      waiters: JSON.stringify(origin.waiters ?? [origin.flowId]),
    })}`,

  // Design note rule C34: whether the thread waits on one of the waiters. A thread waits on the flow that holds it, and on
  // every flow its holder waits on through an unanswered blocking wait, read from the stored waiters of every row.
  waitsOn: (thread: string, waiters: readonly string[]) =>
    Effect.map(
      sql<{ flow_id: string }>`WITH RECURSIVE reach(id) AS (SELECT ${thread}
          UNION SELECT w.child FROM reach JOIN threads t ON t.id = reach.id
          JOIN subagent_waits w ON w.outcome IS NULL AND t.flow_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM json_each(coalesce(w.waiters, json_array(w.origin_flow))) j WHERE j.value = t.flow_id))
        SELECT t.flow_id FROM reach JOIN threads t ON t.id = reach.id WHERE t.flow_id IS NOT NULL`,
      (rows) => someIndex(rows, (row) => waiters.includes(row.flow_id))
    ),

  // Rule 32 and review R4: the dequeue that takes the entry binds its waits to the session it opened or continued.
  bind: (child: string, entrySeq: number) =>
    sql`UPDATE subagent_waits SET session_id = (SELECT session_id FROM threads WHERE id = ${child})
      WHERE child = ${child} AND entry_seq = ${entrySeq} AND session_id IS NULL AND outcome IS NULL`,

  // Rule 33 and R1: a close answers the waits bound to its own session, each with the same parent-local references.
  answerSession: (child: string, session: string, answer: Answer) =>
    sql`UPDATE subagent_waits SET outcome = ${answer.outcome}, result = ${answer.result},
      attachments = ${answer.attachments?.length ? JSON.stringify(answer.attachments) : null}
      WHERE child = ${child} AND session_id = ${session} AND outcome IS NULL`,

  // R1: whether a close has a wait to answer, so a close that no one receives copies nothing.
  bound: (child: string, session: string) =>
    Effect.map(
      sql`SELECT 1 FROM subagent_waits WHERE child = ${child} AND session_id = ${session} AND outcome IS NULL LIMIT 1`,
      (rows) => rows.length > 0
    ),

  // Rule 38: a start failure answers every wait whose entry is still pending, so a later admission cannot revive one.
  answerPending: (child: string, result: string) =>
    sql`UPDATE subagent_waits SET outcome = 'start_failed', result = ${result}
      WHERE child = ${child} AND outcome IS NULL AND session_id IS NULL AND entry_seq IN
        (SELECT seq FROM queue WHERE thread_id = ${child} AND disposition = 'pending')`,

  // Review R6: the quarantine ends the waits on its entry, so a discard cannot leave them unbound forever.
  endDelivery: (child: string, entrySeq: number, result: string) =>
    sql`UPDATE subagent_waits SET outcome = 'failed_delivery', result = ${result}
      WHERE child = ${child} AND entry_seq = ${entrySeq} AND outcome IS NULL`,
})

// The deletes that end a wait's life with its call or its flow, and the repair a settled call gets from its wait.
const release = (sql: SqlClient) => ({
  // Rule 35 and review R2: the transaction that stores a call's result acknowledges that call's wait.
  acknowledgeResult: (
    flowId: string | null,
    callerSeq: number | undefined,
    message: { readonly role: string; readonly tool_call_id?: string | null | undefined }
  ) =>
    flowId === null || callerSeq === undefined || message.role !== "tool" || typeof message.tool_call_id !== "string"
      ? Effect.void
      : sql`DELETE FROM subagent_waits
          WHERE origin_flow = ${flowId} AND origin_seq = ${callerSeq} AND origin_call = ${message.tool_call_id}`,

  // Review R3: a call with no stored result deletes its own row, and only while its flow still holds the parent.
  acknowledge: (waitId: string, flowId: string, parentId: string) =>
    sql<{ wait_id: string }>`DELETE FROM subagent_waits WHERE wait_id = ${waitId} AND origin_flow = ${flowId}
      AND EXISTS (SELECT 1 FROM threads WHERE id = ${parentId} AND flow_id = ${flowId}) RETURNING wait_id`,

  // Ownership decision 4 and review R9: a call whose wait holds an answer is repaired with that answer. Inside the
  // terminate cascade's own settlement, an unanswered call says its child was terminated, in place of the generic text.
  // Every other settlement, a lost parent's included, keeps its own text for an unanswered call.
  repair: (flowId: string, seq: number, callId: string, cascade: boolean) =>
    Effect.map(
      sql<{
        outcome: Outcome | null
        result: Text | null
        attachments: string | null
        child: string
        secret_names: string
      }>`
        SELECT w.outcome, ${sql.literal(textColumn("w.result", "result"))}, w.attachments, w.child, w.secret_names
        FROM subagent_waits w WHERE w.origin_flow = ${flowId} AND w.origin_seq = ${seq} AND w.origin_call = ${callId}`,
      ([found]) => {
        if (found === undefined) {
          return undefined
        }
        const secretNames = new Set<string>(JSON.parse(found.secret_names))
        if (found.outcome !== null) {
          return {
            status: found.outcome === "success" ? ("success" as const) : ("error" as const),
            content: text(found.result),
            attachments: refsOf(found.attachments),
            secretNames,
          }
        }
        return cascade ? { status: "error" as const, content: terminatedText(found.child), secretNames } : undefined
      }
    ),

  // Ownership decision 2 and review R8: the local child runs that serve only this flow's bound waits, read before the
  // settlement deletes every wait the flow owns.
  releaseFlow: (flowId: string) =>
    Effect.gen(function* releaseFlow() {
      const served = yield* sql<{ id: string; flow_id: string }>`SELECT DISTINCT t.id, t.flow_id
        FROM subagent_waits w JOIN threads t ON t.id = w.child
        WHERE w.origin_flow = ${flowId} AND w.session_id IS NOT NULL AND w.session_id = t.session_id
          AND t.run_state = 'running' AND t.flow_id = t.session_flow
          AND NOT EXISTS (SELECT 1 FROM subagent_waits o
            WHERE o.child = w.child AND o.session_id = w.session_id AND o.origin_flow <> ${flowId})`
      yield* sql`DELETE FROM subagent_waits WHERE origin_flow = ${flowId}`
      return served
    }),
})

// Rule 34: one snapshot of everything that decides whether the wait holds.
const snapshot = (sql: SqlClient) => (waitId: string, child: string) =>
  Effect.map(
    Effect.flatMap(
      nowMicros,
      (now) => sql<SnapshotRow>`${subtree(sql, child)}
        SELECT w.outcome, ${sql.literal(textColumn("w.result", "result"))}, w.attachments, w.session_id AS bound,
          t.terminated_at,
          t.session_id, t.run_state, ${sql.literal(textColumn("t.run_reason", "run_reason"))},
          (SELECT count(*) FROM tree JOIN threads d ON d.id = tree.id WHERE ${liveThread(sql, "d", now)}) AS live
        FROM subagent_waits w JOIN threads t ON t.id = w.child WHERE w.wait_id = ${waitId}`
    ),
    (rows): WaitSnapshot | undefined => {
      const row = rows[0]
      if (row === undefined) {
        return undefined
      }
      return {
        answer:
          row.outcome === null
            ? undefined
            : { outcome: row.outcome, result: text(row.result) ?? "", attachments: refsOf(row.attachments) },
        bound: row.bound,
        terminated: row.terminated_at !== null,
        session: row.session_id,
        state: row.run_state,
        reason: text(row.run_reason),
        live: row.live > 0,
      }
    }
  )

// All wait SQL. Each function runs in its caller's transaction.
export const waits = (sql: SqlClient) => ({ ...lifecycle(sql), ...release(sql), snapshot: snapshot(sql) })
