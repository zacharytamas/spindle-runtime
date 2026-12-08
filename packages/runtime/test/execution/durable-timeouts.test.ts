import { describe, expect, it } from "@effect/vitest"
import { defineHook, defineTool } from "@standardagents/spec"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { PlatformLive } from "#platform"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { queueFixtureArgs, setup, spindle, threadIn } from "#runtime/test/cli/processes.ts"
import { server } from "#runtime/test/execution/durable-work-fixtures.ts"
import { settled } from "#runtime/test/execution/tree-fixtures.ts"

const blockedCall = (kind: "tool" | "hook") => {
  const entered = gate()
  const leave = gate()
  const wait = async () => {
    entered.release()
    await leave.opened
  }
  const hold = defineTool({
    description: "Wait for release",
    execute: async () => {
      await wait()
      return ok("returned")
    },
  })
  const hook = defineHook({
    id: "hold_inbound",
    hook: "after_create_message",
    execute: async (_state, m) => {
      if (kind === "hook" && m.content === "deadline") {
        await wait()
      }
    },
  })
  const provider = new ScriptedProvider([
    ...(kind === "tool" ? [{ toolCalls: [{ name: "hold", arguments: {} }] }] : []),
    { text: "completed" },
  ])
  return { entered, leave, setup: { provider, tools: { hold }, hooks: [hook], agent: { hooks: [hook.id] } } }
}

describe("durable CLI timeouts", () => {
  for (const kind of ["tool", "hook"] as const) {
    it.live(
      `a later claimant enforces the CLI send's ${kind === "tool" ? "named tool" : "hook"} timeout`,
      () =>
        Effect.gen(function* () {
          const { gate, db } = yield* setup
          const writer = yield* spindle(gate, [
            "run",
            "assistant",
            "-m",
            "set limits",
            ...queueFixtureArgs,
            "--db",
            db,
            "--tool-timeout",
            "9",
            "--tool-timeout",
            "hold=1",
            "--hook-timeout",
            "2",
          ])
          expect(yield* writer.exit, writer.err.join("\n")).toBe(0)
          const id = yield* threadIn(writer)
          const block = blockedCall(kind)
          yield* Effect.gen(function* () {
            const state = yield* stateAtRest(id)
            const sql = yield* SqlClient
            const result =
              kind === "hook"
                ? sql`SELECT content FROM messages WHERE thread_id=${id} AND content='completed'`
                : sql`SELECT content,tool_status FROM messages WHERE thread_id=${id} AND role='tool'`
            let atDeadline: Effect.Success<typeof result>
            try {
              yield* Effect.promise(() => state.queueMessage({ role: "user", content: "deadline" }))
              yield* Effect.promise(() => block.entered.opened)
              yield* TestClock.adjust(kind === "tool" ? "999 millis" : "1999 millis")
              expect(yield* result).toStrictEqual([])
              yield* TestClock.adjust("1 milli")
              atDeadline = yield* result
            } finally {
              block.leave.release()
            }
            yield* settled(id)
            expect(atDeadline).toEqual(
              kind === "hook"
                ? [{ content: "completed" }]
                : [{ content: "Tool hold timed out after 1s", tool_status: "error" }],
            )
          }).pipe(Effect.provide(server(db, block.setup).pipe(Layer.provideMerge(TestClock.layer()))))
        }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
      15_000,
    )
  }
})
