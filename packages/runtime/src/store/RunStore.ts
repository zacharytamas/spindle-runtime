import type { AttachmentRef, Message, ThreadStatus, ToolResult } from "@standardagents/spec"
import { Context, Effect } from "effect"
import { BeginTransaction } from "effect/sql/SqlClient"
import type { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { processAlive, processId } from "#platform"
import { crossedEntry, crossedResult } from "#runtime/execution/crossing-files.ts"
import type { MessageCrossing } from "#runtime/execution/crossing-files.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { CLOSING, transition } from "#runtime/execution/run-status.ts"
import { projectAttachment, refusedResult } from "#runtime/execution/tools.ts"
import {
  authorize,
  crossingThreads,
  fullSetOf,
  identitiesAt,
  nowMicros,
  pendingEffect,
  pendingIn,
  queueHead,
  refuseHeld,
  requireThread,
  resting,
  runColumns,
  startObligation,
  unyielding,
} from "#runtime/store/database.ts"
import type { Database, RunRow } from "#runtime/store/database.ts"
import { effectRows, releaseEffects } from "#runtime/store/effects.ts"
import { endRequests, endSettled } from "#runtime/store/env-requests.ts"
import { pendingFiles } from "#runtime/store/FileStore.ts"
import type { PendingFile } from "#runtime/store/FileStore.ts"
import { external, FlowEnded, HandleExpired, originFlow, QueueEntryGone, ThreadBusy } from "#runtime/store/model.ts"
import type {
  Claim,
  Holder,
  HumanSend,
  QueueEntry,
  RootFacts,
  Thread,
  ThreadNotFound,
  WriteOrigin,
} from "#runtime/store/model.ts"
import {
  decodeQueued,
  isAttachmentRef,
  messageColumns,
  messageRow,
  runReasonColumn,
  stored,
  text,
  threadColumns,
  toMessage,
  toStatus,
  toThread,
} from "#runtime/store/schema.ts"
import type { MessageRow, QueueRow, ThreadRow } from "#runtime/store/schema.ts"
import { classifiedAt, projected } from "#runtime/store/SubagentStore.ts"
import type { ChildSecrets } from "#runtime/store/SubagentStore.ts"
import { upward } from "#runtime/store/upward.ts"
import { failedDeliveryText, waits } from "#runtime/store/waits.ts"

type DirectSettlement = { readonly watermark: number; readonly wakeSenders: boolean }

type Recovery =
  | { readonly kind: "atRest"; readonly thread: Thread }
  | { readonly kind: "missingHolder"; readonly thread: Thread }
  | { readonly kind: "alive" | "recovered"; readonly thread: Thread; readonly pid: number }

// All connections in this process can observe claims held by its supervisors.
const localHolders = new Set<string>()

export type SessionAction = "session_stop" | "session_fail" | "state_stop_session" | "max_session_turns"
const sessionActions = new Set<string>(["session_stop", "session_fail", "state_stop_session", "max_session_turns"])
const failures = new Set<string>(["step_error", "fatal_error", "execution_lost"])

// Rule 5: what a close reports to the parent.
const outcomeOf = (cause: string) =>
  cause === "max_session_turns"
    ? ("limit" as const)
    : cause === "session_stop" || cause === "state_stop_session"
      ? ("success" as const)
      : ("failure" as const)

// Design note rule 1, the one place a settlement's effect on the session is decided. A session-terminal action closes
// whether or not the run took part. A run that took part closes on a failure and pauses otherwise. A run that took no
// part leaves the session as it was. Rule 5: it is also the one place a close's outcome is decided.
const disposition = (facts: {
  readonly tookPart: boolean
  readonly reason: string
  readonly sessionAction?: SessionAction | undefined
}) => {
  const action = facts.sessionAction ?? (sessionActions.has(facts.reason) ? facts.reason : undefined)
  const cause = action ?? (facts.tookPart && failures.has(facts.reason) ? facts.reason : undefined)
  if (cause !== undefined) {
    return { kind: "close", cause, outcome: outcomeOf(cause) } as const
  }
  return facts.tookPart ? ({ kind: "pause" } as const) : ({ kind: "none" } as const)
}

// What a release decided, which the settlement's upward writes read in the same transaction.
export interface Released {
  readonly session: ReturnType<typeof disposition>
  readonly failedStart: boolean
  // Review R5: the session the settlement closed or paused, read under the settlement lock before release clears it.
  readonly sessionId: string | null
}

// The child's text that a settlement may send up, carried from the run (rule 5). Recovery, terminate, and the poll's
// orphan settlement carry none, so they deliver only fixed text and notify no execution (review N1).
export interface UpwardFacts {
  // Execution.secrets, the run's live set (rule C6), never a copy, and the names the run's definitions declare secret.
  readonly secrets: ChildSecrets
  // session_stop and session_fail: the bound call's messageProperty. state_stop_session: options.result.
  readonly result?: string | undefined
  // session_stop and session_fail: the bound call's attachmentsProperty items, paths, references and invalid items
  // alike, which the close's settlement resolves whole (R1).
  readonly attachments?: readonly unknown[] | undefined
  // The sequence and text of the last reply that the closing run's side A prompt wrote, which a limit message quotes.
  readonly reply?: { readonly seq: number; readonly text: string } | undefined
  // The End's error.message, for step_error, fatal_error, and a start failure.
  readonly error?: string | undefined
  // state_stop_session: options.notifyParent and options.status, already validated.
  readonly notify?: string | undefined
  readonly status?: string | undefined
}

// The tool result recovery stores for a call whose wait holds an answer.
type RepairedResult = Pick<Message, "role" | "tool_status" | "content" | "attachments">

// R1: a repaired call's parent-local references get the protections that a live insert gives them.
const repairRefs = (
  repair: { readonly attachments?: readonly AttachmentRef[] | undefined },
  secrets: ReadonlySet<string>
) => {
  const refs = repair.attachments?.flatMap((ref) => projectAttachment(ref, redactor(secrets)) ?? [])
  return refs?.length ? refs : undefined
}

// The session facts a settlement carries from the run. due is the human-backed side whose turn is next.
export interface SessionFacts {
  readonly sessionAction?: SessionAction | undefined
  readonly due?: "a" | "b" | null | undefined
  readonly startFailed?: boolean | undefined
  readonly upward?: UpwardFacts | undefined
  // Called when this settlement enqueues an upward entry, so its parent is woken after the commit (review R5). A
  // recovery has no child text, and the command that ran it still wakes the parent (review finding 3).
  readonly delivered?: ((parentId: string) => void) | undefined
  // Ownership decision 2 and review R8: a child run that served only this flow's deleted waits, cancelled after commit.
  readonly served?: ((threadId: string, flowId: string) => void) | undefined
}

type Woke = SessionFacts["delivered"]

// A settlement's release of its run, which returns what it decided for the session and the start.
const release = (sql: SqlClient, threadId: string, row: RunRow, status: ThreadStatus, facts: SessionFacts) => {
  const tookPart = row.flow_id !== null && row.session_flow === row.flow_id
  const session = disposition({ tookPart, reason: status.reason ?? "", sessionAction: facts.sessionAction })
  // M4-4 fix round 1, F9: one failed start notifies once, so a retry that fails again before an admission does not.
  const failedStart =
    facts.startFailed === true && !tookPart && status.state === "failed" && row.start_failed_at === null
  const writes =
    session.kind === "close"
      ? sql`session_id = NULL, session_due = NULL, session_turns = 0`
      : session.kind === "pause"
        ? sql`session_due = ${facts.due ?? null}`
        : sql.literal("session_due = session_due")
  return Effect.as(
    sql`UPDATE threads SET run_state = ${status.state}, run_reason = ${stored(status.reason ?? null)}, ${writes},
      start_failed_at = ${failedStart ? status.since : sql.literal("start_failed_at")},
      run_since = ${status.since}, holder_id = NULL, flow_id = NULL WHERE id = ${threadId}`,
    { session, failedStart, sessionId: row.session_id } satisfies Released
  )
}

// Reads that a crossing makes: the read gate of a relayed handle.
const crossingReads = ({ sql, threadRows, selectRun, fence }: Database) => {
  // Design note rule C14 and review finding 7: a read through a handle checks its origin and every link of its chain in
  // the store, so a source flow that another process recovered ends the handle. A terminated target stays readable.
  const held = (threadId: string, origin: WriteOrigin) =>
    Effect.gen(function* held() {
      const rows = yield* threadRows<RunRow & { agent_id: string }>(threadId, `${runColumns}, agent_id`)
      const run = yield* requireThread(threadId, rows)
      const refusal = yield* fence(threadId, run, origin)
      // Rule C14: a relayed origin has no flow, so a flow that ended is a link's, and the handle has expired.
      if (refusal?._tag === "FlowEnded") {
        return yield* new HandleExpired()
      }
      if (refusal && refusal._tag !== "ThreadTerminated") {
        return yield* refusal
      }
      return run
    })
  return {
    // Review finding 13: it returns the target's current agent and termination, which a handle reads on each access.
    readGate: Effect.fn("RunStore.readGate")(
      function* readGate(threadId: string, origin: WriteOrigin) {
        const run = yield* held(threadId, origin)
        // Rule C41: the gate reads the identity of every thread of the crossing, which gives the call's declarations.
        const identities = yield* identitiesAt(
          sql,
          crossingThreads(threadId, (origin.kind === "handle" && origin.chain) || [])
        )
        return { agentId: run.agent_id, terminated: run.terminated_at, identities }
      },
      sql.withTransaction,
      Effect.provideService(BeginTransaction, "BEGIN"),
      unyielding
    ),

    // Design note rule C44: the liveness target code reads after its read, the gate's check without the identities.
    live: Effect.fn("RunStore.live")(
      (threadId: string, origin: WriteOrigin) => Effect.asVoid(held(threadId, origin)),
      sql.withTransaction,
      Effect.provideService(BeginTransaction, "BEGIN"),
      unyielding
    ),

    // Design note rule C36: a crossing's identifier, refused with the full set before a synchronous member resolves it.
    refuseHeld: Effect.fn("RunStore.refuseHeld")(
      (origin: WriteOrigin, ...data: readonly unknown[]) => refuseHeld(sql, origin, Effect.succeed(data)),
      sql.withTransaction,
      Effect.provideService(BeginTransaction, "BEGIN"),
      unyielding
    ),

    // Design note rule C38: before a relayed message write runs a target hook, it checks against the store what the fence of
    // its own commit checks. Rule C36: it returns the full set of the crossing, read in the same snapshot.
    precheck: Effect.fn("RunStore.precheck")(
      function* precheck(threadId: string, origin: WriteOrigin, operation?: "insert") {
        const refusal = yield* fence(threadId, yield* selectRun(threadId), origin, operation)
        if (refusal) {
          return yield* refusal
        }
        return (yield* fullSetOf(sql, origin)) ?? new Set<string>()
      },
      sql.withTransaction,
      Effect.provideService(BeginTransaction, "BEGIN"),
      unyielding
    ),

    // Design note rules C36 and C43: the full set of a crossing, read where a value is stored or returned.
    fullSet: Effect.fn("RunStore.fullSet")(
      function* fullSet(origin: WriteOrigin) {
        return (yield* fullSetOf(sql, origin)) ?? new Set<string>()
      },
      sql.withTransaction,
      Effect.provideService(BeginTransaction, "BEGIN"),
      unyielding
    ),

    // Design note rule C37: a direct run's result crosses back to its writer's thread. Its text is redacted with the full set,
    // and its references are copied. Fix round 1, S1: the return belongs to its producing flow, so the one transaction that
    // publishes it requires, first and again last, that the flow still holds the run and every link of the chain holds,
    // with or without attachments. Fix round 2, T9: a writable receiver is required only once there is a file to copy,
    // before the first copy and again last.
    returnResult: Effect.fn("RunStore.returnResult")(
      function* returnResult(
        result: ToolResult,
        source: string,
        receiver: string,
        origin: WriteOrigin,
        flowId: string
      ) {
        let copies = false
        const producer: WriteOrigin = origin.kind === "handle" ? { ...origin, flowId } : { kind: "flow", flowId }
        const writable = Effect.gen(function* writable() {
          return yield* fence(receiver, yield* selectRun(receiver), origin)
        })
        const refusal = Effect.gen(function* refusal() {
          const held = yield* fence(source, yield* selectRun(source), producer)
          return held ?? (copies ? yield* writable : undefined)
        })
        const receive = Effect.gen(function* receive() {
          copies = true
          const refused = yield* writable
          if (refused) {
            return yield* refused
          }
        })
        const fenced = yield* refusal
        if (fenced) {
          return yield* fenced
        }
        const full = (yield* fullSetOf(sql, origin)) ?? new Set<string>()
        const crossed = yield* crossedResult(sql, result, source, receiver, full, receive)
        const late = yield* refusal
        if (late) {
          return yield* late
        }
        return crossed
      },
      sql.withTransaction,
      unyielding
    ),
  }
}

// Review finding 6: a repeat terminate answers with the stored timestamp only when the fence refuses nothing but the
// target's own termination, so an ended chain or an expired handle gets its refusal, as on any other call. Fix round 1
// of M3b-3: a flow that no longer holds the target is no current authority, whatever ended it, so it refuses too.
const ownTermination = (refusal: Effect.Success<ReturnType<Database["fence"]>>) =>
  refusal === undefined || refusal._tag === "ThreadTerminated"

// Ownership decision 3 and review R9: one transaction terminates every live thread of the subtree and settles each
// running one. A repeat keeps the earlier timestamps and still reaches live descendants. settled names each run settled
// here, so the caller cancels the local ones after the commit.
const cascade = <E>(
  { sql, selectRun, fence }: Database,
  settle: (threadId: string, row: RunRow) => Effect.Effect<unknown, E>
) =>
  Effect.fn("RunStore.terminate")(
    function* cascade(
      threadId: string,
      origin: WriteOrigin,
      settled?: (threadId: string) => void,
      // Fix round 1, S2: each thread this call terminates, so the caller can end the target hooks it governs.
      terminated?: (threadId: string, at: number) => void
    ) {
      const now = yield* nowMicros
      const run = yield* selectRun(threadId)
      const refusal = yield* fence(threadId, run, origin)
      if (refusal && !(run.terminated_at !== null && ownTermination(refusal))) {
        return yield* refusal
      }
      const tree = sql`WITH RECURSIVE tree(id) AS (SELECT ${threadId}
        UNION SELECT t.id FROM threads t JOIN tree ON t.parent_id = tree.id)`
      const live = yield* sql<RunRow & { id: string }>`${tree} SELECT t.id, ${sql.literal(runColumns)}
        FROM tree JOIN threads t ON t.id = tree.id WHERE t.terminated_at IS NULL`
      yield* sql`${tree} UPDATE threads SET terminated_at = ${now} WHERE id IN (SELECT id FROM tree) AND terminated_at IS NULL`
      for (const row of live) {
        // Defect 19: a terminated parent's bootstrap requests end with it.
        yield* endRequests(sql, row.id)
        terminated?.(row.id, now)
        if (row.run_state !== "running") {
          continue
        }
        yield* settle(row.id, row)
        settled?.(row.id)
      }
      // Server rule 39: a terminate deletes the effects of every thread it reaches.
      yield* sql`${tree} DELETE FROM effects WHERE thread_id IN (SELECT id FROM tree)`
      // Review finding 7: expiry last, as a deadline can elapse during repair. The flows were fenced under this lock.
      if (origin.kind === "handle" && origin.expired()) {
        return yield* new HandleExpired()
      }
      return run.terminated_at ?? now
    },
    sql.withTransaction,
    unyielding
  )

// What a queue row stores: the entry and the new files of a message.
export interface Admitted {
  readonly entry: QueueEntry
  readonly files: readonly PendingFile[]
  // Rule 50: the attachments of a message that crosses from another thread, copied in the admission's transaction.
  readonly crossing?: MessageCrossing | undefined
  // Fix rule F2: the writer's live set, with which the store checks and redacts each reference it keeps.
  readonly redact: (text: string) => string
}

// Server rule 23: what a claim reads of its thread's tree root under the write lock.
const rootFacts = (sql: SqlClient, threadId: string) =>
  Effect.map(
    sql<{
      id: string
      work_held: number
      script_holder: string | null
      settings_json: string | null
      settings_seq: number | null
    }>`SELECT r.id, r.work_held, r.script_holder, r.settings_json, r.settings_seq
      FROM threads t JOIN threads r ON r.id = t.root_id WHERE t.id = ${threadId}`,
    ([root]): RootFacts => ({
      id: root?.id ?? threadId,
      held: root?.work_held === 1,
      scriptHolder: root?.script_holder ?? null,
      settings: root?.settings_json ?? null,
      settingsSeq: root?.settings_seq ?? null,
    })
  )

// Server rule 23 and bootstrap fix round 2, F6: the root that a claim of this thread would read, for work outside one.
const treeRoot = (sql: SqlClient) =>
  Effect.fn("RunStore.treeRoot")((threadId: string) => rootFacts(sql, threadId), unyielding)

// Server rule 23: the first Ctrl-C holds the trees of these threads, so no process starts their obligations until a
// human's next send to the tree. It returns each thread's root with the sequence of the send that last cleared it,
// which tells the stopping process's claims whether a later send and stop replaced its hold (fix round 1, item 5).
const holdTrees = (sql: SqlClient) =>
  Effect.fn("RunStore.holdTrees")(
    function* holdTrees(threadIds: readonly string[]) {
      yield* sql`UPDATE threads SET work_held = 1 WHERE id IN (SELECT root_id FROM threads WHERE ${sql.in("id", threadIds)})`
      return yield* sql<{ id: string; root: string; settings_seq: number | null }>`SELECT t.id, r.id AS root,
        r.settings_seq FROM threads t JOIN threads r ON r.id = t.root_id WHERE ${sql.in("t.id", threadIds)}`
    },
    sql.withTransaction,
    unyielding
  )

// How a claim starts its thread: a direct run, which starts no obligation, an ordinary start, an ordinary start whose
// obligation its caller already read in this transaction, or a due effect's direct run, which a held tree refuses as it
// refuses an ordinary start (server rule 37). M4-4 fix round 1, F2: a stop's permit exempts no effect.
type Start = "direct" | "start" | "obliged" | "effect"

// Execution State section 4.3: a run starts from idle or failed.
// Review R2: "start" when the thread held a start obligation in this claim's own transaction, so the run's start
// flag is the claim's committed fact.
// Server rule 23: every claim reads its tree's root under the write lock. Quality review, finding 5: an ordinary start
// refuses a held tree, unless the claiming process's stop exempts the thread, and refuses while that process writes a
// stop's hold. A tree whose settings name a local provider is claimed only by the holder that installed it.
const claiming = (sql: SqlClient) => (threadId: string, row: RunRow, claim: Claim, now: number, start: Start) =>
  Effect.gen(function* claiming() {
    const next = transition(toStatus(row), { type: "start" }, now)
    if (next === undefined) {
      return false
    }
    const ordinary = start !== "direct"
    if (ordinary && claim.stop?.writing()) {
      return "stopping" as const
    }
    const root = yield* rootFacts(sql, threadId)
    const exempt = start === "effect" ? undefined : claim.stop?.exempt(threadId, root)
    if (ordinary && root.held && !(yield* exempt ?? Effect.succeed(false))) {
      return "held" as const
    }
    if (root.scriptHolder !== null && root.scriptHolder !== claim.holder) {
      return "foreign" as const
    }
    const obligation = sql`SELECT 1 FROM threads t WHERE t.id = ${threadId} AND ${sql.literal(startObligation("t"))}`
    const obliged = start === "obliged" || (start === "start" && (yield* obligation).length > 0)
    yield* sql`UPDATE threads SET run_state = ${next.state}, run_reason = NULL, run_since = ${next.since},
        holder_id = ${claim.holder}, flow_id = ${claim.flowId}
        WHERE id = ${threadId}`
    claim.selected?.(root)
    return obliged ? ("start" as const) : true
  })

// The claim of a run and the admission of a queue entry, which runs a caller's policy inside its transaction.
const admissions = (db: Database) => {
  const { sql, selectRun, fence, enqueue } = db
  const writeFiles = pendingFiles(db)
  const claimRun = claiming(sql)
  // Design note rule C9 and review finding 1: an entry may be a policy, which runs here, after the fence and with no
  // yield before the commit, so the row stores what the policy decides with the live values it reads at that moment.
  const admit = Effect.fn("RunStore.admit")(
    function* admit<E = never>(
      threadId: string,
      admission: QueueEntry | ((full?: ReadonlySet<string>) => Effect.Effect<Admitted, E>),
      // Undefined admits the entry without starting the thread. A sender that waits for delivery always claims.
      claim: Claim | undefined,
      origin: WriteOrigin,
      waitForDelivery = false,
      given: readonly PendingFile[] = [],
      wake = false,
      // Server rule 23: a human send stores its settings on its tree's root and clears the tree's hold.
      human?: HumanSend
    ) {
      const row = yield* selectRun(threadId)
      const refusal = yield* fence(threadId, row, origin)
      if (refusal) {
        return yield* refusal
      }
      // An entry given whole comes from a store caller that holds no secret set, so it redacts nothing. A crossing's
      // policy runs with its full set (rule C36).
      const policy =
        typeof admission === "function"
          ? yield* admission(yield* fullSetOf(sql, origin))
          : { entry: admission, files: given, redact: (text: string) => text }
      const { entry, files, redact } = yield* crossedEntry(sql, policy, threadId)
      // Rule 23: the new files of a queued message commit with its queue row, which holds only their references.
      let admitted = entry
      if (entry.kind === "message" && entry.message.attachments?.length) {
        const { attachments: listed = [], ...message } = entry.message
        const kept = yield* writeFiles(
          threadId,
          { content: message.content, attachments: listed.filter(isAttachmentRef) },
          files,
          { redact }
        )
        const content = kept.content ?? ""
        admitted = {
          ...entry,
          message: { ...message, content, ...(kept.attachments && { attachments: kept.attachments }) },
        }
      }
      const now = yield* nowMicros
      // Server rule 22: an admission whose origin is no flow of the target wakes it. A flow origin that passed the fence
      // holds the target, so only a flow's own admission leaves the entry for the next trigger.
      const queued = yield* enqueue(threadId, admitted, wake || originFlow(origin) === null, now)
      // The sequence is assigned under the writer lock in this transaction, so it is above every stored one (rule C3).
      const [root] = human
        ? yield* sql<{ id: string }>`UPDATE threads SET work_held = 0, settings_json = ${human.settings},
            settings_seq = ${queued.seq}, script_holder = ${human.scriptHolder}
            WHERE id = (SELECT root_id FROM threads WHERE id = ${threadId}) RETURNING id`
        : []
      if (waitForDelivery && claim) {
        yield* sql`INSERT INTO waiting_senders (seq, thread_id, holder_id) VALUES (${queued.seq}, ${threadId}, ${claim.holder})`
      }
      // The write lock keeps the row as read, but a handle can expire while the files are written or the run is
      // claimed. Checked last, as FileStore's fence does, an expired handle commits neither the files nor the queue row.
      const claimed = claim !== undefined && (yield* claimRun(threadId, row, claim, now, "start"))
      const late = yield* fence(threadId, row, origin)
      if (late) {
        return yield* late
      }
      return { queued, claimed, root: root?.id }
    },
    sql.withTransaction,
    unyielding
  )
  return { claimRun, admit }
}

export const makeRunStore = (db: Database) => {
  const { sql, selectRun, runRows, openCalls, deliveryCursor, fence, takePart } = db
  const { claimRun, admit } = admissions(db)
  const writeRefs = pendingFiles(db)
  const toParent = upward(db)
  const wait = waits(sql)
  const project = projected(sql)
  const hasPending = (threadId: string, watermark = 0) =>
    Effect.map(
      sql`SELECT 1 FROM queue WHERE ${pendingIn(sql, threadId)} AND seq > ${watermark} LIMIT 1`,
      (rows) => rows.length > 0
    )
  const queueDisposition = Effect.fn("RunStore.queueDisposition")(function* queueDisposition(
    threadId: string,
    seq: number
  ) {
    const [row] = yield* sql<{ disposition: "pending" | "failed_delivery" }>`
        SELECT disposition FROM queue WHERE thread_id = ${threadId} AND seq = ${seq}
        UNION ALL SELECT 'failed_delivery' FROM waiting_senders WHERE thread_id = ${threadId} AND seq = ${seq} AND failed = 1
        LIMIT 1`
    return row?.disposition
  }, unyielding)
  // Fix rule F4: a repaired result is stored as live completion stores it. The wait's references are new on the result,
  // so the store checks them as it checks a live insert's, and a refusal leaves the result refusedResult gives.
  const keptRepair = (
    threadId: string,
    message: RepairedResult,
    redact: (text: string) => string
  ): Effect.Effect<RepairedResult, SqlError> =>
    message.attachments?.length
      ? writeRefs(threadId, { content: message.content, attachments: message.attachments }, [], { redact }).pipe(
          Effect.map((kept): RepairedResult => ({ ...message, ...kept })),
          Effect.catchTags({
            FileRefused: (error) => {
              const retry = refusedResult(message, [], error, redact)
              return retry === undefined ? Effect.die(error) : keptRepair(threadId, retry, redact)
            },
            // A repair writes no pending file, so no file metadata can fail to encode.
            ValueNotJson: Effect.die,
          })
        )
      : Effect.succeed(message)
  // Ownership decision 4 and review R9: a wait's answer repairs its call with the text the parent's own classification
  // leaves, as a normal insert redacts with the parent's live set. A settlement without a run reads the thread's rows,
  // classified with the names the parent declared secret when it inserted the wait (recheck blocker 1).
  const repaired = (threadId: string, flowId: string, seq: number, callId: string, cascade: boolean) =>
    Effect.gen(function* repaired() {
      const repair = yield* wait.repair(flowId, seq, callId, cascade)
      if (repair?.content == null) {
        return repair
      }
      const secrets = yield* classifiedAt(sql, threadId, { values: new Set(), names: repair.secretNames })
      const redact = redactor(secrets)
      const message: RepairedResult = {
        role: "tool",
        tool_status: repair.status,
        content: redact(stored(repair.content)),
        attachments: repairRefs(repair, secrets) ?? null,
      }
      const kept = yield* keptRepair(threadId, message, redact)
      return { ...repair, status: kept.tool_status, content: kept.content, attachments: kept.attachments }
    })
  const closeCalls = (threadId: string, flowId: string | null, closing: string, now: number) =>
    Effect.gen(function* closeCalls() {
      const callers = yield* sql<Pick<MessageRow, "tool_calls" | "parent_id" | "prompt" | "depth"> & { seq: number }>`
          SELECT seq, depth, tool_calls, CAST(parent_id AS BLOB) AS parent_id, CAST(coalesce(result_prompt, prompt) AS BLOB) AS prompt FROM messages
          WHERE thread_id = ${threadId} AND flow_id = ${flowId} AND tool_calls IS NOT NULL
          ORDER BY seq`
      for (const caller of callers) {
        for (const call of yield* openCalls(caller)) {
          // Review R9: only the cascade's own settlement closes with the terminated text.
          const repair =
            flowId === null
              ? undefined
              : yield* repaired(threadId, flowId, caller.seq, call.id, closing === CLOSING.terminated)
          yield* sql`INSERT INTO messages ${sql.insert({
            flow_id: flowId,
            caller_seq: caller.seq,
            ...messageRow(
              threadId,
              crypto.randomUUID(),
              now,
              {
                role: "tool",
                name: call.name,
                tool_call_id: call.id,
                tool_status: repair?.status ?? "error",
                status: "completed",
                content: repair?.content ?? closing,
                prompt: text(caller.prompt),
                parent_id: text(caller.parent_id),
                depth: caller.depth,
              },
              { attachments: repair?.attachments ? JSON.stringify(repair.attachments) : null, metadata: "{}" }
            ),
          })}`
        }
      }
    })

  // Rule 39: every settlement path runs this, so a delivery commits in the settlement that decides it.
  const settleWith = (
    threadId: string,
    row: RunRow,
    event: Parameters<typeof transition>[1],
    closing: string,
    tookEntry = false,
    direct?: DirectSettlement,
    facts: SessionFacts = {}
  ) =>
    Effect.gen(function* settleWith() {
      const now = yield* nowMicros
      if (!direct) {
        yield* closeCalls(threadId, row.flow_id, closing, now)
      }
      const next = transition(toStatus(row), event, now)
      if (next === undefined) {
        return yield* Effect.die(new Error(`run status ${row.run_state} cannot take ${event.type}`))
      }
      // Ownership decisions 2 and 4: a settled flow's waits go with it, after closeCalls read their answers. Server rule
      // 38 and defect 14: an effect the flow claimed and did not consume returns to unclaimed, within its attempts.
      if (row.flow_id !== null) {
        for (const run of yield* wait.releaseFlow(row.flow_id)) {
          facts.served?.(run.id, run.flow_id)
        }
        yield* releaseEffects(sql, threadId, row.flow_id, facts.upward?.secrets)
      }
      const released = yield* release(sql, threadId, row, next, facts)
      yield* endSettled(sql, threadId, row.flow_id, released.session.kind === "close", event.type === "lose")
      // New senders behind a direct call await the normal run that will take their entries.
      yield* sql`UPDATE waiting_senders SET settled_flow = ${row.flow_id}, settled_state = ${next.state},
        settled_reason = ${next.reason}, settled_since = ${next.since}, took_entry = ${Number(tookEntry)},
        finished = failed OR NOT EXISTS (SELECT 1 FROM queue WHERE seq = waiting_senders.seq)
        WHERE thread_id = ${threadId} AND finished = 0
          ${direct?.wakeSenders ? sql`AND seq <= ${direct.watermark}` : sql.literal("")}`
      yield* toParent.settled(threadId, released, facts.upward, facts.delivered)
      return next
    })

  type HolderRow = { holder_id: string | null; pid: number | null }
  const running = sql`run_state = 'running'`
  const heldRows = <A extends object>(columns: string, where: ReturnType<typeof sql.and>) => sql<A & HolderRow>`
    SELECT t.*, h.pid FROM (SELECT ${sql.literal(columns)}, holder_id FROM threads WHERE ${where}) t
    LEFT JOIN holders h ON h.id = t.holder_id`
  const lost = ({ pid, holder_id }: HolderRow) =>
    pid === null || pid <= 0 || (pid === processId && (holder_id === null || !localHolders.has(holder_id)))
      ? Effect.succeed(true)
      : Effect.map(processAlive(pid), (alive) => !alive)

  // Server rule 23: a tree whose local provider was installed by a holder that has ended is held.
  const holdScripted = (holderId: string | null) =>
    sql`UPDATE threads SET work_held = 1 WHERE script_holder = ${holderId}`
  // Server rule 23: an obligation a scan may start.
  const startable = (holder: string | undefined) =>
    sql`${resting(sql, holder)} AND ${sql.literal(startObligation("t"))}`

  const unclaimed = sql`NOT EXISTS (SELECT 1 FROM threads WHERE ${running} AND holder_id = holders.id)`
  const removeUnclaimed = (row: HolderRow) =>
    Effect.andThen(
      holdScripted(row.holder_id),
      sql`DELETE FROM holders WHERE id = ${row.holder_id} AND pid = ${row.pid} AND ${unclaimed}`
    ).pipe(
      // A constraint can keep the row. Recovery must still release the thread, and the poll can retry deletion.
      Effect.catchIf(
        (error) => error.reason._tag === "ConstraintError",
        () => Effect.void
      )
    )

  const settleLost = (threadId: string, row: RunRow & HolderRow, dead: boolean, delivered?: Woke) =>
    Effect.gen(function* settleLost() {
      const status = yield* settleWith(threadId, row, { type: "lose" }, CLOSING.lost, false, undefined, { delivered })
      if (dead && row.holder_id !== null) {
        yield* removeUnclaimed(row)
      }
      return status
    })

  return {
    terminate: cascade(db, (threadId, row) =>
      settleWith(threadId, row, { type: "settle", state: "idle", reason: "aborted" }, CLOSING.terminated)
    ),

    admit,

    claim: Effect.fn("RunStore.claim")(
      function* (
        threadId: string,
        claim: Claim,
        after?: { seq: number; flowId: string | null } | { watermark: number }
      ) {
        if (after && "seq" in after) {
          const [eligible] = yield* sql`SELECT 1 FROM waiting_senders WHERE seq = ${after.seq}
            AND settled_flow IS ${after.flowId} AND finished = 0`
          if (!eligible) {
            return false
          }
        }
        const [row] = yield* runRows(threadId)
        if (row === undefined || row.terminated_at !== null) {
          return false
        }
        return (
          (yield* hasPending(threadId, after && "watermark" in after ? after.watermark : 0)) &&
          (yield* claimRun(threadId, row, claim, yield* nowMicros, "start"))
        )
      },
      sql.withTransaction,
      unyielding
    ),

    claimDirect: Effect.fn("RunStore.claimDirect")(
      function* claimDirect(threadId: string, claim: Claim, origin: WriteOrigin = external) {
        const row = yield* selectRun(threadId)
        const refusal = yield* fence(threadId, row, origin)
        if (refusal) {
          return yield* refusal
        }
        if ((yield* claimRun(threadId, row, claim, yield* nowMicros, "direct")) !== true) {
          return yield* new ThreadBusy({ threadId })
        }
        const [last] = yield* sql<{
          watermark: number
        }>`SELECT coalesce(max(seq), 0) AS watermark FROM queue WHERE ${pendingIn(sql, threadId)}`
        return last?.watermark ?? 0
      },
      sql.withTransaction,
      unyielding
    ),

    // Ownership decision 6: claims a thread that is at rest and holds a start obligation, which this read proves.
    claimStart: Effect.fn("RunStore.claimStart")(
      function* claimStart(threadId: string, claim: Claim) {
        const [row] = yield* sql<RunRow>`SELECT ${sql.literal(runColumns)} FROM threads t
          WHERE t.id = ${threadId} AND t.run_state <> 'running' AND ${sql.literal(startObligation("t"))}`
        return row !== undefined && (yield* claimRun(threadId, row, claim, yield* nowMicros, "obliged"))
      },
      sql.withTransaction,
      unyielding
    ),

    // The threads that hold a start obligation and no live run, in the tree that holds threadId, or with null in the
    // whole file (server rule 22). The file's read starts from the partial indexes of pending woken entries and of
    // unstarted children, so it costs what is pending. Neither returns a held tree, nor another holder's scripted one.
    treeObligations: Effect.fn("RunStore.treeObligations")(
      (threadId: string | null, holder?: string) =>
        Effect.map(
          threadId === null
            ? sql<{ id: string }>`SELECT t.id FROM threads t WHERE t.id IN (
                SELECT thread_id FROM queue INDEXED BY queue_woken WHERE disposition = 'pending' AND wake = 1
                UNION SELECT id FROM threads INDEXED BY threads_unstarted
                WHERE parent_id IS NOT NULL AND initialized_at IS NULL AND terminated_at IS NULL
                  AND start_failed_at IS NULL)
              AND ${startable(holder)}`
            : sql<{ id: string }>`WITH RECURSIVE tree(id) AS (SELECT root_id FROM threads WHERE id = ${threadId}
                UNION SELECT t.id FROM threads t JOIN tree ON t.parent_id = tree.id)
              SELECT t.id FROM tree JOIN threads t ON t.id = tree.id WHERE ${startable(holder)}`,
          (rows) => rows.map((row) => row.id)
        ),
      unyielding
    ),

    holdTrees: holdTrees(sql),
    treeRoot: treeRoot(sql),

    ...crossingReads(db),

    ...effectRows(db, claimRun),

    // Ownership decision 5: the addressed thread and its live descendants are busy while one runs in any process or
    // holds a start obligation. One snapshot counts both and reads whether the tree is held (server rule 23), which
    // suspends the obligations it counts. The walk follows every parent_id link, so a terminated thread still connects
    // its descendants, and only the counts leave terminated threads out. Server rule 40: a due effect is pending work as
    // an obligation is, and one not yet due is not.
    subtreeBusy: Effect.fn("RunStore.subtreeBusy")(
      function* subtreeBusy(threadId: string) {
        const now = yield* nowMicros
        type Busy = { running: number; waiting: number; held: number | null }
        const [row] = yield* sql<Busy>`WITH RECURSIVE tree(id) AS (SELECT id FROM threads WHERE id = ${threadId}
            UNION SELECT t.id FROM threads t JOIN tree ON t.parent_id = tree.id)
          SELECT coalesce(sum(t.terminated_at IS NULL AND t.run_state = 'running'), 0) AS running,
            coalesce(sum(t.run_state <> 'running'
              AND (${sql.literal(startObligation("t"))} OR ${pendingEffect(sql, now)})), 0) AS waiting,
            (SELECT r.work_held FROM threads s JOIN threads r ON r.id = s.root_id WHERE s.id = ${threadId}) AS held
          FROM tree JOIN threads t ON t.id = tree.id`
        return { running: row?.running ?? 0, waiting: row?.waiting ?? 0, held: row?.held === 1 }
      },
      sql.withTransaction,
      Effect.provideService(BeginTransaction, "BEGIN"),
      unyielding
    ),

    // Ownership decision 7: after_thread_created ran for the child under this flow.
    markInitialized: Effect.fn("RunStore.markInitialized")(
      function* markInitialized(threadId: string, origin: WriteOrigin) {
        const refusal = yield* fence(threadId, yield* selectRun(threadId), origin)
        if (refusal) {
          return yield* refusal
        }
        yield* sql`UPDATE threads SET initialized_at = ${yield* nowMicros} WHERE id = ${threadId}`
      },
      sql.withTransaction,
      unyielding
    ),

    consumeQueued: Effect.fn("RunStore.consumeQueued")(
      function* consumeQueued(threadId: string, seq: number, origin: { readonly flowId: string }) {
        const refusal = authorize(threadId, yield* selectRun(threadId), { kind: "flow", flowId: origin.flowId })
        if (refusal) {
          return yield* refusal
        }
        const removed =
          yield* sql`DELETE FROM queue WHERE ${pendingIn(sql, threadId)} AND kind = 'agent' AND seq = ${seq} RETURNING seq`
        if (!removed.length) {
          return yield* new QueueEntryGone({ seq })
        }
        yield* takePart(threadId, origin.flowId)
      },
      sql.withTransaction,
      unyielding
    ),

    advanceDelivery: Effect.fn("RunStore.advanceDelivery")(
      function* advanceDelivery(threadId: string, flowId: string, side: "a" | "b", seq: number) {
        const [message] =
          yield* sql<MessageRow>`SELECT ${sql.literal(messageColumns)} FROM messages WHERE thread_id = ${threadId} AND seq = ${seq}`
        if (message === undefined) {
          const row = yield* selectRun(threadId)
          const refusal = authorize(threadId, row, { kind: "flow", flowId })
          if (refusal) {
            return yield* refusal
          }
          return null
        }
        const cursor = deliveryCursor(side)
        const rows = yield* sql`UPDATE threads SET ${cursor} = ${seq}
          WHERE id = ${threadId} AND flow_id = ${flowId} AND run_state = 'running' AND ${cursor} < ${seq} RETURNING id`
        if (rows.length) {
          yield* takePart(threadId, flowId)
          const [current] = yield* project([toMessage(message)])
          return current ?? null
        }
        const row = yield* selectRun(threadId)
        const refusal = authorize(threadId, row, { kind: "flow", flowId })
        if (refusal) {
          return yield* refusal
        }
        return null
      },
      sql.withTransaction,
      unyielding
    ),

    completeTurn: Effect.fn("RunStore.completeTurn")(function* completeTurn(
      threadId: string,
      flowId: string,
      needBoundary = true
    ) {
      const boundary = needBoundary
        ? sql`(SELECT coalesce(max(seq), 0) FROM messages WHERE thread_id = ${threadId})`
        : sql.literal("0")
      const [updated] = yield* sql<{
        session_turns: number
        last_seq: number
      }>`UPDATE threads SET session_turns = session_turns + 1
        WHERE id = ${threadId} AND flow_id = ${flowId} AND run_state = 'running'
        RETURNING session_turns, ${boundary} AS last_seq`
      if (updated) {
        return updated
      }
      const row = yield* selectRun(threadId)
      return yield* new FlowEnded({ threadId, flowId, why: row.terminated_at === null ? "superseded" : "terminated" })
    }, unyielding),

    queueDisposition,
    senderState: Effect.fn("RunStore.senderState")(function* senderState(threadId: string, seq: number) {
      const rows = yield* sql<
        Pick<ThreadRow, "terminated_at" | "run_state" | "run_since" | "run_reason"> & {
          flow_id: string | null
          disposition: "pending" | "failed_delivery" | null
          settled_flow: string | null
          settled_state: "idle" | "failed"
          settled_reason: string
          settled_since: number
          took_entry: number
          finished: number
        }
      >`SELECT t.terminated_at, t.run_state, t.run_since, ${sql.literal(runReasonColumn)}, t.flow_id,
        CASE WHEN w.failed THEN 'failed_delivery' ELSE q.disposition END AS disposition,
        w.settled_flow, w.settled_state, w.settled_reason, w.settled_since, w.took_entry, w.finished
        FROM threads t LEFT JOIN waiting_senders w ON w.thread_id = t.id AND w.seq = ${seq}
        LEFT JOIN queue q ON q.seq = w.seq WHERE t.id = ${threadId}`
      const row = yield* requireThread(threadId, rows)
      return {
        terminated: row.terminated_at,
        status: toStatus(row),
        flowId: row.flow_id,
        disposition: row.disposition ?? undefined,
        settlement:
          row.settled_flow === null
            ? undefined
            : {
                flowId: row.settled_flow,
                status: { state: row.settled_state, reason: row.settled_reason, since: row.settled_since },
                tookEntry: row.took_entry === 1,
                finished: row.finished === 1,
              },
      }
    }, unyielding),
    releaseSender: Effect.fn("RunStore.releaseSender")(
      (seq: number, holder: string) => sql`DELETE FROM waiting_senders WHERE seq = ${seq} AND holder_id = ${holder}`,
      unyielding
    ),
    isQueued: (threadId: string, seq: number) =>
      Effect.map(queueDisposition(threadId, seq), (disposition) => disposition === "pending"),

    failedDeliveries: Effect.fn("RunStore.failedDeliveries")(
      (threadId: string) => sql<Pick<QueueRow, "kind" | "queued_at"> & { seq: string }>`
        SELECT CAST(seq AS TEXT) AS seq, kind, queued_at FROM queue WHERE thread_id = ${threadId} AND disposition = 'failed_delivery'
        ORDER BY queue.seq`,
      unyielding
    ),

    discardFailed: Effect.fn("RunStore.discardFailed")(
      function* discardFailed(threadId: string, seq: string) {
        const refusal = authorize(threadId, yield* selectRun(threadId), external)
        if (refusal) {
          return yield* refusal
        }
        const [removed] = yield* sql<Pick<QueueRow, "kind">>`
          DELETE FROM queue WHERE thread_id = ${threadId} AND seq = ${seq} AND disposition = 'failed_delivery'
          RETURNING kind`
        return removed?.kind
      },
      sql.withTransaction,
      unyielding
    ),

    nextQueued: Effect.fn("RunStore.nextQueued")(function* nextQueued(
      threadId: string,
      origin: { readonly flowId: string }
    ) {
      while (true) {
        const [row] = yield* queueHead(sql, threadId)
        if (!row) {
          return undefined
        }
        const entry = decodeQueued(row)
        if (entry) {
          return entry
        }
        const changed = yield* sql.withTransaction(
          Effect.gen(function* changed() {
            const [run] = yield* runRows(threadId)
            if (!run || run.flow_id !== origin.flowId) {
              return []
            }
            const marked =
              yield* sql`UPDATE queue SET disposition = 'failed_delivery' WHERE ${pendingIn(sql, threadId)} AND seq = ${row.seq} RETURNING seq`
            if (marked.length) {
              yield* sql`UPDATE waiting_senders SET failed = 1 WHERE seq = ${row.seq}`
              yield* wait.endDelivery(threadId, row.seq, failedDeliveryText(threadId))
            }
            return marked
          })
        )
        if (!changed.length) {
          return undefined
        }
      }
    }, unyielding),

    queueLength: Effect.fn("RunStore.queueLength")(
      (threadId: string) =>
        Effect.map(
          sql<{
            count: number
          }>`SELECT count(*) AS count FROM queue WHERE ${pendingIn(sql, threadId)}`,
          (rows) => rows[0]?.count ?? 0
        ),
      unyielding
    ),

    settle: Effect.fn("RunStore.settle")(
      function* settle(
        threadId: string,
        origin: { readonly flowId: string },
        outcome: { readonly state: "idle" | "failed"; readonly reason: string },
        options: {
          readonly continueIfQueued: boolean
          readonly direct?: DirectSettlement | undefined
          readonly tookEntry?: boolean
          readonly settleOnly?: boolean
          readonly atCap?: boolean
          readonly closing: string
        } & SessionFacts
      ) {
        const [row] = yield* runRows(threadId)
        if (row === undefined || row.flow_id !== origin.flowId || row.run_state !== "running") {
          return row?.terminated_at != null ? ("terminated" as const) : ("superseded" as const)
        }
        // The check and the release share one transaction, so work queued after the last drain either keeps this
        // run going or finds the thread released and starts the next one.
        if (options.continueIfQueued && row.terminated_at === null) {
          if ((options.atCap || !options.settleOnly) && (yield* hasPending(threadId))) {
            if (!options.atCap) {
              return "continue" as const
            }
            yield* settleWith(
              threadId,
              row,
              { type: "settle", state: "idle", reason: "max_total_steps" },
              options.closing,
              options.tookEntry,
              undefined,
              options
            )
            return "capped" as const
          }
        }
        yield* settleWith(
          threadId,
          row,
          { type: "settle", ...outcome },
          options.closing,
          options.tookEntry,
          options.direct,
          options
        )
        return "settled" as const
      },
      sql.withTransaction,
      unyielding
    ),

    recoverLost: (threadId?: string, delivered?: Woke) =>
      Effect.gen(function* recoverLost() {
        const candidates = heldRows<RunRow & { id: string }>(
          `id, ${runColumns}`,
          sql.and([running, ...(threadId === undefined ? [] : [sql`id = ${threadId}`])])
        )
        const ids = new Set<string | null>()
        for (const row of yield* candidates) {
          if (yield* lost(row)) {
            ids.add(row.flow_id)
          }
        }
        if (!ids.size) {
          return []
        }
        return yield* sql.withTransaction(
          Effect.gen(function* recoverLost() {
            const recovered = []
            for (const row of yield* candidates) {
              if (!ids.has(row.flow_id) || !(yield* lost(row))) {
                continue
              }
              yield* settleLost(row.id, row, true, delivered)
              recovered.push(row.id)
            }
            return recovered
          })
        )
      }).pipe(Effect.withSpan("RunStore.recoverLost"), unyielding),

    recoverThread: Effect.fn("RunStore.recoverThread")(
      function* recoverThread(threadId: string, force: boolean): Effect.fn.Return<Recovery, ThreadNotFound | SqlError> {
        const row = yield* requireThread(
          threadId,
          yield* heldRows<ThreadRow & RunRow>(
            `${threadColumns}, flow_id, revision, session_flow, session_id`,
            sql`id = ${threadId}`
          )
        )
        const thread = toThread(row)
        if (row.run_state !== "running") {
          return { kind: "atRest", thread }
        }
        const dead = yield* lost(row)
        if (!dead && row.pid !== null && !force) {
          return { kind: "alive", thread, pid: row.pid }
        }
        const status = yield* settleLost(threadId, row, dead)
        const settled = { ...thread, status }
        return row.pid === null
          ? { kind: "missingHolder", thread: settled }
          : { kind: "recovered", thread: settled, pid: row.pid }
      },
      sql.withTransaction,
      unyielding
    ),

    pruneHolders: Effect.fn("RunStore.pruneHolders")(function* pruneHolders() {
      const rows = yield* sql<HolderRow>`SELECT id AS holder_id, pid FROM holders WHERE ${unclaimed}`
      for (const row of rows) {
        if (yield* lost(row)) {
          yield* sql.withTransaction(
            Effect.gen(function* () {
              if (yield* lost(row)) {
                yield* removeUnclaimed(row)
              }
            })
          )
        }
      }
    }, unyielding),

    acquireHolder: Effect.fn("RunStore.acquireHolder")(
      (holder: Holder) =>
        Effect.acquireRelease(
          Effect.gen(function* acquireHolder() {
            yield* sql`INSERT INTO holders ${sql.insert({ ...holder })}`
            if (holder.pid === processId) {
              localHolders.add(holder.id)
            }
          }),
          () =>
            Effect.gen(function* acquireHolder() {
              yield* Effect.ignore(
                sql.withTransaction(
                  Effect.andThen(holdScripted(holder.id), sql`DELETE FROM holders WHERE id = ${holder.id}`)
                )
              )
              if (holder.pid === processId) {
                localHolders.delete(holder.id)
              }
            })
        ),
      unyielding
    ),

    holderOf: Effect.fn("RunStore.holderOf")(function* holderOf(threadId: string) {
      const [holder] = yield* sql<Holder>`SELECT h.id, h.pid FROM threads t JOIN holders h ON h.id = t.holder_id
        WHERE t.id = ${threadId} AND ${running}`
      return holder ?? null
    }, unyielding),

    notifyParent: toParent.notifyParent,
    owned: Effect.fn("RunStore.owned")(
      (holderId: string) =>
        Effect.map(
          sql<{ id: string; flow_id: string }>`
            SELECT id, flow_id FROM threads WHERE ${running} AND holder_id = ${holderId}`,
          (rows) => new Map(rows.map((row) => [row.id, row.flow_id]))
        ),
      unyielding
    ),
  }
}

export class RunStore extends Context.Service<RunStore, ReturnType<typeof makeRunStore>>()("spindle/RunStore") {}
