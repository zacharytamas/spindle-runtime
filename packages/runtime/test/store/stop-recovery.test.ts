import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { CLOSING } from "#runtime/execution/run-status.ts"
import { startRun } from "#runtime/scripts/store-fixtures.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { claim, inMemory } from "#runtime/test/store/contract-fixtures.ts"

// A stopped run with one call that has no stored result.
const stoppedWithOpenCall = Effect.gen(function* () {
  const sql = yield* SqlClient
  const { id } = yield* ThreadStore.use((s) => s.createThread({ agentId: "assistant" }))
  yield* startRun(id, claim)
  const calls = JSON.stringify([{ id: "call-1", type: "function", function: { name: "lookup", arguments: "{}" } }])
  yield* sql`INSERT INTO messages(id,thread_id,role,content,created_at,flow_id,tool_calls)
    VALUES ('caller',${id},'assistant','',1,${claim.flowId},${calls})`
  yield* sql`UPDATE threads SET stop_flow=flow_id WHERE id=${id}`
  return id
})

const repairs = (id: string) =>
  Effect.flatMap(
    SqlClient,
    (sql) => sql`SELECT tool_status,content FROM messages WHERE thread_id=${id} AND role='tool'`,
  )

it.effect("recoverLost honors a committed stop after the holder dies", () =>
  Effect.gen(function* () {
    const runs = yield* RunStore
    const sql = yield* SqlClient
    const { id } = yield* ThreadStore.use((s) => s.createThread({ agentId: "assistant" }))
    yield* runs.acquireHolder({ id: claim.holder, pid: 2_147_483_647 })
    yield* startRun(id, claim)
    yield* sql`UPDATE threads SET stop_flow=flow_id WHERE id=${id} AND flow_id=${claim.flowId}`
    expect(yield* runs.recoverLost(id)).toEqual([id])
    expect(yield* sql`SELECT run_state,run_reason,flow_id,stop_flow,work_held FROM threads WHERE id=${id}`).toEqual([
      { run_state: "idle", run_reason: "aborted_by_user", flow_id: null, stop_flow: null, work_held: 0 },
    ])
  }).pipe(Effect.scoped, Effect.provide(inMemory)),
)

it.effect("a stop that overrides a failed proposal repairs open calls as aborted", () =>
  Effect.gen(function* () {
    const runs = yield* RunStore
    const sql = yield* SqlClient
    const { id } = yield* ThreadStore.use((s) => s.createThread({ agentId: "assistant" }))
    yield* startRun(id, claim)
    const calls = JSON.stringify([{ id: "call-1", type: "function", function: { name: "lookup", arguments: "{}" } }])
    yield* sql`INSERT INTO messages(id,thread_id,role,content,created_at,flow_id,tool_calls)
      VALUES ('caller',${id},'assistant','',1,${claim.flowId},${calls})`
    yield* sql`UPDATE threads SET stop_flow=flow_id WHERE id=${id}`
    const failed = { state: "failed", reason: "step_error" } as const
    expect(yield* runs.settle(id, claim, failed, { continueIfQueued: false, closing: CLOSING.failed })).toBe("stopped")
    expect(yield* sql`SELECT tool_status,content FROM messages WHERE thread_id=${id} AND role='tool'`).toEqual([
      { tool_status: "error", content: CLOSING.aborted },
    ])
    expect(yield* sql`SELECT run_state,run_reason,stop_flow FROM threads WHERE id=${id}`).toEqual([
      { run_state: "idle", run_reason: "aborted_by_user", stop_flow: null },
    ])
  }).pipe(Effect.scoped, Effect.provide(inMemory)),
)

it.effect("a stopped flow that recovery settles as lost repairs open calls as aborted", () =>
  Effect.gen(function* () {
    const runs = yield* RunStore
    yield* runs.acquireHolder({ id: claim.holder, pid: 2_147_483_647 })
    const id = yield* stoppedWithOpenCall
    expect(yield* runs.recoverLost(id)).toEqual([id])
    expect(yield* repairs(id)).toEqual([{ tool_status: "error", content: CLOSING.aborted }])
  }).pipe(Effect.scoped, Effect.provide(inMemory)),
)

it.effect("a stopped flow that termination's cascade settles repairs open calls as aborted", () =>
  Effect.gen(function* () {
    const runs = yield* RunStore
    const id = yield* stoppedWithOpenCall
    yield* runs.terminate(id, external)
    expect(yield* repairs(id)).toEqual([{ tool_status: "error", content: CLOSING.aborted }])
    // The run that reaches its settlement after the cascade reports the stop that SQLite stored.
    const done = { state: "idle", reason: "stop_on_response" } as const
    expect(yield* runs.settle(id, claim, done, { continueIfQueued: false, closing: CLOSING.aborted })).toBe("stopped")
  }).pipe(Effect.scoped, Effect.provide(inMemory)),
)

it.effect("a stop that overrides a direct run repairs its open calls and receipts every waiting sender", () =>
  Effect.gen(function* () {
    const runs = yield* RunStore
    const sql = yield* SqlClient
    yield* runs.acquireHolder({ id: claim.holder, pid: 2_147_483_647 })
    const id = yield* stoppedWithOpenCall
    const entry = { kind: "message", message: { role: "user", content: "later" } } as const
    const { queued } = yield* runs.admit(id, entry, claim, { kind: "flow", flowId: claim.flowId }, true)
    const direct = { watermark: queued.seq - 1, wakeSenders: true }
    const done = { state: "idle", reason: "stop_on_response" } as const
    const settled = runs.settle(id, claim, done, { continueIfQueued: false, direct, closing: CLOSING.aborted })
    expect(yield* settled).toBe("stopped")
    expect(yield* repairs(id)).toEqual([{ tool_status: "error", content: CLOSING.aborted }])
    expect(yield* sql`SELECT settled_flow,settled_reason FROM waiting_senders WHERE seq=${queued.seq}`).toEqual([
      { settled_flow: claim.flowId, settled_reason: "aborted_by_user" },
    ])
  }).pipe(Effect.scoped, Effect.provide(inMemory)),
)
