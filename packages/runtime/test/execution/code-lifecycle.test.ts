import { describe, expect, it } from "@effect/vitest"
import { defineHook, defineModel, definePrompt, defineProvider, defineTool } from "@standardagents/spec"
import type { CodeExecution, HookToolResult, ThreadState } from "@standardagents/spec"
import { Duration, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { PlatformLive, platformName } from "#platform"
import { Callback } from "#runtime/execution/callback.ts"
import { HookTimeout } from "#runtime/execution/hooks.ts"
import { atRest } from "#runtime/execution/thread-state.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage } from "#runtime/execution/trigger.ts"
import { spawn, spindle } from "#runtime/test/cli/processes.ts"
import { freshState, withCodeState, withinSecond } from "#runtime/test/execution/code-fixtures.ts"
import { treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { compile, project } from "#runtime/test/registry/typegen-fixture.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

interface Detached {
  run: CodeExecution
  state: ThreadState
}

const expectTerminated = (slot: { current?: Detached }, tag: string) =>
  Effect.gen(function* () {
    const captured = slot.current
    expect.assert(captured)
    expect(yield* Effect.promise(() => withinSecond(captured.run))).toMatchObject({ status: "terminated" })
    expect(() => Reflect.apply(captured.state.runCode, captured.state, [null])).toThrow(
      expect.objectContaining({ _tag: tag }),
    )
  })

describe("runCode lifecycle", () => {
  for (const ending of ["returns", "times out"] as const) {
    it.effect(`terminates detached code when a hook inside an endpoint callback ${ending}`, () => {
      const started = gate()
      const release = gate()
      const slot: { current?: Detached } = {}
      const hook = defineHook({
        id: "sandbox_hook",
        hook: "before_create_message",
        execute: async (state, message) => {
          try {
            slot.current = { state, run: state.runCode("while (true) {}") }
          } finally {
            started.release()
          }
          if (ending === "times out") {
            await release.opened
          }
          return message
        },
      })
      const setup = { provider: new ScriptedProvider([]), agent: { hooks: [hook.id] }, hooks: [hook] }
      let write: Promise<unknown> | undefined
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const control = (yield* ThreadSupervisor).control(thread.id)
        const { state } = yield* atRest(thread, control, { learn: true, callback: new Callback() })
        const written = state.injectMessage({ role: "user", content: "start" }).catch(() => undefined)
        write = written
        yield* Effect.promise(() => started.opened)
        // A returning hook ends with the write, and a held one ends at its time limit.
        yield* ending === "times out" ? TestClock.adjust("10 millis") : Effect.promise(() => written)
        yield* expectTerminated(slot, ending === "returns" ? "HandleExpired" : "HookExpired")
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            slot.current?.run.terminate()
            release.release()
            await write
          }),
        ),
        Effect.provide(Layer.merge(makeLayer(setup), Layer.succeed(HookTimeout, Duration.millis(10)))),
      )
    })
  }

  it.effect("terminates detached code that a nested prompt's provider started when the prompt times out", () => {
    const started = gate()
    const release = gate()
    const slot: { current?: Detached } = {}
    const inner = new ScriptedProvider([{ chunks: [() => release.opened] }])
    const provider = defineProvider({
      name: "captured",
      baseProvider: () => inner,
      // The provider's state belongs to the nested prompt alone, with no tool or hook call of its own.
      createFetch: ({ state }) => {
        expect.assert(state, "expected the nested prompt's state")
        slot.current = { state, run: state.runCode("while (true) {}") }
        started.release()
        return globalThis.fetch
      },
    })
    const setup = {
      provider: new ScriptedProvider([{ toolCalls: [{ name: "worker", arguments: {} }] }, { text: "done" }]),
      prompt: { tools: ["worker"] },
      prompts: [definePrompt({ name: "worker", model: "worker_model", toolDescription: "answer", prompt: "answer" })],
      models: [defineModel({ name: "worker_model", provider, model: "inner" })],
    }
    const timeout = (name: string) => (name === "worker" ? Duration.millis(10) : undefined)
    return Effect.gen(function* () {
      const state = yield* freshState
      const flow = yield* Effect.forkChild(sendMessage(state.threadId, "start"))
      yield* Effect.promise(() => started.opened)
      yield* TestClock.adjust("10 millis")
      yield* expectTerminated(slot, "HandleExpired")
      release.release()
      yield* Fiber.join(flow)
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          slot.current?.run.terminate()
          release.release()
        }),
      ),
      Effect.provide(makeLayer(setup, { toolTimeout: timeout })),
    )
  })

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
    "ignores a host paths alias that tsc resolves unless the guest import is supplied",
    () =>
      Effect.gen(function* () {
        const { root, write } = yield* project
        yield* write(
          "tsconfig.json",
          JSON.stringify({
            compilerOptions: { module: "nodenext", paths: { "host-only": ["./local.ts"] }, types: [] },
            files: ["consumer.ts"],
          }),
        )
        yield* write("local.ts", "export default 17 as const")
        yield* write(
          "consumer.ts",
          'import value from "host-only"; const resolved: 17 = value; export default resolved',
        )
        const host = yield* compile(root)
        expect(host.code, host.text).toBe(0)
        const peer = new URL("code-alias-peer.ts", import.meta.url).pathname
        const child = yield* spawn("", peer, [], { cwd: root })
        expect(yield* child.exit, child.err.join("\n")).toBe(0)
        expect(child.out).toContain('["link_error","host-only","success",42]')
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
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
