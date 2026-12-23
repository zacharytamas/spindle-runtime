import type { Message, QueueMessageInput, SubagentRegistryEntry } from "@standardagents/spec"
import { Context, Data, Effect } from "effect"
import { BeginTransaction } from "effect/sql/SqlClient"
import type { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import type { AttachmentRefused } from "#runtime/execution/crossing-files.ts"
import type { ImmediateRefused } from "#runtime/execution/immediate.ts"
import { redactor, transferMarker, transferOf } from "#runtime/execution/redact.ts"
import type { SubagentEnvRequired } from "#runtime/execution/scoped-env.ts"
import { fullSetOf, json, nowMicros, startObligation, unyielding } from "#runtime/store/database.ts"
import type { Database } from "#runtime/store/database.ts"
import { InvalidValues, makeRequestStore } from "#runtime/store/env-requests.ts"
import { KeyNotWellFormed, loneSurrogate } from "#runtime/store/model.ts"
import type { ThreadEnv, ValueNotJson, WriteOrigin } from "#runtime/store/model.ts"
import { stored, text, textColumn } from "#runtime/store/schema.ts"
import type { ThreadRow } from "#runtime/store/schema.ts"
import { envRows, sealEnv } from "#runtime/store/sealed.ts"
import { waits } from "#runtime/store/waits.ts"
import type { WaitOrigin } from "#runtime/store/waits.ts"

export class SubagentMaxInstances extends Data.TaggedError("SubagentMaxInstances")<{
  readonly relationship: string
  readonly maxInstances: number
  readonly references: readonly string[]
}> {}

// Design note rule C34: a blocking wait that could never be answered, because its child's flow waits on the call.
export class SubagentWaitCycle extends Data.TaggedError("SubagentWaitCycle")<{ readonly reference: string }> {
  override get message() {
    return `The child (reference: ${this.reference}) runs in a flow that is waiting on this call, so a blocking wait on it could never be answered. Spindle admitted nothing and did not wait.`
  }
}

// Rule 17 and R2: the rows of one child. transfers are the values its parent transferred (rule 46), and an immediate
// child has a spawn group (rule 61).
export interface ChildRows {
  readonly side: "a" | "b"
  readonly relationship: string
  readonly agentId: string
  readonly title: string | null
  readonly description: string
  readonly blocking: 0 | 1
  readonly threadName: string
  readonly parentCommunication: "implicit" | "explicit"
  readonly creationArguments: Readonly<Record<string, unknown>>
  readonly transfers?: readonly Omit<ThreadEnv, "transfer">[] | undefined
  readonly spawnGroupId?: string | undefined
}

export interface PlannedChild {
  readonly reference: string
  readonly parentId: string
  readonly rows: ChildRows
}

type FirstMessage = (target: string) => Effect.Effect<QueueMessageInput, AttachmentRefused | SqlError>

export interface NewChild extends ChildRows {
  readonly maxInstances: number
  // Resolve attachment references before checking for missing variables. Copy only once the target exists.
  readonly firstMessage:
    | QueueMessageInput
    | ((sql: SqlClient) => Effect.Effect<FirstMessage, AttachmentRefused | SqlError>)
  readonly immediate?:
    | ((sql: SqlClient, reference: string) => Effect.Effect<readonly PlannedChild[], ImmediateRefused>)
    | undefined
  // A POST can only supply names on the resolved graph.
  readonly accepts?: () => boolean
  // Server rule 44: a missing name records a request only on the original create.
  readonly request?:
    | ((sql: SqlClient, refusal: SubagentEnvRequired) => Effect.Effect<SubagentEnvRequired, ValueNotJson | SqlError>)
    | undefined
}

const prepareMessage = (sql: SqlClient, { firstMessage }: NewChild) =>
  typeof firstMessage === "function" ? firstMessage(sql) : Effect.succeed(() => Effect.succeed(firstMessage))

type Text = string | Uint8Array

interface RawRow {
  readonly reference: string
  readonly side: "a" | "b"
  readonly relationship: Text
  readonly agent: Text
  readonly title: Text | null
  readonly description: Text
  readonly blocking: 0 | 1
  readonly thread_name: Text
  readonly spawn_group_id: string | null
  readonly parent_communication: "implicit" | "explicit"
  readonly status_text: Text | null
  readonly created_at: number
  readonly creation_arguments: string | null
  readonly run_state: ThreadRow["run_state"]
  readonly terminated_at: number | null
  readonly session_id: string | null
  readonly session_due: "a" | "b" | null
}

export type SubagentRow = Omit<
  RawRow,
  "relationship" | "agent" | "title" | "description" | "thread_name" | "status_text"
> & {
  readonly relationship: string
  readonly agent: string
  readonly title: string | null
  readonly description: string
  readonly thread_name: string
  readonly status_text: string | null
}

type Lifecycle = "terminated" | "awaiting_human" | "failed" | "running" | "idle"
type LifecycleFacts = Pick<SubagentRow, "terminated_at" | "session_id" | "session_due" | "run_state">

// Design note section 1. session_due holds only a human-backed side (brief answer 2), so a set value is one.
export const lifecycleOf = (row: LifecycleFacts): Lifecycle => {
  if (row.terminated_at !== null) {
    return "terminated"
  }
  if (row.session_id !== null && row.session_due !== null && row.run_state !== "running") {
    return "awaiting_human"
  }
  if (row.run_state === "failed") {
    return "failed"
  }
  return row.run_state === "running" ? "running" : "idle"
}

// A label shows over idle and running, never over a state that needs attention.
export const statusOf = (row: LifecycleFacts & Pick<SubagentRow, "status_text">): string => {
  const lifecycle = lifecycleOf(row)
  return lifecycle === "idle" || lifecycle === "running" ? (row.status_text ?? lifecycle) : lifecycle
}

// Rule 25: one registry entry of ThreadState.children.
export const registryEntry = (row: SubagentRow): SubagentRegistryEntry & { readonly statusText: string | null } => ({
  reference: row.reference,
  relationship: row.relationship,
  name: row.agent,
  ...(row.title === null ? {} : { title: row.title }),
  description: row.description,
  blocking: row.blocking === 1,
  threadName: row.thread_name,
  ...(row.creation_arguments === null ? {} : { initialArguments: JSON.parse(row.creation_arguments) }),
  ...(row.spawn_group_id === null ? {} : { spawnGroupId: row.spawn_group_id }),
  createdAt: row.created_at,
  status: statusOf(row),
  parentCommunication: row.parent_communication,
  statusText: row.status_text,
})

const registryColumns = [
  "s.reference",
  "s.side",
  textColumn("s.relationship", "relationship"),
  textColumn("s.agent", "agent"),
  textColumn("s.title", "title"),
  textColumn("s.description", "description"),
  "s.blocking",
  textColumn("s.thread_name", "thread_name"),
  "s.spawn_group_id",
  "s.parent_communication",
  textColumn("s.status_text", "status_text"),
  "t.created_at",
  "t.creation_arguments",
  "t.run_state",
  "t.terminated_at",
  "t.session_id",
  "t.session_due",
].join(", ")

const toRow = (row: RawRow): SubagentRow => ({
  ...row,
  relationship: text(row.relationship),
  agent: text(row.agent),
  title: text(row.title),
  description: text(row.description),
  thread_name: text(row.thread_name),
  status_text: text(row.status_text),
})

const registryRows = (sql: SqlClient, where: ReturnType<SqlClient["and"]>) =>
  Effect.map(
    sql<RawRow>`SELECT ${sql.literal(registryColumns)} FROM subagents s JOIN threads t ON t.id = s.reference
      WHERE ${where} ORDER BY s.rowid`,
    (rows) => rows.map(toRow),
  )

// The registry facts a message read fills from, as the registry or a captured stream frame holds them.
export type ChildFacts = Pick<
  RawRow,
  | "relationship"
  | "agent"
  | "title"
  | "description"
  | "blocking"
  | "thread_name"
  | "spawn_group_id"
  | "status_text"
  | "run_state"
  | "terminated_at"
  | "session_id"
  | "session_due"
>

// Design note rule 24: the eight fields a read fills for a message that names a child.
export const subagentFields = (row: ChildFacts) => ({
  subagent_relationship: text(row.relationship),
  subagent_name: text(row.agent),
  subagent_title: text(row.title),
  subagent_description: text(row.description),
  subagent_status: statusOf({ ...row, status_text: text(row.status_text) }),
  subagent_blocking: row.blocking === 1,
  subagent_thread_name: text(row.thread_name),
  subagent_spawn_group_id: row.spawn_group_id,
})

// Design note rule 24: a message stores only subagent_id, and every read fills the other eight fields from the
// registry, so a hook's values for them never reach a reader.
export const projected = (sql: SqlClient) =>
  Effect.fnUntraced(function* <M extends Message>(messages: readonly M[]) {
    const ids = [...new Set(messages.flatMap((message) => (message.subagent_id ? [message.subagent_id] : [])))]
    if (ids.length === 0) {
      return messages
    }
    const rows = yield* registryRows(sql, sql.and([sql.in("s.reference", ids)]))
    const byReference = new Map(rows.map((row) => [row.reference, row]))
    return messages.map((message) => {
      const row = message.subagent_id ? byReference.get(message.subagent_id) : undefined
      if (!row) {
        return message
      }
      return { ...message, ...subagentFields(row) }
    })
  })

export const planChild = (parentId: string, child: ChildRows) =>
  Effect.gen(function* () {
    // Audit fix round 1, finding 4: a transferred name keys a row as a setEnv name does, so it is checked before any row.
    for (const { name } of child.transfers ?? []) {
      if (loneSurrogate.test(name)) {
        return yield* new KeyNotWellFormed({ key: name })
      }
    }
    return { reference: crypto.randomUUID(), parentId, rows: child }
  })

// Rule 17 and R2: the rows of a new child in the caller's transaction, and its first queue entry when it has one, whose
// sequence this returns. An immediate child has none, so it waits idle with only its start obligation.
const insertChild = (
  sql: SqlClient,
  { reference, parentId, rows: child }: PlannedChild,
  now: number,
  first?: FirstMessage,
) =>
  Effect.gen(function* () {
    const args = yield* json("the subagent arguments", child.creationArguments)
    yield* sql`INSERT INTO threads ${sql.insert({
      id: reference,
      agent_id: stored(child.agentId),
      parent_id: parentId,
      arguments: args,
      creation_arguments: args,
      created_at: now,
    })}`
    yield* sql`INSERT INTO subagents ${sql.insert({
      reference,
      side: child.side,
      relationship: stored(child.relationship),
      agent: stored(child.agentId),
      title: stored(child.title),
      description: stored(child.description),
      blocking: child.blocking,
      thread_name: stored(child.threadName),
      spawn_group_id: child.spawnGroupId ?? null,
      parent_communication: child.parentCommunication,
    })}`
    // M4-5 fix round 2, F1: a transferred row keeps the origin of the value the parent resolved.
    for (const { name, value, type, origin } of child.transfers ?? []) {
      yield* sql`INSERT INTO thread_env ${sql.insert({
        thread_id: reference,
        name,
        sealed: sealEnv(sql, reference, name, stored(value)),
        type,
        transfer: 1,
        origin,
      })}`
    }
    if (first === undefined) {
      return 0
    }
    const payload = yield* json("the queue entry", yield* first(reference))
    const [entry] = yield* sql<{ seq: number }>`INSERT INTO queue
      ${sql.insert({ thread_id: reference, kind: "message", payload, queued_at: now, wake: 1 })} RETURNING seq`
    return entry?.seq ?? 0
  })

// Rule 16: a continuation's message is the one a create would queue first, admitted to the live singleton with its
// copies (rule 50).
const continuation = (sql: SqlClient, child: NewChild, singleton: string) =>
  Effect.gen(function* () {
    const first = yield* prepareMessage(sql, child)
    return { kind: "message" as const, message: yield* first(singleton) }
  })

// The wait a blocking call inserts with the entry it admits (rule 31), with the names its parent declares secret then.
export interface NewWait {
  readonly waitId: string
  readonly origin: WaitOrigin
  readonly secretNames: ReadonlySet<string>
}

export const insertImmediate = (sql: SqlClient, tree: readonly PlannedChild[]) =>
  Effect.gen(function* () {
    for (const child of tree) {
      yield* insertChild(sql, child, yield* nowMicros)
    }
  })

// A savepoint rollback can leave provisional arguments and messages in the WAL when SQLite spills dirty pages.
// Resolve missing names and reject invalid answers before passing any of that text to SQLite.
const freshChild = (sql: SqlClient, parentId: string, child: NewChild, now: number) =>
  Effect.gen(function* () {
    const planned = yield* planChild(parentId, child)
    const { reference } = planned
    const first = yield* prepareMessage(sql, child)
    const { request } = child
    const plan = child.immediate?.(sql, reference) ?? Effect.succeed([])
    const tree =
      request === undefined
        ? yield* plan
        : yield* plan.pipe(
            Effect.catchTag("SubagentEnvRequired", (refused) =>
              Effect.map(request(sql, refused), (requested) => ({ requested })),
            ),
          )
    if ("requested" in tree) {
      return tree
    }
    if (child.accepts && !child.accepts()) {
      return yield* new InvalidValues()
    }
    const seq = yield* insertChild(sql, planned, now, first)
    yield* insertImmediate(sql, tree)
    return { reference, seq, spawned: tree.map((descendant) => descendant.reference) }
  })

type Given<E, R> = NewChild | ((singleton: string | undefined, sql: SqlClient) => Effect.Effect<NewChild, E, R>)

// Design note rules 15 to 17 and 31, and review R7: the cap count and every row of the child commit in one transaction
// fenced on the parent's origin, checked first and again last. continues names a blocking singleton relationship: when
// it has a live instance, the same transaction admits the message to it instead, with a wake. The child may be a policy,
// which runs after the fence and the singleton's selection with no yield before the commit, so the rows store what it
// decides with the values it reads then through the transaction's client, and a continuation's policy can classify its
// target first (rule C5).
const placeChild = ({ sql, selectRun, fence, enqueue }: Database) =>
  Effect.fn("SubagentStore.create")(
    function* <E = never, R = never>(
      parentId: string,
      given: Given<E, R>,
      origin: WriteOrigin,
      wait?: NewWait,
      continues?: string,
    ) {
      const refusal = yield* fence(parentId, yield* selectRun(parentId), origin)
      if (refusal) {
        return yield* refusal
      }
      const liveOf = (relationship: string) => sql<{ reference: string }>`SELECT t.id AS reference FROM threads t
          JOIN subagents s ON s.reference = t.id
          WHERE t.parent_id = ${parentId} AND s.relationship = ${relationship} AND t.terminated_at IS NULL
          ORDER BY s.rowid`
      const singleton = wait && continues !== undefined ? (yield* liveOf(continues))[0]?.reference : undefined
      // Rule C34: a new child has no holder, so only a continuation can close a cycle.
      if (
        wait?.origin.waiters &&
        singleton !== undefined &&
        (yield* waits(sql).waitsOn(singleton, wait.origin.waiters))
      ) {
        return yield* new SubagentWaitCycle({ reference: singleton })
      }
      const child = typeof given === "function" ? yield* given(singleton, sql) : given
      const live = singleton === undefined ? yield* liveOf(child.relationship) : []
      if (singleton === undefined && live.length >= child.maxInstances) {
        return yield* new SubagentMaxInstances({
          relationship: child.relationship,
          maxInstances: child.maxInstances,
          references: live.map((row) => row.reference),
        })
      }
      const now = yield* nowMicros
      const born =
        singleton === undefined
          ? yield* freshChild(sql, parentId, child, now)
          : {
              reference: singleton,
              seq: (yield* enqueue(singleton, yield* continuation(sql, child, singleton), true, now)).seq,
              spawned: [],
            }
      if ("requested" in born) {
        const late = yield* fence(parentId, yield* selectRun(parentId), origin)
        return late ? yield* late : born
      }
      const { reference, seq, spawned } = born
      if (wait) {
        yield* waits(sql).insert(wait.waitId, reference, wait.origin, seq, wait.secretNames)
      }
      const late = yield* fence(parentId, yield* selectRun(parentId), origin)
      if (late) {
        return yield* late
      }
      if (singleton !== undefined) {
        return { reference, continued: true as const }
      }
      return spawned.length > 0 ? { reference, spawned } : { reference }
    },
    sql.withTransaction,
    unyielding,
  )

// Server rule 44: a refusal that recorded its request commits it, and only then fails the create with the request's id.
const createChild = (db: Database) => {
  const place = placeChild(db)
  return <E = never, R = never>(
    parentId: string,
    given: Given<E, R>,
    origin: WriteOrigin,
    wait?: NewWait,
    continues?: string,
  ) =>
    Effect.gen(function* () {
      const placed = yield* place(parentId, given, origin, wait, continues)
      if ("requested" in placed) {
        return yield* placed.requested
      }
      return placed
    })
}

// Review finding 1: what an upward write redacts with is the writer's live set and every value the child classifies as
// secret when the write commits, a row stored as secret or one whose name a definition declares secret. So a value that
// another handle of the child classified after the writer's set was made is still redacted.
export interface ChildSecrets {
  readonly values: ReadonlySet<string>
  readonly names: ReadonlySet<string>
}

// A thread's rows as the caller's transaction reads them. A transaction that classifies has no handler for a row that
// does not open, so the row ends it as a defect and nothing commits. getEnv and listEnv type the error (rule 31).
export const envRowsAt = (sql: SqlClient, threadId: string) =>
  envRows(sql, threadId).pipe(Effect.catchTag("InvalidSealedEnv", Effect.die))

export const classifiedAt = (sql: SqlClient, threadId: string, { values, names }: ChildSecrets) =>
  Effect.map(envRowsAt(sql, threadId), (rows) => {
    // Rule 47: a transferred row is a secret of the thread whatever its display type.
    const classified = rows.filter((row) => row.type === "secret" || row.transfer || names.has(row.name))
    // Fix round 2: each value also in the form the store keeps, which the written text is normalized to first.
    const set = new Set([...values, ...classified.map((row) => row.value)].flatMap((value) => [value, stored(value)]))
    // M7-3b fix round 1, finding 1: a transferred row keeps its name, so its short value is redacted by rule 19. M7-6:
    // a transfer the live set holds keeps it too, and both keep it in the stored form.
    const transfers = rows.filter((row) => row.transfer).map((row) => [row.name, row.value] as const)
    for (const member of values) {
      const pair = transferOf(member)
      if (pair !== undefined) {
        transfers.push(pair)
      }
    }
    for (const [name, value] of transfers) {
      set.add(transferMarker(name, value)).add(transferMarker(name, stored(value)))
    }
    return set
  })

// Rule 41: the child's own label on its registry row, redacted with the child's live set. A close's status option writes
// it in the settlement's transaction, and setStatus in its own.
export const writeStatusText =
  (sql: SqlClient) => (reference: string, statusText: string, secrets: ReadonlySet<string>) =>
    sql`UPDATE subagents SET status_text = ${redactor(secrets)(stored(statusText))} WHERE reference = ${reference}`

// Finding 10: a standalone setStatus commits when it is called, fenced on the caller's own origin first and again last,
// so a handle that expires while the transaction waits writes nothing.
const setStatusText = ({ sql, selectRun, fence }: Database) =>
  Effect.fn("SubagentStore.setStatusText")(
    function* (threadId: string, statusText: string, origin: WriteOrigin, secrets: ChildSecrets) {
      const row = yield* selectRun(threadId)
      const refusal = yield* fence(threadId, row, origin)
      if (refusal) {
        return yield* refusal
      }
      // Rule C25: through a relayed handle, the full set of the crossing (rule C36).
      const known = (yield* fullSetOf(sql, origin)) ?? (yield* classifiedAt(sql, threadId, secrets))
      yield* writeStatusText(sql)(threadId, statusText, known)
      const late = yield* fence(threadId, row, origin)
      if (late) {
        return yield* late
      }
    },
    sql.withTransaction,
    unyielding,
  )

// Rule 34 and review R6: an observer's one snapshot of its wait, read without the write lock.
const waitSnapshot = ({ sql }: Database) =>
  Effect.fn("SubagentStore.waitSnapshot")(
    (waitId: string, child: string) => waits(sql).snapshot(waitId, child),
    sql.withTransaction,
    Effect.provideService(BeginTransaction, "BEGIN"),
    unyielding,
  )

// Review R3: a call with no stored result deletes its own wait before user code sees the answer, fenced on its flow.
// False means the flow no longer holds the parent, so its settlement or recovery owns the row.
const acknowledgeWait = ({ sql }: Database) =>
  Effect.fn("SubagentStore.acknowledgeWait")(
    (waitId: string, parentId: string, flowId: string) =>
      Effect.map(waits(sql).acknowledge(waitId, flowId, parentId), (deleted) => deleted.length > 0),
    sql.withTransaction,
    unyielding,
  )

// Ownership decision 5 and review R1: the threads awaiting a human in the subtrees of roots, roots included, with the
// relationship, session, due side, and message revision a prompt shows (review R10). held keeps only those under a root
// whose subtree runs nothing and holds no start obligation, so a human's answer is the only work left there.
const parkedHumans = ({ sql }: Database) =>
  Effect.fn("SubagentStore.parkedHumans")(
    (roots: readonly string[], held: boolean) =>
      Effect.map(
        sql<{ id: string; relationship: Text | null; due: "a" | "b"; session: string; revision: number }>`
          WITH RECURSIVE tree(root, id) AS (SELECT id, id FROM threads WHERE ${sql.in("id", [...roots])}
            UNION SELECT tree.root, t.id FROM threads t JOIN tree ON t.parent_id = tree.id)
          SELECT t.id, ${sql.literal(textColumn("s.relationship", "relationship"))}, t.session_due AS due,
            t.session_id AS session, t.revision
          FROM tree JOIN threads t ON t.id = tree.id LEFT JOIN subagents s ON s.reference = t.id
          WHERE t.terminated_at IS NULL AND t.session_id IS NOT NULL AND t.session_due IS NOT NULL
            AND t.run_state <> 'running' AND (${held ? 0 : 1} OR NOT EXISTS (SELECT 1 FROM tree o
              JOIN threads b ON b.id = o.id WHERE o.root = tree.root AND b.terminated_at IS NULL
              AND (b.run_state = 'running' OR ${sql.literal(startObligation("b"))})))
          ORDER BY t.rowid`,
        // A thread under two roots is one ask.
        (rows) => [...new Map(rows.map((row) => [row.id, { ...row, relationship: text(row.relationship) }])).values()],
      ).pipe(sql.withTransaction, Effect.provideService(BeginTransaction, "BEGIN")),
    unyielding,
  )

// The newest message of the side opposite the human, with the revision of the thread it was read at. Every insert, edit
// and deletion of a message raises the revision, so an answer checked against it answers this text.
const askedOf = ({ sql }: Database) =>
  Effect.fn("SubagentStore.askedOf")(
    (threadId: string, due: "a" | "b") =>
      Effect.map(
        sql<{ revision: number; content: Text | null }>`
          SELECT t.revision, ${sql.literal(textColumn("m.content", "content"))} FROM threads t
          LEFT JOIN messages m ON m.thread_id = t.id AND m.seq = (SELECT max(seq) FROM messages WHERE thread_id = t.id
            AND role = ${due === "b" ? "assistant" : "user"} AND silent = 0 AND depth = 0)
          WHERE t.id = ${threadId}`,
        ([row]) => row && { revision: row.revision, content: text(row.content) },
      ),
    unyielding,
  )

export type CreateChild = ReturnType<typeof createChild>

export const makeSubagentStore = (db: Database) => {
  const { sql } = db
  const create = createChild(db)
  const list = (parentId: string) => registryRows(sql, sql.and([sql`t.parent_id = ${parentId}`]))
  const get = (parentId: string, reference: string) =>
    Effect.map(
      registryRows(sql, sql.and([sql`t.parent_id = ${parentId}`, sql`s.reference = ${reference}`])),
      (rows) => rows[0],
    )
  return {
    create,
    ...makeRequestStore(db, create),
    waitSnapshot: waitSnapshot(db),
    acknowledgeWait: acknowledgeWait(db),
    parkedHumans: parkedHumans(db),
    askedOf: askedOf(db),
    setStatusText: setStatusText(db),
    list: Effect.fn("SubagentStore.list")(list, unyielding),
    get: Effect.fn("SubagentStore.get")(get, unyielding),
    isChild: Effect.fn("SubagentStore.isChild")(
      (parentId: string, reference: string) => Effect.map(get(parentId, reference), (row) => row !== undefined),
      unyielding,
    ),
  }
}

export class SubagentStore extends Context.Service<SubagentStore, ReturnType<typeof makeSubagentStore>>()(
  "spindle/SubagentStore",
) {}
