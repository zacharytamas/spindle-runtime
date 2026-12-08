import { expect, it } from "@effect/vitest"
import { defineHook, defineTool } from "@standardagents/spec"
import { Duration, Effect } from "effect"
import { TestClock } from "effect/testing"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { firstChild, reached, withAgentHooks } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { row, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

for (const path of ["local", "relayed"] as const) {
  it.effect(`C35: ${path} direct initialization finishes after its at-rest caller hook returns`, () => {
    const entered = gate()
    const release = gate()
    let births = 0
    let direct: Promise<string> | undefined
    const birth = defineHook({
      id: "birth",
      hook: "after_thread_created",
      execute: async (s) => {
        births++
        entered.release()
        await release.opened
        await s.setValue("born", true)
      },
    })
    const fire = defineHook({
      id: "fire",
      hook: "before_create_message",
      execute: async (s, m) => {
        if (m.content === "fire") {
          const target = path === "local" ? s : await firstChild(s)
          direct = attempt(() => target.invokeTool("mark", {}))
          await Promise.race([entered.opened, direct])
        }
        return m
      },
    })
    const mark = defineTool({
      description: "A post-birth tool write requires a live caller",
      execute: async (s) => {
        await s.setValue("tool", true)
        return ok("marked")
      },
    })
    const { setup } = treeSetup(
      {},
      { hooks: [birth, fire], tools: { mark }, agent: { hooks: path === "local" ? [] : ["fire"] } },
    )
    return Effect.gen(function* () {
      const { ref, own, root } = yield* family
      expect(yield* row(ref)).toMatchObject({ initialized_at: null, start_failed_at: null })
      try {
        yield* Effect.promise(() =>
          (path === "local" ? own : root).injectMessage({ role: "assistant", content: "fire" }),
        )
      } finally {
        release.release()
      }
      expect.assert(direct)
      const tag = yield* Effect.promise(() => Promise.resolve(direct))
      expect(
        {
          births,
          born: yield* Effect.promise(() => own.getValue("born")),
          tool: yield* Effect.promise(() => own.getValue("tool")),
          thread: yield* row(ref),
        },
        tag,
      ).toMatchObject({
        births: 1,
        born: true,
        tool: null,
        thread: { initialized_at: expect.any(Number), start_failed_at: null },
      })
    }).pipe(
      Effect.provide(makeLayer(withAgentHooks(setup, { asker: path === "local" ? ["birth", "fire"] : ["birth"] }))),
    )
  })
}

it.effect("C35: initialization keeps its own hook limit after the caller deadline", () => {
  const entered = gate()
  const release = gate()
  let direct: Promise<string> | undefined
  const birth = defineHook({
    id: "birth",
    hook: "after_thread_created",
    execute: async (s) => {
      entered.release()
      await release.opened
      await s.setValue("born", true)
    },
  })
  const relay = defineTool({
    description: "A caller with a short deadline",
    execute: async (s) => {
      const target = await firstChild(s)
      direct = attempt(() => target.invokeTool("mark", {}))
      return ok(await direct)
    },
  })
  const mark = defineTool({
    description: "Mark tool entry",
    execute: async (s) => {
      await s.setValue("ran", true)
      return ok("entry")
    },
  })
  const { setup } = treeSetup({}, { hooks: [birth], tools: { relay, mark } })
  return Effect.gen(function* () {
    const { ref, root, own } = yield* family
    const outer = root.invokeTool("relay", {})
    try {
      yield* Effect.promise(() => reached(entered, outer, "birth hook before caller timeout"))
      yield* TestClock.adjust("101 millis")
      expect(yield* row(ref)).toMatchObject({ initialized_at: null, start_failed_at: null, run_state: "running" })
    } finally {
      release.release()
    }
    yield* Effect.promise(() => outer)
    expect.assert(direct)
    yield* Effect.promise(() => Promise.resolve(direct))
    expect(yield* row(ref)).toMatchObject({ initialized_at: expect.any(Number), start_failed_at: null })
    expect(yield* Effect.promise(async () => [await own.getValue("born"), await own.getValue("ran")])).toStrictEqual([
      true,
      null,
    ])
  }).pipe(
    Effect.provide(
      makeLayer(withAgentHooks(setup, { asker: ["birth"] }), {
        toolTimeout: (n) => (n === "relay" ? Duration.millis(100) : undefined),
      }),
    ),
  )
})

it.effect("C35: abort during initialization leaves a clean start obligation for the next claim", () => {
  const entered = gate()
  const release = gate()
  const again = gate()
  const finish = gate()
  let births = 0
  const birth = defineHook({
    id: "birth",
    hook: "after_thread_created",
    execute: async (s) => {
      if (++births === 1) {
        entered.release()
        await release.opened
      } else {
        again.release()
        await finish.opened
      }
      await s.setValue("birth", births)
    },
  })
  const relay = defineTool({
    description: "Start the child",
    execute: async (s) => (await firstChild(s)).invokeTool("noop", {}),
  })
  const noop = defineTool({ description: "Return", execute: async () => ok("done") })
  const { setup } = treeSetup({}, { hooks: [birth], tools: { relay, noop } })
  return Effect.gen(function* () {
    const { id, ref, root, own } = yield* family
    const outer = root.invokeTool("relay", {})
    try {
      yield* Effect.promise(() => reached(entered, outer, "first initialization"))
      yield* ThreadSupervisor.use((s) => s.abort(id))
      yield* TestClock.adjust("1 millis")
      release.release()
      yield* Effect.promise(() => outer)
      expect(yield* row(ref)).toMatchObject({ start_failed_at: null, initialized_at: null })
      // The direct run's settlement may already have scheduled the outstanding start.
      yield* ThreadSupervisor.use((s) => s.control(ref).wake)
      yield* Effect.promise(() => again.opened)
    } finally {
      release.release()
      finish.release()
    }
    yield* settled(ref)
    expect(yield* row(ref)).toMatchObject({ start_failed_at: null, initialized_at: expect.any(Number) })
    expect(yield* Effect.promise(() => own.getValue("birth"))).toBe(2)
  }).pipe(Effect.provide(makeLayer(withAgentHooks(setup, { asker: ["birth"] }))))
})
