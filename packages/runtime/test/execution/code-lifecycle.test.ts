import { describe, expect, it } from "@effect/vitest"
import { defineHook, defineTool } from "@standardagents/spec"
import type { CodeExecution, HookToolResult, ThreadState } from "@standardagents/spec"
import { Duration, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { PlatformLive, platformName } from "#platform"
import { sendMessage } from "#runtime/execution/trigger.ts"
import { spawn, spindle } from "#runtime/test/cli/processes.ts"
import { freshState, withCodeState, withinSecond } from "#runtime/test/execution/code-fixtures.ts"
import { treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

describe("runCode lifecycle", () => {
  for (const ending of ["returns", "times out"] as const) {
    it.effect(`terminates detached code when its tool ${ending} while the flow remains live`, () => {
      const started = gate()
      const release = gate()
      const resumeFlow = gate()
      const done = Promise.withResolvers<HookToolResult>()
      let detached: { run: CodeExecution; state: ThreadState } | undefined
      const tool = defineTool({
        description: "Start a detached sandbox",
        execute: async (state: ThreadState) => {
          try {
            detached = { state, run: state.runCode("while (true) {}") }
          } finally {
            started.release()
          }
          if (ending === "times out") {
            await release.opened
          }
          return ok("returned")
        },
      })
      const hook = defineHook({
        hook: "tool_call_done",
        id: "observe",
        execute: async (_state, _call, result) => {
          done.resolve(result)
          await resumeFlow.opened
        },
      })
      const { setup } = treeSetup(
        { byModel: { lead: { responses: [{ toolCalls: [{ name: "sandbox", arguments: {} }] }, { text: "done" }] } } },
        { tools: { sandbox: tool }, hooks: [hook], prompt: { hooks: [hook.id] } },
      )
      return Effect.gen(function* () {
        const state = yield* freshState
        const flow = yield* Effect.forkChild(sendMessage(state.threadId, "start"))
        yield* Effect.promise(() => started.opened)
        if (ending === "times out") {
          yield* TestClock.adjust("10 millis")
        }
        const result = yield* Effect.promise(() => done.promise)
        expect(result, result.error).toMatchObject(
          ending === "returns" ? ok("returned") : { status: "error", error: "Tool sandbox timed out after 10ms" },
        )
        const captured = detached
        expect.assert(captured)
        expect(yield* Effect.promise(() => withinSecond(captured.run))).toMatchObject({ status: "terminated" })
        expect(() => Reflect.apply(captured.state.runCode, captured.state, [null])).toThrow(
          expect.objectContaining({ _tag: "HandleExpired" }),
        )
        release.release()
        resumeFlow.release()
        yield* Fiber.join(flow)
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            detached?.run.terminate()
            release.release()
            resumeFlow.release()
          }),
        ),
        Effect.provide(makeLayer(setup, { toolTimeout: () => Duration.millis(10) })),
      )
    })
  }

  it.effect("terminates an active at-rest run when the supervisor is disposed", () =>
    Effect.gen(function* () {
      const { run } = yield* withCodeState(async (state) => ({ run: state.runCode("while (true) {}") }))
      try {
        expect(yield* Effect.promise(() => withinSecond(run))).toMatchObject({ status: "terminated" })
        expect(run.running).toBe(false)
      } finally {
        run.terminate()
      }
    }),
  )

  it.live(
    "prints the sandbox result before a short-lived process exits",
    () =>
      Effect.gen(function* () {
        const cwd = new URL("../..", import.meta.url).pathname
        const child = yield* spawn(
          "",
          "--input-type=module",
          [
            "-e",
            `
        import { ManagedRuntime } from "effect"
        import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
        import { freshState } from "#runtime/test/execution/code-fixtures.ts"
        import { makeLayer } from "#runtime/test/spindle-driver.ts"
        const runtime = ManagedRuntime.make(makeLayer({ provider: new ScriptedProvider([]) }))
        const state = await runtime.runPromise(freshState)
        const outcome = await state.runCode("export default 6 * 7")
        console.log(JSON.stringify([outcome.status, outcome.result]))
        await runtime.dispose()`,
          ],
          { cwd },
        )
        expect(yield* child.exit, child.err.join("\n")).toBe(0)
        expect(child.out).toContain('["success",42]')
      }).pipe(Effect.timeout("8 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
    10_000,
  )

  it.live(
    "exits cleanly from the version command without a code run",
    () =>
      Effect.gen(function* () {
        const child = yield* spindle("", ["--version"])
        expect(yield* child.exit, child.err.join("\n")).toBe(0)
        expect(child.out.join("\n")).toContain(`platform ${platformName}`)
      }).pipe(Effect.timeout("8 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
    10_000,
  )
})
