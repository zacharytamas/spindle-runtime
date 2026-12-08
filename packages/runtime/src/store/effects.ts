import type { ScheduledEffect } from "@standardagents/spec"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { SecretInArguments } from "#runtime/execution/admission.ts"
import { holdsSecret } from "#runtime/execution/redact.ts"
import {
  type Database,
  fullSetOf,
  nowMicros,
  pendingIn,
  type RunRow,
  resting,
  unyielding,
} from "#runtime/store/database.ts"
import type { Claim, Claimed, WriteOrigin } from "#runtime/store/model.ts"
import { type ChildSecrets, classifiedAt } from "#runtime/store/SubagentStore.ts"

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

// Rule 40: a thread's unclaimed effect that is due at now counts as pending work.
export const dueEffect = (sql: SqlClient, now: number) => sql`(t.terminated_at IS NULL AND EXISTS (SELECT 1
  FROM effects e WHERE e.thread_id = t.id AND e.flow_id IS NULL AND e.scheduled_at <= ${now}))`

type ClaimRun = (
  threadId: string,
  row: RunRow,
  claim: Claim,
  now: number,
  start: "effect",
) => Effect.Effect<Claimed, SqlError>

// Server design note section 9. The claim (rule 37), the receipt (rule 38), and inspection and cancellation (rule 39).
// Every settlement releases its flow's row and a terminate deletes its tree's rows, in RunStore's transactions.
export const effectRows = ({ sql, selectRun, runRows, fence }: Database, claimRun: ClaimRun) => ({
  // Rule 36: the row is fenced on the caller's origin. Fix round 1, F7 and F8: its name, target and arguments are
  // checked at commit against the crossing's full set, or the thread's classifications read in this transaction, so a
  // value another handle classified after this one's set was made is refused too.
  scheduleEffect: Effect.fn("RunStore.scheduleEffect")(
    function* (threadId: string, effect: NewEffect, origin: WriteOrigin, secrets: ChildSecrets) {
      const row = yield* selectRun(threadId)
      const refusal = yield* fence(threadId, row, origin)
      if (refusal) return yield* refusal
      const known = (yield* fullSetOf(sql, origin)) ?? (yield* classifiedAt(sql, threadId, secrets))
      if (holdsSecret(known, effect.args, effect.name, effect.target)) return yield* new SecretInArguments()
      const id = crypto.randomUUID()
      const now = yield* nowMicros
      yield* sql`INSERT INTO effects ${sql.insert({
        id,
        thread_id: threadId,
        name: effect.name,
        target: effect.target,
        args: JSON.stringify(effect.args),
        scheduled_at: now + Math.round(effect.delay * 1000),
        created_at: now,
      })}`
      const late = yield* fence(threadId, row, origin)
      if (late) return yield* late
      return id
    },
    sql.withTransaction,
    unyielding,
  ),

  scheduledEffects: Effect.fn("RunStore.scheduledEffects")(function* (threadId: string, name?: string) {
    const rows = yield* sql<EffectRow>`SELECT id, name, args, scheduled_at, created_at FROM effects
      WHERE thread_id = ${threadId} AND flow_id IS NULL ${name === undefined ? sql.literal("") : sql`AND name = ${name}`}
      ORDER BY scheduled_at, created_at`
    return rows.map(
      (row): ScheduledEffect => ({
        id: row.id,
        name: row.name,
        args: JSON.parse(row.args),
        scheduledAt: row.scheduled_at,
        createdAt: row.created_at,
      }),
    )
  }, unyielding),

  // A claimed row is no longer the caller's to remove, so the answer is false once its run has started.
  removeScheduledEffect: Effect.fn("RunStore.removeScheduledEffect")(
    function* (threadId: string, id: string, origin: WriteOrigin) {
      const refusal = yield* fence(threadId, yield* selectRun(threadId), origin)
      if (refusal) return yield* refusal
      const removed = yield* sql`DELETE FROM effects
        WHERE id = ${id} AND thread_id = ${threadId} AND flow_id IS NULL RETURNING id`
      return removed.length > 0
    },
    sql.withTransaction,
    unyielding,
  ),

  // The threads with a due effect that a scan may claim, in the tree that holds threadId, or with null in the whole file.
  dueEffects: Effect.fn("RunStore.dueEffects")(function* (threadId: string | null, holder?: string) {
    const due = sql`SELECT thread_id FROM effects INDEXED BY effects_due
      WHERE flow_id IS NULL AND scheduled_at <= ${yield* nowMicros}`
    const eligible = sql`t.id IN (${due}) AND t.terminated_at IS NULL AND ${resting(sql, holder)}`
    const rows =
      threadId === null
        ? yield* sql<{ id: string }>`SELECT t.id FROM threads t WHERE ${eligible}`
        : yield* sql<{ id: string }>`WITH RECURSIVE tree(id) AS (SELECT root_id FROM threads WHERE id = ${threadId}
            UNION SELECT t.id FROM threads t JOIN tree ON t.parent_id = tree.id)
          SELECT t.id FROM tree JOIN threads t ON t.id = tree.id WHERE ${eligible}`
    return rows.map((row) => row.id)
  }, unyielding),

  // Rule 37: M2a's direct claim of a thread at rest, which writes its flow into the thread's earliest due effect. A
  // held tree, a terminated thread, and a running one are not claimed.
  claimEffect: Effect.fn("RunStore.claimEffect")(
    function* (threadId: string, claim: Claim) {
      const [row] = yield* runRows(threadId)
      if (row === undefined || row.terminated_at !== null) return undefined
      const now = yield* nowMicros
      const [effect] = yield* sql<ClaimedEffect>`SELECT id, target, args FROM effects
        WHERE thread_id = ${threadId} AND flow_id IS NULL AND scheduled_at <= ${now}
        ORDER BY scheduled_at, created_at LIMIT 1`
      if (effect === undefined || (yield* claimRun(threadId, row, claim, now, "effect")) !== true) return undefined
      yield* sql`UPDATE effects SET flow_id = ${claim.flowId} WHERE id = ${effect.id}`
      const [last] = yield* sql<{ watermark: number }>`SELECT coalesce(max(seq), 0) AS watermark
        FROM queue WHERE ${pendingIn(sql, threadId)}`
      return { effect, watermark: last?.watermark ?? 0 }
    },
    sql.withTransaction,
    unyielding,
  ),

  // Rule 38 and defect 14: the receipt carries the effect and its flow, so a stale flow never consumes a replacement's row.
  effectReceipt: Effect.fn("RunStore.effectReceipt")(
    (id: string, flowId: string) => sql`DELETE FROM effects WHERE id = ${id} AND flow_id = ${flowId}`,
    unyielding,
  ),
})
