import type { ScheduledEffect } from "@standardagents/spec"
import { Effect } from "effect"
import { BeginTransaction } from "effect/sql/SqlClient"
import type { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { SecretInArguments } from "#runtime/execution/admission.ts"
import { holdsSecret, mapStrings, redactor } from "#runtime/execution/redact.ts"
import { classifiedOf, classify } from "#runtime/store/classified.ts"
import { fullSetOf, nowMicros, pendingIn, resting, unyielding } from "#runtime/store/database.ts"
import type { Database, RunRow } from "#runtime/store/database.ts"
import { InvalidArguments } from "#runtime/store/model.ts"
import type { Claim, Claimed, WriteOrigin } from "#runtime/store/model.ts"
import { classifiedAt } from "#runtime/store/SubagentStore.ts"
import type { ChildSecrets } from "#runtime/store/SubagentStore.ts"

// Rule 36 and defect 14: what a schedule stores, the name as the caller wrote it, the qualified target that name
// resolved to, and the snapshot of the arguments that the target's schema accepted.
export interface NewEffect {
  readonly name: string
  readonly target: string
  readonly args: Record<string, unknown>
  readonly delay: number
}

// A row a run claimed, which the run attempts once.
export interface ClaimedEffect {
  readonly id: string
  readonly target: string
  readonly args: string
}

interface EffectRow {
  readonly id: string
  readonly name: string
  readonly args: string
  readonly scheduled_at: number
  readonly created_at: number
}

type ClaimRun = (
  threadId: string,
  row: RunRow,
  claim: Claim,
  now: number,
  start: "effect"
) => Effect.Effect<Claimed, SqlError>

// M4-4 fix round 1, F9: the claims a row may have before a run gives it a receipt. Each claim counts, whatever ended its
// run first, so an initializer that always fails, or a handler that always kills its process, stops replaying.
const ATTEMPTS = 5

// Fix round 2, F7 and F8: everything classified for a thread's effects when the caller's transaction reads it, the
// caller's live set with the thread's classified rows, a crossing's full set, and what its tree's admissions sealed.
const knownAt = (sql: SqlClient, threadId: string, secrets: ChildSecrets, origin?: WriteOrigin) =>
  Effect.gen(function* knownAt() {
    const known = yield* classifiedAt(sql, threadId, secrets)
    const full = origin && (yield* fullSetOf(sql, origin))
    for (const value of [...(full ?? []), ...(yield* classifiedOf(sql, threadId))]) {
      known.add(value)
    }
    return known
  })

const noSecrets: ChildSecrets = { values: new Set(), names: new Set() }

// Rule 38 and defect 14: a settlement returns the rows its flow claimed and did not consume, so each runs again. F9: a row
// that used its last attempt is deleted instead, with a warning. Fix round 2, F8 and F9: the warning is redacted with the
// run's live set, when a run settles, and everything its thread and tree classify, and it is logged once the settlement
// commits. Fix round 3, F4: the client's afterCommit drops it with a savepoint that rolls back.
export const releaseEffects = (sql: SqlClient, threadId: string, flowId: string, secrets = noSecrets) =>
  Effect.gen(function* releaseEffects() {
    const spent = yield* sql<{ target: string }>`DELETE FROM effects
      WHERE thread_id = ${threadId} AND flow_id = ${flowId} AND attempts >= ${ATTEMPTS} RETURNING target`
    if (spent.length > 0) {
      const redact = redactor(yield* knownAt(sql, threadId, secrets))
      for (const { target } of spent) {
        yield* sql.afterCommit(Effect.logWarning(redact(`Effect ${target} was given up after ${ATTEMPTS} attempts.`)))
      }
    }
    yield* sql`UPDATE effects SET flow_id = NULL WHERE thread_id = ${threadId} AND flow_id = ${flowId}`
  })

const tooLate = "scheduleEffect takes a delay that ends before the latest time Spindle can store"

// Rule 36: the row is fenced on the caller's origin. Fix round 1, F7 and F8: its name, target and arguments are checked
// at commit against everything known then, so a value another handle classified after this one's set was made is
// refused too.
const admission = ({ sql, selectRun, fence }: Database) =>
  Effect.fn("RunStore.scheduleEffect")(
    function* admission(threadId: string, effect: NewEffect, origin: WriteOrigin, secrets: ChildSecrets) {
      const row = yield* selectRun(threadId)
      const refusal = yield* fence(threadId, row, origin)
      if (refusal) {
        return yield* refusal
      }
      const known = yield* knownAt(sql, threadId, secrets, origin)
      if (holdsSecret(known, effect.args, effect.name, effect.target)) {
        return yield* new SecretInArguments()
      }
      const id = crypto.randomUUID()
      const now = yield* nowMicros
      // Fix round 3, F3: a time SQLite cannot return as a safe integer would make the thread's schedule unreadable.
      const scheduledAt = now + Math.round(effect.delay * 1000)
      if (!Number.isSafeInteger(scheduledAt)) {
        return yield* new InvalidArguments({ message: tooLate })
      }
      yield* sql`INSERT INTO effects ${sql.insert({
        id,
        thread_id: threadId,
        name: effect.name,
        target: effect.target,
        args: JSON.stringify(effect.args),
        scheduled_at: scheduledAt,
        created_at: now,
      })}`
      // Fix round 3, F1: as an admission does, the caller's set joins the tree's sealed classifications in this
      // transaction, so the effect's run redacts what only the scheduling caller knew.
      yield* classify(sql, threadId, (yield* fullSetOf(sql, origin)) ?? secrets.values)
      const late = yield* fence(threadId, row, origin)
      if (late) {
        return yield* late
      }
      return id
    },
    sql.withTransaction,
    unyielding
  )

// Rule 39: inspection and cancellation of a thread's unclaimed rows.
const inspection = ({ sql, selectRun, fence }: Database) => ({
  // Fix round 2, F8: as rule 13 projects a message, a record is redacted with everything the reader knows when it reads,
  // so a name or an argument classified after the row was stored is not returned. The row keeps what it stored.
  scheduledEffects: Effect.fn("RunStore.scheduledEffects")(
    function* scheduledEffects(threadId: string, name: string | undefined, origin: WriteOrigin, secrets: ChildSecrets) {
      const rows = yield* sql<EffectRow>`SELECT id, name, args, scheduled_at, created_at FROM effects
        WHERE thread_id = ${threadId} AND flow_id IS NULL ${name === undefined ? sql.literal("") : sql`AND name = ${name}`}
        ORDER BY scheduled_at, created_at`
      const redact = redactor(yield* knownAt(sql, threadId, secrets, origin))
      return rows.map((row): ScheduledEffect => ({
        id: row.id,
        name: redact(row.name),
        args: mapStrings(JSON.parse(row.args), redact, redact),
        scheduledAt: row.scheduled_at,
        createdAt: row.created_at,
      }))
    },
    sql.withTransaction,
    Effect.provideService(BeginTransaction, "BEGIN"),
    unyielding
  ),

  // A claimed row is no longer the caller's to remove, so the answer is false once its run has started.
  removeScheduledEffect: Effect.fn("RunStore.removeScheduledEffect")(
    function* removeScheduledEffect(threadId: string, id: string, origin: WriteOrigin) {
      const refusal = yield* fence(threadId, yield* selectRun(threadId), origin)
      if (refusal) {
        return yield* refusal
      }
      const removed = yield* sql`DELETE FROM effects
        WHERE id = ${id} AND thread_id = ${threadId} AND flow_id IS NULL RETURNING id`
      return removed.length > 0
    },
    sql.withTransaction,
    unyielding
  ),
})

// Rule 37: the scan and the claim of due rows, and the receipt of rule 38.
const claims = ({ sql, runRows }: Database, claimRun: ClaimRun) => ({
  // The threads with a due effect that a scan may claim, in the tree that holds threadId, or with null in the whole file.
  // Fix round 1, F12: both start from the partial due index, and a tree's scan compares each candidate's stored root, so
  // a poll costs what is due, never the size of the tree.
  dueEffects: Effect.fn("RunStore.dueEffects")(function* dueEffects(threadId: string | null, holder?: string) {
    const due = sql`SELECT thread_id FROM effects INDEXED BY effects_due
      WHERE flow_id IS NULL AND scheduled_at <= ${yield* nowMicros}`
    const tree =
      threadId === null ? sql.literal("") : sql`AND t.root_id = (SELECT root_id FROM threads WHERE id = ${threadId})`
    const rows = yield* sql<{ id: string }>`SELECT t.id FROM threads t
      WHERE t.id IN (${due}) ${tree} AND t.terminated_at IS NULL AND ${resting(sql, holder)}`
    return rows.map((row) => row.id)
  }, unyielding),

  // M2a's direct claim of a thread at rest, which writes its flow into the thread's earliest due effect and counts the
  // attempt (F9). A held tree, a terminated thread, and a running one are not claimed.
  claimEffect: Effect.fn("RunStore.claimEffect")(
    function* claimEffect(threadId: string, claim: Claim) {
      const [row] = yield* runRows(threadId)
      if (row === undefined || row.terminated_at !== null) {
        return undefined
      }
      const now = yield* nowMicros
      const [effect] = yield* sql<ClaimedEffect>`SELECT id, target, args FROM effects
        WHERE thread_id = ${threadId} AND flow_id IS NULL AND scheduled_at <= ${now}
        ORDER BY scheduled_at, created_at LIMIT 1`
      if (effect === undefined || (yield* claimRun(threadId, row, claim, now, "effect")) !== true) {
        return undefined
      }
      yield* sql`UPDATE effects SET flow_id = ${claim.flowId}, attempts = attempts + 1 WHERE id = ${effect.id}`
      const [last] = yield* sql<{ watermark: number }>`SELECT coalesce(max(seq), 0) AS watermark
        FROM queue WHERE ${pendingIn(sql, threadId)}`
      return { effect, watermark: last?.watermark ?? 0 }
    },
    sql.withTransaction,
    unyielding
  ),

  // Rule 38 and defect 14: the receipt carries the effect and its flow, so a stale flow never consumes a replacement's row.
  // Fix round 2, F8: it returns a failure's warning redacted with the run's live set and everything its thread and tree
  // classify when the receipt commits, so a value another handle classified during the run is redacted too. A receipt
  // whose row a terminate removed, or another flow claimed, says so and is stale, so its failure is not a problem.
  effectReceipt: Effect.fn("RunStore.effectReceipt")(
    function* effectReceipt(threadId: string, id: string, flowId: string, secrets: ChildSecrets, warning?: string) {
      const consumed = yield* sql`DELETE FROM effects WHERE id = ${id} AND flow_id = ${flowId} RETURNING id`
      if (warning === undefined) {
        return undefined
      }
      const stale = consumed.length === 0
      const text = stale ? `${warning} Its row was already removed or claimed by another run.` : warning
      return { text: redactor(yield* knownAt(sql, threadId, secrets))(text), stale }
    },
    sql.withTransaction,
    unyielding
  ),
})

// Server design note section 9. Every settlement releases its flow's rows (releaseEffects) and a terminate deletes its
// tree's rows, in RunStore's transactions.
export const effectRows = (db: Database, claimRun: ClaimRun) => ({
  scheduleEffect: admission(db),
  ...inspection(db),
  ...claims(db, claimRun),
})
