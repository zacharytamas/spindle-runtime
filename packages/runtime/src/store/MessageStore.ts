import type { AttachmentRef, GetMessagesOptions, Message, MessageUpdates } from "@standardagents/spec"
import { Context, Effect, Option, Predicate, Schema } from "effect"
import { BeginTransaction } from "effect/sql/SqlClient"
import { holdsSecret } from "#runtime/execution/redact.ts"
import { first, fullSetOf, json, pendingIn, refuseHeld, unyielding } from "#runtime/store/database.ts"
import type { Database, Operation } from "#runtime/store/database.ts"
import { pendingFiles } from "#runtime/store/FileStore.ts"
import type { PendingFile } from "#runtime/store/FileStore.ts"
import { messagePages } from "#runtime/store/message-pages.ts"
import {
  CallerHasOpenCalls,
  InvalidMessagesQuery,
  MessageIdTaken,
  MessageNotFound,
  originFlow,
  QueueEntryGone,
  SecretInValue,
} from "#runtime/store/model.ts"
import type { IdentifiedMessage, ThreadHistory, WriteOrigin } from "#runtime/store/model.ts"
import { messageColumns, messageRow, stored, toMessage } from "#runtime/store/schema.ts"
import type { MessageRow } from "#runtime/store/schema.ts"
import { projected } from "#runtime/store/SubagentStore.ts"
import { waits } from "#runtime/store/waits.ts"

const isCount = Schema.is(Schema.Natural)

interface InsertLink {
  readonly callerSeq?: number | undefined
  readonly dequeue?: number | undefined
  readonly deliveredTo?: "a" | "b" | undefined
  readonly resultPrompt?: string | undefined
  // Rule 20: the new files of a tool result, written only where a final reference names their path.
  readonly files?: readonly PendingFile[] | undefined
  // Rule 25: references already stored, such as a queued message's, which pass unchecked when carried unchanged.
  readonly stored?: readonly AttachmentRef[] | undefined
  // Fix rule F2: the writer's live set. A store caller that holds none redacts nothing.
  readonly redact?: ((text: string) => string) | undefined
  // Design note rule C36: a crossing's message, redacted with the full set its transaction reads.
  readonly atCommit?: ((full: ReadonlySet<string>) => (message: IdentifiedMessage) => IdentifiedMessage) | undefined
  // Fix round 2, T4: the id is a hook's choice, which that full set refuses and never redacts.
  readonly chosenId?: boolean | undefined
}

export const makeMessageStore = (db: Database) => {
  const { sql, selectRun, runRows, openCalls, deliveryCursor, fence, takePart } = db
  const writeFiles = pendingFiles(db)
  const project = projected(sql)
  const wait = waits(sql)
  // Design note rule 24: every message the store hands out carries the registry's projection as of that read.
  const projectOne = (row: MessageRow) =>
    Effect.map(project([toMessage(row)]), ([message]) => message ?? toMessage(row))
  const one = (rows: readonly MessageRow[]) => (rows[0] === undefined ? Effect.succeed(null) : projectOne(rows[0]))
  // Client API design note rule 23: a client send's entry reserves its id until the drain stores it under that id.
  const messageIdTaken = (id: string) =>
    Effect.map(
      sql`SELECT 1 FROM messages WHERE id = ${id} UNION ALL SELECT 1 FROM queue WHERE message_id = ${id} LIMIT 1`,
      (rows) => rows.length > 0,
    )
  const revision = (threadId: string) => Effect.map(selectRun(threadId), (row) => row.revision)

  const guardWrite = (threadId: string, origin: WriteOrigin, operation?: Operation) =>
    Effect.gen(function* () {
      const [row] = yield* runRows(threadId)
      if (row) {
        const refusal = yield* fence(threadId, row, origin, operation)
        if (refusal) {
          return yield* refusal
        }
      }
      return row
    })

  const selectMessages = (where: ReturnType<typeof sql.and>) =>
    sql<MessageRow>`SELECT ${sql.literal(messageColumns)} FROM messages WHERE ${where}`

  const dequeueEntry = (threadId: string, flowId: string | null, dequeue: number | undefined) =>
    Effect.gen(function* () {
      if (dequeue === undefined || flowId === null) {
        return
      }
      const removed = yield* sql`DELETE FROM queue WHERE ${pendingIn(sql, threadId)} AND seq = ${dequeue} RETURNING seq`
      if (removed.length === 0) {
        return yield* new QueueEntryGone({ seq: dequeue })
      }
      yield* Effect.andThen(takePart(threadId, flowId), wait.bind(threadId, dequeue))
    })

  const persistAttachments = (
    threadId: string,
    message: IdentifiedMessage,
    link: Pick<InsertLink, "files" | "stored" | "redact">,
  ) =>
    Effect.gen(function* () {
      const writer = { stored: link.stored, redact: link.redact ?? ((text: string) => text) }
      const kept = message.attachments?.length
        ? {
            ...message,
            ...(yield* writeFiles(
              threadId,
              { content: message.content ?? null, attachments: message.attachments },
              link.files ?? [],
              writer,
            )),
          }
        : message
      const { attachments } = kept
      return messageRow(threadId, message.id, message.created_at, kept, {
        attachments: Predicate.isNullish(attachments) ? null : yield* json("the message attachments", attachments),
        metadata: yield* json("the message metadata", message.metadata ?? {}),
      })
    })

  return {
    insertMessage: Effect.fn("MessageStore.insertMessage")(function* (
      threadId: string,
      given: IdentifiedMessage,
      origin: WriteOrigin,
      link: InsertLink = {},
    ) {
      const nested = Option.isSome(yield* Effect.serviceOption(sql.transactionService))
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const thread = yield* selectRun(threadId)
          const flowId = originFlow(origin)
          const { callerSeq, dequeue, resultPrompt, deliveredTo } = flowId === null ? {} : link
          const refusal = yield* fence(threadId, thread, origin, "insert")
          if (refusal) {
            return yield* refusal
          }
          yield* dequeueEntry(threadId, flowId, dequeue)
          const full = link.atCommit && (yield* fullSetOf(sql, origin))
          const message = full && link.atCommit ? link.atCommit(full)(given) : given
          if (full && link.chosenId && holdsSecret(full, undefined, message.id)) {
            return yield* new SecretInValue()
          }
          // Message ids are unique across threads, so an id that another thread holds is taken too.
          if (yield* messageIdTaken(message.id)) {
            return yield* new MessageIdTaken({ messageId: message.id })
          }
          const row = yield* persistAttachments(threadId, message, link)
          const facts = {
            admission_seq: dequeue ?? null,
            result_prompt: stored(resultPrompt ?? null),
            flow_id: flowId,
            caller_seq: callerSeq ?? null,
          }
          const [inserted] = yield* sql<{
            seq: number
          }>`INSERT INTO messages ${sql.insert({ ...row, ...facts })} RETURNING seq`
          if (!inserted) {
            return yield* Effect.die("Message insert returned no sequence")
          }
          yield* wait.acknowledgeResult(flowId, callerSeq, message)
          if (deliveredTo) {
            yield* sql`UPDATE threads SET ${deliveryCursor(deliveredTo)} = ${inserted.seq} WHERE id = ${threadId}`
          }
          // K2 and R4: an origin that ended during the work rolls the whole write back.
          const late = yield* fence(threadId, yield* selectRun(threadId), origin, "insert")
          if (late) {
            return yield* late
          }
          // The insert trigger added one, and BEGIN IMMEDIATE kept every other writer out since the read.
          return {
            message: yield* projectOne(row),
            seq: inserted.seq,
            callerSeq: facts.caller_seq,
            revision: nested ? null : thread.revision + 1,
          }
        }),
      )
    }, unyielding),

    // The messages as stored, without the projection. An execution caches them by the thread's revision, which a
    // child's change does not move, so its reader projects each read with project.
    history: Effect.fn("MessageStore.history")(
      (threadId: string) =>
        Effect.gen(function* () {
          const current = yield* revision(threadId)
          const rows = yield* sql<
            MessageRow & { seq: number; caller_seq: number | null }
          >`${selectMessages(sql.and([sql`thread_id = ${threadId}`]))} ORDER BY seq`
          return {
            revision: current,
            rows: rows.map((row) => ({ message: toMessage(row), seq: row.seq, callerSeq: row.caller_seq })),
          }
        }).pipe(sql.withTransaction, Effect.provideService(BeginTransaction, "BEGIN"), (read) =>
          Effect.zipWith(Effect.serviceOption(sql.transactionService), read, (outer, history): ThreadHistory =>
            Option.isSome(outer) ? { ...history, revision: null } : history,
          ),
        ),
      unyielding,
    ),

    latestMessageSeq: Effect.fn("MessageStore.latestMessageSeq")(
      (threadId: string) =>
        Effect.map(
          sql<{ latest: number }>`SELECT coalesce(max(seq), 0) AS latest FROM messages WHERE thread_id = ${threadId}`,
          (rows) => rows[0]?.latest ?? 0,
        ),
      unyielding,
    ),

    messagesAfter: Effect.fn("MessageStore.messagesAfter")(function* (threadId: string, seq: number) {
      const rows = yield* sql<MessageRow & { seq: number; admission_seq: number | null }>`
          SELECT ${sql.literal(messageColumns)}, admission_seq FROM messages
          WHERE thread_id = ${threadId} AND seq > ${seq} ORDER BY seq`
      const messages = yield* project(rows.map(toMessage))
      return rows.map((row, index) => ({
        seq: row.seq,
        admission: row.admission_seq,
        message: messages[index] ?? toMessage(row),
      }))
    }, unyielding),

    getMessages: Effect.fn("MessageStore.getMessages")(
      (threadId: string, options: GetMessagesOptions = {}) =>
        Effect.gen(function* () {
          const { limit, offset = 0, order = "desc", includeSilent = false, maxDepth } = options
          if (limit !== undefined && !isCount(limit)) {
            return yield* new InvalidMessagesQuery({ option: "limit", value: limit })
          }
          if (!isCount(offset)) {
            return yield* new InvalidMessagesQuery({ option: "offset", value: offset })
          }
          if (maxDepth !== undefined && !isCount(maxDepth)) {
            return yield* new InvalidMessagesQuery({ option: "maxDepth", value: maxDepth })
          }
          const where = sql.and([
            sql`thread_id = ${threadId}`,
            ...(includeSilent ? [] : [sql`silent = 0`]),
            ...(maxDepth === undefined ? [] : [sql`depth <= ${maxDepth}`]),
          ])
          const [count] = yield* sql<{ total: number }>`SELECT count(*) AS total FROM messages WHERE ${where}`
          const total = count?.total ?? 0
          const rows = yield* sql<MessageRow>`${selectMessages(where)}
            ORDER BY seq ${sql.literal(order === "asc" ? "ASC" : "DESC")} LIMIT ${limit ?? -1} OFFSET ${offset}`
          return { messages: [...(yield* project(rows.map(toMessage)))], total, hasMore: offset + rows.length < total }
        }).pipe(
          sql.withTransaction,
          // The client's BEGIN IMMEDIATE would block writers. A deferred BEGIN gives both reads one snapshot without it.
          Effect.provideService(BeginTransaction, "BEGIN"),
        ),
      unyielding,
    ),

    getMessage: Effect.fn("MessageStore.getMessage")(
      (threadId: string, messageId: string) =>
        Effect.flatMap(selectMessages(sql.and([sql`thread_id = ${threadId}`, sql`id = ${messageId}`])), one),
      unyielding,
    ),

    messageAt: Effect.fn("MessageStore.messageAt")(
      (threadId: string, seq: number) =>
        Effect.flatMap(selectMessages(sql.and([sql`thread_id = ${threadId}`, sql`seq = ${seq}`])), one),
      unyielding,
    ),

    updateMessage: Effect.fn("MessageStore.updateMessage")(
      function* (
        threadId: string,
        messageId: string,
        given: MessageUpdates,
        origin: WriteOrigin,
        // Design note rule C36: a crossing's patch, redacted with the full set its transaction reads.
        atCommit?: (full: ReadonlySet<string>) => (updates: MessageUpdates) => MessageUpdates,
      ) {
        yield* guardWrite(threadId, origin)
        // Design note rule C36: a crossing's message id is an identifier.
        yield* refuseHeld(sql, origin, Effect.succeed([messageId]))
        const full = atCommit && (yield* fullSetOf(sql, origin))
        const updates = full && atCommit ? atCommit(full)(given) : given
        const where = sql.and([sql`thread_id = ${threadId}`, sql`id = ${messageId}`])
        const current = yield* first(yield* selectMessages(where), () => new MessageNotFound({ threadId, messageId }))
        const changes: { content?: string | null; metadata?: string } = {}
        if (updates.content !== undefined) {
          changes.content = stored(updates.content)
        }
        if (updates.metadata !== undefined) {
          const patch = yield* json("the message metadata", updates.metadata)
          changes.metadata = yield* json("the message metadata", {
            ...JSON.parse(current.metadata),
            ...JSON.parse(patch),
          })
        }
        if (Object.keys(changes).length === 0) {
          return yield* projectOne(current)
        }
        const updated =
          yield* sql<MessageRow>`UPDATE messages SET ${sql.update(changes)} WHERE ${where} RETURNING ${sql.literal(messageColumns)}`
        const row = yield* first(updated, () => new MessageNotFound({ threadId, messageId }))
        // K2 and R4: the origin is checked again last, before the commit.
        yield* guardWrite(threadId, origin)
        return yield* projectOne(row)
      },
      sql.withTransaction,
      unyielding,
    ),

    deleteMessage: Effect.fn("MessageStore.deleteMessage")(
      function* (threadId: string, messageId: string, origin: WriteOrigin) {
        const run = yield* guardWrite(threadId, origin, "delete")
        // Design note rule C36: a crossing's message id is an identifier.
        yield* refuseHeld(sql, origin, Effect.succeed([messageId]))
        const [active] = yield* sql<{ seq: number; tool_calls: string }>`
              SELECT seq,tool_calls FROM messages WHERE thread_id = ${threadId} AND id = ${messageId} AND flow_id = ${run?.flow_id ?? null} AND tool_calls IS NOT NULL`
        if (active && (yield* openCalls(active)).length) {
          return yield* new CallerHasOpenCalls({ messageId })
        }
        const deleted = yield* sql<MessageRow & { seq: number }>`
              DELETE FROM messages WHERE thread_id = ${threadId} AND id = ${messageId}
              RETURNING ${sql.literal(messageColumns)}`
        if (deleted[0] === undefined) {
          return false
        }
        const parent = { ...toMessage(deleted[0]), seq: deleted[0].seq }
        // A message owns the results of the calls it lists, whatever its role, because a side B model
        // turn is stored as user. A provider may reuse a call id in a later turn or under another parent
        // message, so a result belongs to the nearest earlier message with the same parent that lists its id.
        if (parent.tool_calls !== null) {
          yield* sql`DELETE FROM messages WHERE caller_seq = ${parent.seq}`
          yield* sql`
                DELETE FROM messages AS result WHERE caller_seq IS NULL AND flow_id IS NULL AND thread_id = ${threadId} AND role = 'tool' AND seq > ${parent.seq}
                AND parent_id IS ${parent.parent_id}
                AND tool_call_id IN (SELECT CASE WHEN type = 'object' THEN json_extract(value, '$.id') END FROM json_each(
                  CASE WHEN json_valid(${parent.tool_calls}) THEN ${parent.tool_calls} ELSE '[]' END))
                AND NOT EXISTS (
                  SELECT 1 FROM messages AS later,
                    json_each(CASE WHEN json_valid(later.tool_calls) THEN later.tool_calls ELSE '[]' END)
                  WHERE later.thread_id = result.thread_id AND later.tool_calls IS NOT NULL
                  AND later.parent_id IS result.parent_id
                  AND later.seq > ${parent.seq} AND later.seq < result.seq
                  AND CASE WHEN json_each.type = 'object' THEN json_extract(json_each.value, '$.id') END = result.tool_call_id)`
        }
        // R4: a deadline can pass during the scan and the deletes, so the origin is checked again last, before the commit.
        yield* guardWrite(threadId, origin, "delete")
        return true
      },
      sql.withTransaction,
      unyielding,
    ),

    // Client API section 11: a page in created_at order.
    page: messagePages(db),

    revision: Effect.fn("MessageStore.revision")(revision, unyielding),

    project: <M extends Message>(messages: readonly M[]) => unyielding(project(messages)),

    messageIdTaken: Effect.fn("MessageStore.messageIdTaken")(messageIdTaken, unyielding),
  }
}

export class MessageStore extends Context.Service<MessageStore, ReturnType<typeof makeMessageStore>>()(
  "spindle/MessageStore",
) {}
