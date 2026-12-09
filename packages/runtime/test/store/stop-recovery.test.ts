import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { CLOSING } from "#runtime/execution/run-status.ts"
import { startRun } from "#runtime/scripts/store-fixtures.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { claim, inMemory } from "#runtime/test/store/contract-fixtures.ts"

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
