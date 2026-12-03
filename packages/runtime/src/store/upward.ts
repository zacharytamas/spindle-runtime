import { Effect } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { codeMessage } from "#runtime/execution/admission.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { type Database, nowMicros, unyielding } from "#runtime/store/database.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
import type { Released, UpwardFacts } from "#runtime/store/RunStore.ts"
import { type ChildSecrets, classifiedAt, writeStatusText } from "#runtime/store/SubagentStore.ts"
import { stored, text, textColumn } from "#runtime/store/schema.ts"
import { waits } from "#runtime/store/waits.ts"

// Finding 10: a lost run left no live set behind, so its text is this constant, picked from the cause alone.
const LOST = "Spindle lost the child's run before it settled, so it does not know the outcome."

interface Link {
  readonly side: "a" | "b"
  readonly parent_communication: "implicit" | "explicit"
  readonly parent_id: string
  readonly terminated_at: number | null
}

const body = (value: string | undefined) => (value ? `\n\n${value}` : "")

// Rule 39, until M3b-4: a result's attachment paths are named and nothing is copied.
const note = (paths: ReadonlyArray<string> | undefined) =>
  paths?.length
    ? `\n\nSpindle did not copy ${paths.join(", ")}, because this version does not copy files between threads.`
    : ""

// Rule 5: the implicit text of a close. A limit never reads as a returned result.
const closeText = (ref: string, cause: string, facts: UpwardFacts | undefined, reply: string | undefined) => {
  const header = `Subagent (reference: ${ref})`
  if (cause === "execution_lost") return `${header} failed:${body(LOST)}`
  if (cause === "max_session_turns")
    return `${header} reached its turn limit without returning a result.${reply ? `\n\nLast reply:\n${reply}` : ""}`
  if (cause === "session_stop" || cause === "state_stop_session")
    return `${header} has returned the following result:${body(facts?.result)}${note(facts?.attachments)}`
  if (cause === "session_fail") return `${header} failed:${body(facts?.result)}${note(facts?.attachments)}`
  return `${header} failed:${body(facts?.error)}`
}

// Rule 38 and review R5: what a close answers its waits with. A limit answers with its implicit text, and a lost run with
// the fixed loss diagnostic.
const answerText = (cause: string, facts: UpwardFacts | undefined, closing: string) =>
  cause === "max_session_turns"
    ? closing
    : cause === "execution_lost"
      ? LOST
      : cause === "step_error" || cause === "fatal_error"
        ? (facts?.error ?? "")
        : `${facts?.result ?? ""}${note(facts?.attachments)}`

// Rules 33 and 38 and review R5: the waits' answers, redacted with what the child classifies when the close commits.
const answerWaits =
  (sql: SqlClient) =>
  (childId: string, released: Released, facts: UpwardFacts | undefined, text: string, secrets: ReadonlySet<string>) => {
    const wait = waits(sql)
    const redact = (value: string) => redactor(secrets)(stored(value))
    if (released.session.kind !== "close") return wait.answerPending(childId, redact(text))
    if (released.sessionId === null) return Effect.void
    const { cause, outcome } = released.session
    return wait.answerSession(childId, released.sessionId, { outcome, result: redact(answerText(cause, facts, text)) })
  }

// No row is a root, or a thread seeded with a parent and no registry row. Nothing goes up from either.
const linkOf = (sql: SqlClient) => (childId: string) =>
  Effect.map(
    sql<Link>`SELECT s.side, s.parent_communication, t.parent_id, p.terminated_at FROM subagents s
      JOIN threads t ON t.id = s.reference JOIN threads p ON p.id = t.parent_id WHERE s.reference = ${childId}`,
    (rows) => rows[0],
  )

// Rule 22: the registry row's side decides the role. The policy runs inside the caller's transaction, so it redacts
// with the live set as it is at the commit, and writes the provenance after it redacts (review R6). Its input is plain
// data with a string content, so neither its refusal nor an encoding error can happen.
const entryOf =
  (enqueue: Database["enqueue"]) =>
  (link: Link, childId: string, content: string, secrets: ReadonlySet<string>, now: number) =>
    Effect.gen(function* () {
      const input = { role: link.side === "a" ? "user" : "assistant", content: stored(content), silent: true }
      const policy = yield* codeMessage(input, secrets, { subagent_id: childId })
      const { entry } = yield* policy()
      return yield* enqueue(link.parent_id, entry, true, now)
    }).pipe(Effect.catchTags({ QueueRefused: Effect.die, ValueNotJson: Effect.die }))

// Review R1, N5 and finding 6: the reply the closing run recorded as its side A prompt's, when it is still stored in this
// session with text. Who wrote it is the run's record, never inferred from the row's role, flow or depth.
// Fix round 2: the row must still hold the text that side A wrote, so a reply that another side edited is not quoted.
const lastReply = (sql: SqlClient, childId: string, reply: NonNullable<UpwardFacts["reply"]>) =>
  Effect.map(
    sql<{ content: Uint8Array | string }>`SELECT ${sql.literal(textColumn("content"))} FROM messages
      WHERE thread_id = ${childId} AND seq = ${reply.seq}
        AND seq >= (SELECT session_seq FROM threads WHERE id = ${childId})`,
    (rows) => (rows[0] !== undefined && text(rows[0].content) === reply.text ? reply.text : undefined),
  )

// A settlement with no facts never quotes a reply, because it has no live set to redact one with.
const textOf = (sql: SqlClient) => (childId: string, released: Released, facts: UpwardFacts | undefined) =>
  Effect.gen(function* () {
    if (released.session.kind !== "close")
      return `Subagent (reference: ${childId}) failed to start:${body(facts?.error)}`
    const { cause } = released.session
    const recorded = cause === "max_session_turns" ? facts?.reply : undefined
    const reply = recorded === undefined ? undefined : yield* lastReply(sql, childId, recorded)
    return closeText(childId, cause, facts, reply)
  })

// The upward writes of a child: a close's and a start failure's entries in the settlement's transaction, and a
// standalone notifyParent in its own. Every entry passes the one policy for a message from code (rule C9).
export const upward = (db: Database) => {
  const { sql, selectRun, fence } = db
  const link = linkOf(sql)
  const entry = entryOf(db.enqueue)
  const message = textOf(sql)
  const answer = answerWaits(sql)

  // Rule 5 and brief section 4: what a settlement writes upward, in its own transaction, in this order.
  const settled = (
    childId: string,
    released: Released,
    facts: UpwardFacts | undefined,
    woke: ((parentId: string) => void) | undefined,
  ) =>
    Effect.gen(function* () {
      if (released.session.kind !== "close" && !released.failedStart) return
      const parent = yield* link(childId)
      if (parent === undefined) return
      const secrets = yield* classifiedAt(sql, childId, facts?.secrets ?? { values: new Set(), names: new Set() })
      const text = yield* message(childId, released, facts)
      yield* answer(childId, released, facts, text, secrets)
      // Rule 42: only stopSession records a label and a notification, and only its own close writes them.
      const own =
        released.session.kind === "close" && released.session.cause === "state_stop_session" ? facts : undefined
      if (own?.status !== undefined) yield* writeStatusText(sql)(childId, own.status, secrets)
      if (parent.terminated_at !== null) return
      const now = yield* nowMicros
      let delivered = false
      if (own?.notify !== undefined) {
        yield* entry(parent, childId, own.notify, secrets, now)
        delivered = true
      }
      if (parent.parent_communication === "implicit") {
        yield* entry(parent, childId, text, secrets, now)
        delivered = true
      }
      if (delivered) woke?.(parent.parent_id)
    })

  // Rule 40 and finding 10: a standalone notification commits when it is called, fenced on the child's own origin
  // first and again last. It returns the parent to claim, or nothing when it wrote nothing.
  const notifyParent = Effect.fn("RunStore.notifyParent")(
    function* (childId: string, content: string, origin: WriteOrigin, known: ChildSecrets) {
      const row = yield* selectRun(childId)
      const refusal = yield* fence(childId, row, origin)
      if (refusal) return yield* refusal
      const parent = yield* link(childId)
      const live = parent !== undefined && parent.terminated_at === null
      if (live) yield* entry(parent, childId, content, yield* classifiedAt(sql, childId, known), yield* nowMicros)
      const late = yield* fence(childId, row, origin)
      if (late) return yield* late
      return live ? parent.parent_id : undefined
    },
    sql.withTransaction,
    unyielding,
  )

  return { settled, notifyParent }
}
