import { describe, expect, it } from "@effect/vitest"
import { Clock, Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { settleRun } from "#runtime/scripts/store-fixtures.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { appLayer, credential, json, missing, open } from "#runtime/test/server/app.ts"
import { children, conflict, gone, posted, requestStatus, staged } from "#runtime/test/server/bootstrap-fixtures.ts"

describe("bootstrap expiry", () => {
  it.effect("expires on the stored deadline and erases the envelope without a client poll", () =>
    Effect.gen(function* () {
      const app = yield* open({}, "bootstrap_parent")
      const row = yield* staged(app.id)
      const { headers } = yield* credential
      const deadline = ((yield* Clock.currentTimeMillis) + 4000) * 1000
      yield* SqlClient.use((sql) => sql`UPDATE env_requests SET expires_at=${deadline} WHERE id=${row.id}`)
      yield* TestClock.adjust("3 seconds")
      expect(yield* requestStatus(row.id)).toEqual([{ status: "pending", sealed_values: row.envelope }])
      yield* TestClock.adjust("3 seconds")
      expect(yield* requestStatus(row.id)).toEqual([{ status: "expired", sealed_values: null }])
      const path = `variables/${row.id}`
      const get = yield* app.call(path, { headers })
      const post = yield* app.call(path, posted(headers, { BOOT_VALUE: crypto.randomUUID() }))
      expect([get.status, yield* json(get), post.status, yield* json(post)]).toStrictEqual([404, missing, 410, gone])
      expect(yield* children(app.id)).toStrictEqual([])
    }).pipe(Effect.provide(appLayer())),
  )
})

describe("bootstrap owner changes", () => {
  for (const event of ["handoff", "replacement", "completion", "termination"] as const) {
    it.effect(`invalidates the pending request and deletes its sealed values on parent ${event}`, () =>
      Effect.gen(function* () {
        const app = yield* open({}, "bootstrap_parent")
        const runs = yield* RunStore
        const holder = { holder: "old-holder", flowId: crypto.randomUUID() }
        yield* runs.claimDirect(app.id, holder)
        const row = yield* staged(app.id, holder.flowId)
        const { headers } = yield* credential
        const path = `variables/${row.id}`
        const get = yield* app.call(path, { headers })
        if (event === "handoff") {
          const store = yield* ThreadStore
          yield* store.setAgent(app.id, "assistant", {}, { kind: "flow", flowId: holder.flowId }, null)
          // Returning to the same agent in the same flow cannot resurrect the old create.
          yield* store.setAgent(app.id, "bootstrap_parent", {}, { kind: "flow", flowId: holder.flowId }, null)
        } else if (event === "replacement") {
          yield* runs.recoverThread(app.id, true)
          yield* runs.claimDirect(app.id, { holder: "replacement", flowId: crypto.randomUUID() })
        } else if (event === "completion") {
          yield* settleRun(app.id, holder, { state: "idle", reason: "session_stop" })
        } else {
          yield* runs.terminate(app.id, external)
        }
        const post = yield* app.call(path, posted(headers, { BOOT_VALUE: crypto.randomUUID() }))
        const later = yield* app.call(path, { headers })
        expect(yield* requestStatus(row.id)).toEqual([{ status: "expired", sealed_values: null }])
        expect([get.status, yield* json(get)]).toStrictEqual([200, { required: ["BOOT_VALUE"], missing: [] }])
        if (event === "handoff" || event === "replacement") {
          expect(post.status).toBe(409)
        } else {
          expect([409, 410]).toContain(post.status)
        }
        expect(yield* json(post)).toStrictEqual(post.status === 409 ? conflict : gone)
        expect([later.status, yield* json(later)]).toStrictEqual([404, missing])
        expect(yield* children(app.id)).toStrictEqual([])
      }).pipe(Effect.provide(appLayer())),
    )
  }

  it.effect("recovering a lost flow that took part ends only that flow's requests", () =>
    Effect.gen(function* () {
      const app = yield* open({}, "bootstrap_parent")
      const runs = yield* RunStore
      const older = yield* staged(app.id, crypto.randomUUID())
      const atRest = yield* staged(app.id)
      const flowId = crypto.randomUUID()
      yield* runs.claimDirect(app.id, { holder: "lost-holder", flowId })
      const own = yield* staged(app.id, flowId)
      // What an entry take writes: the lost flow took part, so its loss closes the session.
      yield* SqlClient.use((sql) => sql`UPDATE threads SET session_id='s', session_flow=${flowId} WHERE id=${app.id}`)
      yield* runs.recoverThread(app.id, true)
      expect(yield* ThreadStore.use((s) => s.getThread(app.id))).toMatchObject({
        status: { state: "failed", reason: "execution_lost" },
      })
      expect([yield* requestStatus(older.id), yield* requestStatus(atRest.id), yield* requestStatus(own.id)]).toEqual([
        [{ status: "pending", sealed_values: older.envelope }],
        [{ status: "pending", sealed_values: atRest.envelope }],
        [{ status: "expired", sealed_values: null }],
      ])
    }).pipe(Effect.provide(appLayer())),
  )
})
