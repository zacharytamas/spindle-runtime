import { expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { CLOSING } from "#runtime/execution/run-status.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { sendMessage } from "#runtime/execution/trigger.ts"
import { firstChild, reached, recover } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { row, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

for (const end of ["return", "abort", "terminate", "recover"] as const) {
  it.effect(
    `C31: ${end} after an accepted close reports the tool result and the session disposition`,
    () =>
      withDatabaseFile((filename) => {
        const accepted = gate()
        const release = gate()
        const close = defineTool({
          description: "Close the parked session then wait",
          execute: async (s) => {
            await s.stopSession({ result: "accepted" })
            accepted.release()
            await release.opened
            return ok("tool returned")
          },
        })
        return Effect.gen(function* () {
          const { ref, live, own } = yield* family
          yield* sendMessage(ref, "park")
          const session = (yield* row(ref))?.session_id
          expect(session).toStrictEqual(expect.any(String))
          const direct = live.invokeTool("close", {})
          try {
            yield* Effect.promise(() => reached(accepted, direct, "stopSession accepted"))
            if (end === "abort") {
              yield* ThreadSupervisor.use((s) => s.abort(ref))
            }
            if (end === "terminate") {
              yield* Effect.promise(() => own.terminate())
            }
            if (end === "recover") {
              yield* recover(filename, ref)
              yield* TestClock.adjust("250 millis")
            }
          } finally {
            release.release()
          }
          const result = yield* Effect.promise(() => direct)
          const outcome = yield* row(ref)
          if (end === "return") {
            expect(result).toStrictEqual(ok("tool returned"))
            expect(outcome).toMatchObject({ run_state: "idle", flow_id: null, session_id: null })
          } else {
            expect(result).toStrictEqual({
              status: "error",
              error: { abort: CLOSING.aborted, terminate: CLOSING.terminated, recover: CLOSING.lost }[end],
            })
            expect(outcome).toMatchObject({
              flow_id: null,
              run_state: end === "recover" ? "failed" : "idle",
              run_reason: { abort: "aborted_by_user", terminate: "aborted", recover: "execution_lost" }[end],
              session_id: end === "abort" ? null : session,
            })
          }
        }).pipe(Effect.provide(makeLayer(treeSetup({}, { tools: { close } }).setup, { filename })))
      }),
    15_000,
  )
}

for (const action of ["setValue", "stopSession"] as const) {
  const title =
    action === "setValue"
      ? "C30: a remotely recovered caller fences the write while the child settles idle"
      : "C31: a remotely recovered caller fences stopSession before the next local poll"

  it.effect(
    title,
    () =>
      withDatabaseFile((filename) => {
        const entered = gate()
        const release = gate()
        let tag: string | undefined
        const write = defineTool({
          description: "Attempt the action after the outer flow is taken",
          execute: async (s) => {
            await s.setValue("before", true)
            entered.release()
            await release.opened
            tag = await attempt(() => (action === "setValue" ? s.setValue("late", true) : s.stopSession()))
            return ok("checked")
          },
        })
        const relay = defineTool({
          description: "Run the child write",
          execute: async (s) => (await firstChild(s)).invokeTool("write", {}),
        })
        return Effect.gen(function* () {
          const { id, ref, root, own } = yield* family
          yield* sendMessage(ref, "park")
          const session = (yield* row(ref))?.session_id
          expect(session).toStrictEqual(expect.any(String))
          const outer = root.invokeTool("relay", {})
          try {
            yield* Effect.promise(() => reached(entered, outer, "child action"))
            yield* recover(filename, id)
            expect(yield* row(id)).toMatchObject({ run_reason: "execution_lost" })
          } finally {
            release.release()
          }
          yield* Effect.promise(() => outer)
          expect(tag).toBe("HandleExpired")
          expect(yield* row(ref)).toMatchObject({
            run_state: "idle",
            run_reason: "direct_tool",
            flow_id: null,
            session_id: session,
          })
          expect(
            yield* Effect.promise(async () => [await own.getValue("before"), await own.getValue("late")]),
          ).toStrictEqual([true, null])
          // The same operation under a new caller flow succeeds.
          yield* Effect.promise(() => root.invokeTool("relay", {}))
          expect(tag).toBe("done")
          if (action === "stopSession") {
            expect((yield* row(ref))?.session_id).toBeNull()
          } else {
            expect(yield* Effect.promise(() => own.getValue("late"))).toBe(true)
          }
        }).pipe(Effect.provide(makeLayer(treeSetup({}, { tools: { relay, write } }).setup, { filename })))
      }),
    15_000,
  )
}
