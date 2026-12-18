import type { AttachmentRef, Message, ThreadStatus, ToolResult } from "@standardagents/spec"
import { Context, Effect, Predicate } from "effect"
import { BeginTransaction } from "effect/sql/SqlClient"
import type { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { processAlive, processId } from "#platform"
import { crossedEntry, crossedResult } from "#runtime/execution/crossing-files.ts"
import type { MessageCrossing } from "#runtime/execution/crossing-files.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { CLOSING, transition } from "#runtime/execution/run-status.ts"
import { projectAttachment, refusedResult } from "#runtime/execution/tools.ts"
import { classify, classifiedOf } from "#runtime/store/classified.ts"
import {
  authorize,
  crossingThreads,
  fullSetOf,
  hasPending,
  identitiesAt,
  nowMicros,
  pastDeadline,
  pendingIn,
  queueHead,
  refuseHeld,
  requireThread,
  runColumns,
  unyielding,
} from "#runtime/store/database.ts"
import type { Database, Deadline, RunRow } from "#runtime/store/database.ts"
import { effectRows, releaseEffects } from "#runtime/store/effects.ts"
import { endSettled } from "#runtime/store/env-requests.ts"
import { pendingFiles } from "#runtime/store/FileStore.ts"
import type { PendingFile } from "#runtime/store/FileStore.ts"
import {
  holdScripted,
  leasedElsewhere,
  localHolders,
  refuseLease,
  refuseServe,
  releaseHolder,
  Serving,
  writeLease,
} from "#runtime/store/lease.ts"
import { external, FileRefused, FlowEnded, HandleExpired, originFlow, QueueEntryGone } from "#runtime/store/model.ts"
import type {
  Claim,
  ClientMessage,
  Holder,
  HumanSend,
  QueueEntry,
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
import { cascade, claiming, claims, treeQueries } from "#runtime/store/trees.ts"
import { upward } from "#runtime/store/upward.ts"
import { failedDeliveryText, waits } from "#runtime/store/waits.ts"

interface DirectSettlement {
  readonly watermark: number
  readonly wakeSenders: boolean
}

type Recovery =
  | { readonly kind: "atRest"; readonly thread: Thread }
  | { readonly kind: "missingHolder"; readonly thread: Thread }
  | { readonly kind: "alive" | "recovered"; readonly thread: Thread; readonly pid: number }

// Client API section 15 item 2: the outcome of a run that a stop names.
const STOPPED = { type: "settle", state: "idle", reason: "aborted_by_user" } as const

export type SessionAction = "session_stop" | "session_fail" | "state_stop_session" | "max_session_turns"
const sessionActions = new Set<string>(["session_stop", "session_fail", "state_stop_session", "max_session_turns"])
const failures = new Set<string>(["step_error", "fatal_error", "execution_lost"])

// Rule 5: what a close reports to the parent.
const outcomeOf = (cause: string) => {
  if (cause === "max_session_turns") {
    return "limit" as const
  }
  if (cause === "session_stop" || cause === "state_stop_session") {
    return "success" as const
  }
  return "failure" as const
}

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
  secrets: ReadonlySet<string>,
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

// A settlement's release of its run, which returns what it decided for the session and the start. A terminated thread
// never runs again, so it keeps its stop_flow, and its execution that settles after the cascade reads the stop there.
const release = (sql: SqlClient, threadId: string, row: RunRow, status: ThreadStatus, facts: SessionFacts) => {
  const tookPart = row.flow_id !== null && row.session_flow === row.flow_id
  const session = disposition({ tookPart, reason: status.reason ?? "", sessionAction: facts.sessionAction })
  // M4-4 fix round 1, F9: one failed start notifies once, so a retry that fails again before an admission does not.
  const failedStart =
    facts.startFailed === true && !tookPart && status.state === "failed" && row.start_failed_at === null
  let writes = sql.literal("session_due = session_due")
  if (session.kind === "close") {
    writes = sql`session_id = NULL, session_due = NULL, session_turns = 0`
  } else if (session.kind === "pause") {
    writes = sql`session_due = ${facts.due ?? null}`
  }
  return Effect.as(
    sql`UPDATE threads SET run_state = ${status.state}, run_reason = ${stored(status.reason ?? null)}, ${writes},
      start_failed_at = ${failedStart ? status.since : sql.literal("start_failed_at")},
      run_since = ${status.since}, holder_id = NULL, flow_id = NULL,
      stop_flow = CASE WHEN terminated_at IS NULL THEN NULL ELSE stop_flow END WHERE id = ${threadId}`,
    { session, failedStart, sessionId: row.session_id } satisfies Released,
  )
}

// Reads that a crossing makes: the read gate of a relayed handle.
const crossingReads = ({ sql, threadRows, selectRun, fence }: Database) => {
  // Design note rule C14 and review finding 7: a read through a handle checks its origin and every link of its chain in
  // the store, so a source flow that another process recovered ends the handle. A terminated target stays readable.
  const held = (threadId: string, origin: WriteOrigin) =>
    Effect.gen(function* () {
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
      function* (threadId: string, origin: WriteOrigin) {
        const run = yield* held(threadId, origin)
        // Rule C41: the gate reads the identity of every thread of the crossing, which gives the call's declarations.
        const identities = yield* identitiesAt(
          sql,
          crossingThreads(threadId, (origin.kind === "handle" && origin.chain) || []),
        )
        return { agentId: run.agent_id, terminated: run.terminated_at, identities }
      },
      sql.withTransaction,
      Effect.provideService(BeginTransaction, "BEGIN"),
      unyielding,
    ),

    // Design note rule C44: the liveness target code reads after its read, the gate's check without the identities.
    live: Effect.fn("RunStore.live")(
      (threadId: string, origin: WriteOrigin) => Effect.asVoid(held(threadId, origin)),
      sql.withTransaction,
      Effect.provideService(BeginTransaction, "BEGIN"),
      unyielding,
    ),

    // Design note rule C36: a crossing's identifier, refused with the full set before a synchronous member resolves it.
    refuseHeld: Effect.fn("RunStore.refuseHeld")(
      (origin: WriteOrigin, ...data: readonly unknown[]) => refuseHeld(sql, origin, Effect.succeed(data)),
      sql.withTransaction,
      Effect.provideService(BeginTransaction, "BEGIN"),
      unyielding,
    ),

    // Design note rule C38: before a relayed message write runs a target hook, it checks against the store what the fence of
    // its own commit checks. Rule C36: it returns the full set of the crossing, read in the same snapshot.
    precheck: Effect.fn("RunStore.precheck")(
      function* (threadId: string, origin: WriteOrigin, operation?: "insert") {
        const refusal = yield* fence(threadId, yield* selectRun(threadId), origin, operation)
        if (refusal) {
          return yield* refusal
        }
        return (yield* fullSetOf(sql, origin)) ?? new Set<string>()
      },
      sql.withTransaction,
      Effect.provideService(BeginTransaction, "BEGIN"),
      unyielding,
    ),

    // Design note rules C36 and C43: the full set of a crossing, read where a value is stored or returned.
    fullSet: Effect.fn("RunStore.fullSet")(
      function* (origin: WriteOrigin) {
        return (yield* fullSetOf(sql, origin)) ?? new Set<string>()
      },
      sql.withTransaction,
      Effect.provideService(BeginTransaction, "BEGIN"),
      unyielding,
    ),

    // Design note rule C37: a direct run's result crosses back to its writer's thread. Its text is redacted with the full set,
    // and its references are copied. Fix round 1, S1: the return belongs to its producing flow, so the one transaction that
    // publishes it requires, first and again last, that the flow still holds the run and every link of the chain holds,
    // with or without attachments. Fix round 2, T9: a writable receiver is required only once there is a file to copy,
    // before the first copy and again last.
    returnResult: Effect.fn("RunStore.returnResult")(
      function* (result: ToolResult, source: string, receiver: string, origin: WriteOrigin, flowId: string) {
        let copies = false
        const producer: WriteOrigin = origin.kind === "handle" ? { ...origin, flowId } : { kind: "flow", flowId }
        const writable = Effect.gen(function* () {
          return yield* fence(receiver, yield* selectRun(receiver), origin)
        })
        const refusal = Effect.gen(function* () {
          const blocked = yield* fence(source, yield* selectRun(source), producer)
          return blocked ?? (copies ? yield* writable : undefined)
        })
        const receive = Effect.gen(function* () {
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
      unyielding,
    ),
  }
}

// What a queue row stores: the entry and the new files of a message.
export interface Admitted {
  readonly entry: QueueEntry
  readonly files: readonly PendingFile[]
  // Rule 50: the attachments of a message that crosses from another thread, copied in the admission's transaction.
  readonly crossing?: MessageCrossing | undefined
  // Fix rule F2: the writer's live set, with which the store checks and redacts each reference it keeps.
  readonly redact: (text: string) => string
}

// Rule 23: a message entry with the content and references its files' write kept, whichever roles the entry may hold.
const withStored = <E extends { readonly message: ClientMessage }>(
  entry: E,
  content: string,
  attachments: AttachmentRef[] | null,
): E => {
  const { attachments: _, ...message } = entry.message
  return { ...entry, message: { ...message, content, ...(attachments && { attachments }) } }
}

// The claim of a run and the admission of a queue entry, which runs a caller's policy inside its transaction.
const admissions = (db: Database) => {
  const { sql, selectRun, fence, enqueue, bounded } = db
  const writeFiles = pendingFiles(db)
  const claimRun = claiming(sql)
  const persistQueuedAttachments = Effect.fnUntraced(function* (
    threadId: string,
    entry: QueueEntry,
    files: readonly PendingFile[],
    redact: (value: string) => string,
  ) {
    if (entry.kind !== "message" || !entry.message.attachments?.length) {
      return entry
    }
    const listed = entry.message.attachments.filter(isAttachmentRef)
    const kept = yield* writeFiles(threadId, { content: entry.message.content, attachments: listed }, files, {
      redact,
    })
    // Fix round 1, finding 1 (client API section 12): a client send that would lose an attachment is not accepted.
    if (entry.messageId !== undefined && (kept.attachments?.length ?? 0) < entry.message.attachments.length) {
      return yield* new FileRefused({
        path: "/attachments",
        reason: "held a file whose path the thread classifies",
      })
    }
    return withStored(entry, kept.content ?? "", kept.attachments)
  })
  const updateRootHold = Effect.fnUntraced(function* (threadId: string, human: HumanSend | undefined, seq: number) {
    if (human === "clearHold") {
      return yield* sql<{ id: string }>`UPDATE threads SET work_held = 0
        WHERE id = (SELECT root_id FROM threads WHERE id = ${threadId}) RETURNING id`
    }
    if (human) {
      let settings: string
      if (typeof human.settings === "function") {
        const secrets = new Set(human.secrets)
        for (const value of yield* classifiedOf(sql, threadId)) {
          secrets.add(value)
        }
        const [rootRow] = yield* sql<{ root_id: string }>`SELECT root_id FROM threads WHERE id = ${threadId}`
        const ids = rootRow && rootRow.root_id !== threadId ? [threadId, rootRow.root_id] : [threadId]
        const identities = human.declared ? yield* identitiesAt(sql, ids) : undefined
        for (const id of ids) {
          const identity = identities?.get(id)
          const declared = identity && human.declared ? human.declared(identity) : undefined
          for (const value of declared?.values ?? []) {
            secrets.add(value)
          }
          for (const value of yield* classifiedAt(sql, id, {
            values: new Set(),
            names: declared?.names ?? new Set(),
          })) {
            secrets.add(value)
          }
        }
        settings = human.settings(secrets)
      } else {
        settings = human.settings
      }
      return yield* sql<{ id: string }>`UPDATE threads SET work_held = 0, settings_json = ${settings},
        settings_seq = ${seq}, script_holder = ${human.scriptHolder}
        WHERE id = (SELECT root_id FROM threads WHERE id = ${threadId}) RETURNING id`
    }
    return [] as readonly { readonly id: string }[]
  })
  // Design note rule C9 and review finding 1: an entry may be a policy, which runs here, after the fence and with no
  // yield before the commit, so the row stores what the policy decides with the live values it reads at that moment.
  const admitted = Effect.fn("RunStore.admit")(function* <E = never, L = never>(
    threadId: string,
    admission: QueueEntry | ((full?: ReadonlySet<string>) => Effect.Effect<Admitted, E>),
    // Undefined admits the entry without starting the thread. A sender that waits for delivery always claims.
    claim: Claim | undefined,
    origin: WriteOrigin,
    waitForDelivery = false,
    given: readonly PendingFile[] = [],
    wake = false,
    // Server rule 23: a human send stores its settings on its tree's root and clears the tree's hold.
    human?: HumanSend,
    // Server rule 20 and fix round 1, finding 2: a client send's request deadline, which no commit passes.
    deadline?: Deadline<L>,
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
        : { entry: admission, files: given, redact: (value: string) => value }
    const { entry, files, redact } = yield* crossedEntry(sql, policy, threadId)
    // Rule 23: the new files of a queued message commit with its queue row, which holds only their references.
    const admitted = yield* persistQueuedAttachments(threadId, entry, files, redact)
    const now = yield* nowMicros
    // Server rule 22: an admission whose origin is no flow of the target wakes it. A flow origin that passed the fence
    // holds the target, so only a flow's own admission leaves the entry for the next trigger.
    const queued = yield* enqueue(threadId, admitted, wake || originFlow(origin) === null, now)
    // The sequence is assigned under the writer lock in this transaction, so it is above every stored one (rule C3).
    const [root] = yield* updateRootHold(threadId, human, queued.seq)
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
    if (deadline !== undefined && (yield* pastDeadline(deadline))) {
      return yield* Effect.fail(deadline.late())
    }
    return { queued, claimed, root: root?.id }
  }, sql.withTransaction)
  // Rule 20: the deadline also bounds the wait for the write lock.
  const admit = <E = never, L = never>(...args: Parameters<typeof admitted<E, L>>) =>
    unyielding(bounded(args[8])(admitted(...args)))
  return { claimRun, admit }
}

export const makeRunStore = (db: Database) => {
  const { sql, selectRun, runRows, openCalls, deliveryCursor, fence, takePart, bounded } = db
  const { claimRun, admit } = admissions(db)
  const writeRefs = pendingFiles(db)
  const toParent = upward(db)
  const wait = waits(sql)
  const project = projected(sql)
  const queueDisposition = Effect.fn("RunStore.queueDisposition")(function* (threadId: string, seq: number) {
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
    redact: (text: string) => string,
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
          }),
        )
      : Effect.succeed(message)
  // Ownership decision 4 and review R9: a wait's answer repairs its call with the text the parent's own classification
  // leaves, as a normal insert redacts with the parent's live set. A settlement without a run reads the thread's rows,
  // classified with the names the parent declared secret when it inserted the wait (recheck blocker 1).
  const repaired = (threadId: string, flowId: string, seq: number, callId: string, cascading: boolean) =>
    Effect.gen(function* () {
      const repair = yield* wait.repair(flowId, seq, callId, cascading)
      if (Predicate.isNullish(repair?.content)) {
        return repair
      }
      const secrets = yield* classifiedAt(sql, threadId, { values: new Set(), names: repair.secretNames })
      // M3b-4: what the tree's admissions sealed, a value rotated away since included, as effects.ts's knownAt reads it.
      for (const value of yield* classifiedOf(sql, threadId)) {
        secrets.add(value).add(stored(value))
      }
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
  const closeCalls = (threadId: string, flowId: string | null, closing: string, now: number, cascading: boolean) =>
    Effect.gen(function* () {
      const callers = yield* sql<Pick<MessageRow, "tool_calls" | "parent_id" | "prompt" | "depth"> & { seq: number }>`
          SELECT seq, depth, tool_calls, CAST(parent_id AS BLOB) AS parent_id, CAST(coalesce(result_prompt, prompt) AS BLOB) AS prompt FROM messages
          WHERE thread_id = ${threadId} AND flow_id = ${flowId} AND tool_calls IS NOT NULL
          ORDER BY seq`
      for (const caller of callers) {
        for (const call of yield* openCalls(caller)) {
          // Review R9: only the cascade's own settlement closes with the terminated text.
          const repair = flowId === null ? undefined : yield* repaired(threadId, flowId, caller.seq, call.id, cascading)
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
              { attachments: repair?.attachments ? JSON.stringify(repair.attachments) : null, metadata: "{}" },
            ),
          })}`
        }
      }
    })

  // Client API design note rule 25: whether a committed stop names the settling flow.
  const stopNamed = (threadId: string, flowId: string | null) =>
    flowId === null
      ? Effect.succeed(false)
      : Effect.map(
          sql<{ stop_flow: string | null }>`SELECT stop_flow FROM threads WHERE id = ${threadId}`,
          ([row]) => row?.stop_flow === flowId,
        )

  // Rule 39: every settlement path runs this, so a delivery commits in the settlement that decides it. Client API design
  // note rule 25: a stop that names the flow is read first and decides the effective outcome, idle with aborted_by_user,
  // whatever the run proposed. The session's disposition, the repair, and the receipts all follow from that outcome.
  const settleWith = (
    threadId: string,
    row: RunRow,
    proposed: Parameters<typeof transition>[1],
    closing: string,
    tookEntry = false,
    proposedDirect?: DirectSettlement,
    proposedFacts: SessionFacts = {},
  ) =>
    Effect.gen(function* () {
      const stopped = yield* stopNamed(threadId, row.flow_id)
      const event = stopped ? STOPPED : proposed
      const facts = stopped
        ? { ...proposedFacts, sessionAction: undefined, startFailed: false, due: null }
        : proposedFacts
      // A stopped direct run is repaired as any aborted run, and with no restart every waiting sender gets its receipt.
      const direct = stopped ? undefined : proposedDirect
      const now = yield* nowMicros
      if (!direct) {
        // A stopped run's open calls were aborted, whichever path settles it. Review R9: a cascade's unanswered waits
        // still say their child was terminated.
        yield* closeCalls(
          threadId,
          row.flow_id,
          stopped ? CLOSING.aborted : closing,
          now,
          closing === CLOSING.terminated,
        )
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

  // What a flow that no longer holds its thread reports. Client API design note rule 25: a cascade that settled a
  // stopped flow stored aborted_by_user, so the flow reports the stop.
  const endedAs = (threadId: string, flowId: string, terminated: boolean) =>
    terminated
      ? Effect.map(stopNamed(threadId, flowId), (stopped) => (stopped ? ("stopped" as const) : ("terminated" as const)))
      : Effect.succeed("superseded" as const)

  interface HolderRow {
    holder_id: string | null
    pid: number | null
  }
  const running = sql`run_state = 'running'`
  const heldRows = <A extends object>(columns: string, where: ReturnType<typeof sql.and>) => sql<A & HolderRow>`
    SELECT t.*, h.pid FROM (SELECT ${sql.literal(columns)}, holder_id FROM threads WHERE ${where}) t
    LEFT JOIN holders h ON h.id = t.holder_id`
  const lost = ({ pid, holder_id }: HolderRow) =>
    pid === null || pid <= 0 || (pid === processId && (holder_id === null || !localHolders.has(holder_id)))
      ? Effect.succeed(true)
      : Effect.map(processAlive(pid), (alive) => !alive)

  const unclaimed = sql`NOT EXISTS (SELECT 1 FROM threads WHERE ${running} AND holder_id = holders.id)`
  const removeUnclaimed = (row: HolderRow) =>
    Effect.andThen(
      holdScripted(sql, row.holder_id),
      sql`DELETE FROM holders WHERE id = ${row.holder_id} AND pid = ${row.pid} AND ${unclaimed}`,
    ).pipe(
      // A constraint can keep the row. Recovery must still release the thread, and the poll can retry deletion.
      Effect.catchIf(
        (error) => error.reason._tag === "ConstraintError",
        () => Effect.void,
      ),
    )

  const settleLost = (threadId: string, row: RunRow & HolderRow, dead: boolean, delivered?: Woke) =>
    Effect.gen(function* () {
      const status = yield* settleWith(threadId, row, { type: "lose" }, CLOSING.lost, false, undefined, { delivered })
      if (dead && row.holder_id !== null) {
        yield* removeUnclaimed(row)
      }
      return status
    })

  return {
    terminate: cascade(db, (threadId, row) =>
      settleWith(threadId, row, { type: "settle", state: "idle", reason: "aborted" }, CLOSING.terminated),
    ),

    admit,

    ...claims(db, claimRun),
    ...treeQueries(db),

    ...crossingReads(db),

    ...effectRows(db, claimRun),

    // Ownership decision 7: after_thread_created ran for the child under this flow.
    markInitialized: Effect.fn("RunStore.markInitialized")(
      function* (threadId: string, origin: WriteOrigin) {
        const refusal = yield* fence(threadId, yield* selectRun(threadId), origin)
        if (refusal) {
          return yield* refusal
        }
        yield* sql`UPDATE threads SET initialized_at = ${yield* nowMicros} WHERE id = ${threadId}`
      },
      sql.withTransaction,
      unyielding,
    ),

    consumeQueued: Effect.fn("RunStore.consumeQueued")(
      function* (threadId: string, seq: number, origin: { readonly flowId: string }) {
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
      unyielding,
    ),

    advanceDelivery: Effect.fn("RunStore.advanceDelivery")(
      function* (threadId: string, flowId: string, side: "a" | "b", seq: number) {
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
      unyielding,
    ),

    completeTurn: Effect.fn("RunStore.completeTurn")(function* (threadId: string, flowId: string, needBoundary = true) {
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
    // A flow that found its thread displaced, by the FlowEnded that a write refused it with.
    endedAs: Effect.fn("RunStore.endedAs")(function* (threadId: string, flowId: string, why: FlowEnded["why"]) {
      return yield* endedAs(threadId, flowId, why === "terminated")
    }, unyielding),
    senderState: Effect.fn("RunStore.senderState")(function* (threadId: string, seq: number) {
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
      unyielding,
    ),
    isQueued: (threadId: string, seq: number) =>
      Effect.map(queueDisposition(threadId, seq), (state) => state === "pending"),

    failedDeliveries: Effect.fn("RunStore.failedDeliveries")(
      (threadId: string) => sql<Pick<QueueRow, "kind" | "queued_at"> & { seq: string }>`
        SELECT CAST(seq AS TEXT) AS seq, kind, queued_at FROM queue WHERE thread_id = ${threadId} AND disposition = 'failed_delivery'
        ORDER BY queue.seq`,
      unyielding,
    ),

    discardFailed: Effect.fn("RunStore.discardFailed")(
      function* (threadId: string, seq: string) {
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
      unyielding,
    ),

    nextQueued: Effect.fn("RunStore.nextQueued")(function* (threadId: string, origin: { readonly flowId: string }) {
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
          Effect.gen(function* () {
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
          }),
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
          (rows) => rows[0]?.count ?? 0,
        ),
      unyielding,
    ),

    settle: Effect.fn("RunStore.settle")(
      function* (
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
          readonly classified?: ReadonlySet<string> | undefined
        } & SessionFacts,
      ) {
        if (options.classified !== undefined && options.classified.size > 0) {
          yield* classify(sql, threadId, options.classified)
        }
        const [row] = yield* runRows(threadId)
        if (row === undefined || row.flow_id !== origin.flowId || row.run_state !== "running") {
          return yield* endedAs(threadId, origin.flowId, Predicate.isNotNullish(row?.terminated_at))
        }
        // Client API design note rule 25: a stopped flow never continues, and its queued work stays pending.
        const stopped = yield* stopNamed(threadId, row.flow_id)
        // The check and the release share one transaction, so work queued after the last drain either keeps this
        // run going or finds the thread released and starts the next one.
        if (
          !stopped &&
          options.continueIfQueued &&
          row.terminated_at === null &&
          (options.atCap || !options.settleOnly) &&
          (yield* hasPending(sql, threadId))
        ) {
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
            options,
          )
          return "capped" as const
        }
        yield* settleWith(
          threadId,
          row,
          { type: "settle", ...outcome },
          options.closing,
          options.tookEntry,
          options.direct,
          options,
        )
        return stopped ? ("stopped" as const) : ("settled" as const)
      },
      sql.withTransaction,
      unyielding,
    ),

    // Fix round 1, finding 2: a client send's recovery waits for the write lock no longer than its request's deadline.
    recoverLost: <L = never>(threadId?: string, delivered?: Woke, deadline?: Deadline<L>) =>
      Effect.gen(function* () {
        const candidates = heldRows<RunRow & { id: string }>(
          `id, ${runColumns}`,
          sql.and([running, ...(threadId === undefined ? [] : [sql`id = ${threadId}`])]),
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
          Effect.gen(function* () {
            // Client API design note rule 2: no repair commits while another process holds a live lease.
            if (yield* leasedElsewhere(sql, localHolders)) {
              return []
            }
            const recovered = []
            for (const row of yield* candidates) {
              if (!ids.has(row.flow_id) || !(yield* lost(row))) {
                continue
              }
              yield* settleLost(row.id, row, true, delivered)
              recovered.push(row.id)
            }
            return recovered
          }),
        )
      }).pipe(Effect.withSpan("RunStore.recoverLost"), bounded(deadline), unyielding),

    // Client API design note rule 25: one transaction reads the run. With none in flight it writes nothing and returns
    // null. Otherwise it names the run's flow in stop_flow, guarded on that flow still running, and returns the flow.
    // Server rule 20: the deadline bounds the wait for the write lock, and no commit passes it.
    stop: <L>(threadId: string, deadline: Deadline<L>) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{
          run_state: string
          flow_id: string | null
        }>`SELECT run_state, flow_id FROM threads WHERE id = ${threadId}`
        if (row?.run_state !== "running" || row.flow_id === null) {
          return null
        }
        yield* sql`UPDATE threads SET stop_flow = ${row.flow_id}
          WHERE id = ${threadId} AND run_state = 'running' AND flow_id = ${row.flow_id}`
        if (yield* pastDeadline(deadline)) {
          return yield* Effect.fail(deadline.late())
        }
        return row.flow_id
      }).pipe(sql.withTransaction, Effect.withSpan("RunStore.stop"), bounded(deadline), unyielding),

    recoverThread: Effect.fn("RunStore.recoverThread")(
      function* (threadId: string, force: boolean): Effect.fn.Return<Recovery, ThreadNotFound | SqlError> {
        const row = yield* requireThread(
          threadId,
          yield* heldRows<ThreadRow & RunRow>(
            `${threadColumns}, flow_id, revision, session_flow, session_id`,
            sql`id = ${threadId}`,
          ),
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
      unyielding,
    ),

    pruneHolders: Effect.fn("RunStore.pruneHolders")(function* () {
      const rows = yield* sql<HolderRow>`SELECT id AS holder_id, pid FROM holders WHERE ${unclaimed}`
      for (const row of rows) {
        if (yield* lost(row)) {
          yield* sql.withTransaction(
            Effect.gen(function* () {
              if (yield* lost(row)) {
                yield* removeUnclaimed(row)
              }
            }),
          )
        }
      }
    }, unyielding),

    // Client API design note rule 1: a holder is written only in a transaction that finds no live lease of another
    // process. Under serve with Serving, that transaction also finds no live holder of another process and takes the lease.
    acquireHolder: Effect.fn("RunStore.acquireHolder")(
      (holder: Holder, shouldRelease?: () => boolean) =>
        Effect.flatMap(Serving, (serving) =>
          Effect.acquireRelease(
            Effect.gen(function* () {
              yield* sql.withTransaction(
                Effect.gen(function* () {
                  yield* serving ? refuseServe(sql) : refuseLease(sql, localHolders)
                  yield* sql`INSERT INTO holders ${sql.insert({ ...holder })}`
                  if (serving) {
                    yield* writeLease(sql, holder)
                  }
                }),
              )
              if (holder.pid === processId) {
                localHolders.add(holder.id)
              }
            }),
            () => ((shouldRelease?.() ?? true) ? releaseHolder(sql, holder) : Effect.void),
          ),
        ),
      unyielding,
    ),

    hasHolder: (id: string) =>
      unyielding(Effect.map(sql`SELECT 1 FROM holders WHERE id = ${id}`, (rows) => rows.length !== 0)),

    holderOf: Effect.fn("RunStore.holderOf")(function* (threadId: string) {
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
          (rows) => new Map(rows.map((row) => [row.id, row.flow_id])),
        ),
      unyielding,
    ),
  }
}

export class RunStore extends Context.Service<RunStore, ReturnType<typeof makeRunStore>>()("spindle/RunStore") {}

/** @internal */
export type { DirectSettlement }
