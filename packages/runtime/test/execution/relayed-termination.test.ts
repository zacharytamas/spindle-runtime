import { expect, it } from "@effect/vitest"
import { defineHook } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { attempt, gate } from "#conformance/scenarios/harness.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { reached, withAgentHooks } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { row, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

// Fix round 2, T1: a termination notice names its database and its thread. A backup holds the same thread ids, and
// terminating a thread there ends no hook that runs for the original.
it.effect("C38: terminating a thread in a backup ends no relayed hook of the original database", () =>
  withDatabaseFile((filename) => {
    const entered = gate(),
      finish = gate()
    const hold = defineHook({
      id: "hold",
      hook: "before_create_message",
      execute: async (_, draft) => {
        entered.release()
        await finish.opened
        return draft
      },
    })
    const setup = withAgentHooks(treeSetup({}, { hooks: [hold] }).setup, { asker: ["hold"] })
    return Effect.gen(function* () {
      const { ref, live } = yield* family
      const copy = `${filename}.backup`
      const sql = yield* SqlClient
      yield* sql`VACUUM INTO ${copy}`
      const pending = attempt(() => live.injectMessage({ role: "user", content: "original" }))
      try {
        yield* Effect.promise(() => reached(entered, pending, "original before hook"))
        yield* Effect.gen(function* () {
          const other = yield* stateAtRest(ref)
          yield* Effect.promise(() => other.terminate())
          expect((yield* row(ref))?.terminated_at).toEqual(expect.any(Number))
        }).pipe(Effect.provide(makeLayer(setup, { filename: copy })))
      } finally {
        finish.release()
      }
      const receipt = yield* Effect.promise(() => pending)
      const [messages] = yield* sql`SELECT count(*) AS count FROM messages WHERE thread_id=${ref}`
      expect({ receipt, terminated: (yield* row(ref))?.terminated_at, messages: messages?.count }).toEqual({
        receipt: "done",
        terminated: null,
        messages: 1,
      })
    }).pipe(Effect.provide(makeLayer(setup, { filename })))
  }),
)
