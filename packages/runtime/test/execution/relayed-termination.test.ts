import { expect, it } from "@effect/vitest"
import { defineHook } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { attempt, gate } from "#conformance/scenarios/harness.ts"
import { PlatformLive } from "#platform"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { probe, queueFixtureArgs, spawn } from "#runtime/test/cli/processes.ts"
import { reached, withAgentHooks } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { row, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

// Fix round 2, T1: a termination notice names its database and its thread. A backup holds the same thread ids, and
// terminating a thread there ends no hook that runs for the original.
it.effect("C38: terminating a thread in a backup ends no relayed hook of the original database", () =>
  withDatabaseFile((filename) => {
    const entered = gate()
    const finish = gate()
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
          expect((yield* row(ref))?.terminated_at).toStrictEqual(expect.any(Number))
        }).pipe(Effect.provide(makeLayer(setup, { filename: copy })))
      } finally {
        finish.release()
      }
      const receipt = yield* Effect.promise(() => pending)
      const [messages] = yield* sql`SELECT count(*) AS count FROM messages WHERE thread_id=${ref}`
      expect({ receipt, terminated: (yield* row(ref))?.terminated_at, messages: messages?.count }).toStrictEqual({
        receipt: "done",
        terminated: null,
        messages: 1,
      })
    }).pipe(Effect.provide(makeLayer(setup, { filename })))
  }),
)

// Fix round 2, T2: a relayed hook's lifetime follows the target's durable termination across processes. Once another
// process terminates the target, the hook's state expires and the member settles from its own commit without waiting
// for the hook to return. A hook that throws after the termination does not make the outcome HookFailed.
for (const phase of ["before", "after"] as const) {
  it.effect(`C38: a peer process's termination ends a suspended ${phase} hook with the member's own receipt`, () =>
    withDatabaseFile((filename) => {
      const entered = gate()
      const finish = gate()
      const readBack = gate()
      let localRead: string | undefined
      const pause = async (state: ThreadState) => {
        entered.release()
        await finish.opened
        localRead = await attempt(() => state.getValue("optional-heading"))
        readBack.release()
      }
      const hold =
        phase === "before"
          ? defineHook({
              id: "hold",
              hook: "before_create_message",
              execute: async (state) => {
                await pause(state)
                throw new Error("The heading has not been selected")
              },
            })
          : defineHook({ id: "hold", hook: "after_create_message", execute: pause })
      const setup = withAgentHooks(treeSetup({}, { hooks: [hold] }).setup, { asker: ["hold"] })
      return Effect.gen(function* () {
        const { ref, live } = yield* family
        let returnedId: string | undefined
        const pending = attempt(async () => {
          returnedId = (await live.injectMessage({ role: "user", content: "original" })).id
        })
        let early: string
        try {
          yield* Effect.promise(() => reached(entered, pending, "message hook"))
          const peer = yield* spawn(filename.slice(0, filename.lastIndexOf("/")), probe, [
            "terminate",
            "--thread",
            ref,
            "--db",
            filename,
            ...queueFixtureArgs,
          ]).pipe(Effect.provide(PlatformLive))
          expect(yield* peer.exit, peer.err.join("\n")).toBe(0)
          expect((yield* row(ref))?.terminated_at).toStrictEqual(expect.any(Number))
          yield* TestClock.adjust("500 millis")
          early = yield* Effect.promise(() => Promise.race([pending, Promise.resolve("waiting")]))
        } finally {
          finish.release()
        }
        yield* Effect.promise(() => readBack.opened)
        const final = yield* Effect.promise(() => pending)
        const sql = yield* SqlClient
        const rows = yield* sql`SELECT id FROM messages WHERE thread_id=${ref}`
        expect(rows.map((r) => r.id)).toStrictEqual(phase === "before" ? [] : [returnedId])
        const expected = phase === "before" ? "ThreadTerminated" : "done"
        expect({ early, final, readAllowed: localRead === "done" }).toStrictEqual({
          early: expected,
          final: expected,
          readAllowed: false,
        })
      }).pipe(Effect.provide(makeLayer(setup, { filename })))
    }),
  )
}

// Fix round 2, T2: a termination that another store on the same file commits reaches no listener of this one. A hook
// that throws after it, before any poll reads it, still gives the termination's receipt and not HookFailed.
it.effect("C38: a before hook that throws after another store's termination gives ThreadTerminated", () =>
  withDatabaseFile((filename) => {
    const entered = gate()
    const finish = gate()
    const hold = defineHook({
      id: "hold",
      hook: "before_create_message",
      execute: async () => {
        entered.release()
        await finish.opened
        throw new Error("The heading has not been selected")
      },
    })
    const setup = withAgentHooks(treeSetup({}, { hooks: [hold] }).setup, { asker: ["hold"] })
    return Effect.gen(function* () {
      const { ref, live } = yield* family
      const pending = attempt(() => live.injectMessage({ role: "user", content: "original" }))
      try {
        yield* Effect.promise(() => reached(entered, pending, "before hook"))
        yield* Effect.gen(function* () {
          const other = yield* stateAtRest(ref)
          yield* Effect.promise(() => other.terminate())
        }).pipe(Effect.provide(makeLayer(setup, { filename })))
      } finally {
        finish.release()
      }
      expect(yield* Effect.promise(() => pending)).toBe("ThreadTerminated")
      const sql = yield* SqlClient
      expect(yield* sql`SELECT id FROM messages WHERE thread_id=${ref}`).toStrictEqual([])
    }).pipe(Effect.provide(makeLayer(setup, { filename })))
  }),
)
