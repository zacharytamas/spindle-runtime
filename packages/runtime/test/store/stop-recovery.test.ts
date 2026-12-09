import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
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
