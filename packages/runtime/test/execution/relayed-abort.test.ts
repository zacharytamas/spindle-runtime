import { expect, it } from "@effect/vitest"
import { defineHook, defineTool } from "@standardagents/spec"
import type { ToolResult } from "@standardagents/spec"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { CLOSING } from "#runtime/execution/run-status.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { firstChild, reached, withAgentHooks } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { row, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

for (const end of ["abort", "terminate"] as const) {
  it.effect(`C29: parent ${end} signals an awaiting child tool and releases its claim`, () => {
    const entered = gate()
    const finish = gate()
    let receipt: ToolResult | undefined
    let stopped = false
    const wait = defineTool({
      description: "Wait for the run signal",
      execute: async (s) => {
        const signal = s.execution?.abortSignal
        expect.assert(signal)
        signal.addEventListener(
          "abort",
          () => {
            stopped = true
            finish.release()
          },
          { once: true },
        )
        entered.release()
        await finish.opened
        return ok("left")
      },
    })
    const relay = defineTool({
      description: "Call child",
      execute: async (s) => {
        receipt = await (await firstChild(s)).invokeTool("wait", {})
        return receipt
      },
    })
    return Effect.gen(function* () {
      const { id, ref, root } = yield* family
      const outer = root.invokeTool("relay", {})
      try {
        yield* Effect.promise(() => reached(entered, outer, "waiting child"))
        if (end === "abort") {
          yield* ThreadSupervisor.use((s) => s.abort(id))
        } else {
          yield* Effect.promise(() => root.terminate())
        }
        yield* TestClock.adjust("1 millis")
        expect(stopped).toBe(true)
        yield* Effect.promise(() => outer)
        expect(receipt).toStrictEqual({
          status: "error",
          error: end === "abort" ? CLOSING.aborted : CLOSING.terminated,
        })
        expect(yield* row(ref)).toMatchObject({
          flow_id: null,
          run_state: "idle",
          run_reason: end === "abort" ? expect.stringMatching(/^aborted/u) : "aborted",
        })
      } finally {
        finish.release()
      }
    }).pipe(Effect.provide(treeSetup({}, { tools: { relay, wait } }).layer))
  })
}

it.effect("C29: an unawaited child that ignores abort retains both claims until its callback returns", () => {
  const entered = gate()
  const release = gate()
  const returned = gate()
  let aborted = false
  const ignore = defineTool({
    description: "Record abort but keep working",
    execute: async (s) => {
      s.execution?.abortSignal.addEventListener("abort", () => {
        aborted = true
      })
      entered.release()
      await release.opened
      return ok("left")
    },
  })
  const relay = defineTool({
    description: "Return while the child is still executing",
    execute: async (s) => {
      const child = await firstChild(s)
      const direct = child.invokeTool("ignore", {})
      await reached(entered, direct, "child entry")
      returned.release()
      return ok("caller returned")
    },
  })
  return Effect.gen(function* () {
    const { id, ref, root } = yield* family
    const outer = root.invokeTool("relay", {})
    try {
      yield* Effect.promise(() => reached(returned, outer, "caller callback returning"))
      const settlement = yield* ThreadSupervisor.use((s) => s.abort(id))
      yield* TestClock.adjust("1 millis")
      expect({ aborted, settled: settlement?.isDone() }).toStrictEqual({ aborted: true, settled: false })
      for (const thread of [id, ref]) {
        expect(yield* row(thread)).toMatchObject({ flow_id: expect.any(String), run_state: "running" })
      }
    } finally {
      release.release()
    }
    yield* Effect.promise(() => outer)
    for (const thread of [id, ref]) {
      expect(yield* row(thread)).toMatchObject({ flow_id: null, run_state: "idle" })
    }
  }).pipe(Effect.provide(treeSetup({}, { tools: { relay, ignore } }).layer))
})

// Fix round 1, S4: a direct call that a target hook starts on its own local state carries the chain, so it is pending on
// the caller's flow until it settles, and an abort of that flow reaches it.
it.effect("C29: a direct run a relayed message hook starts holds its caller's flow and ends with its abort", () => {
  const entered = gate()
  const finish = gate()
  let inner: Promise<string> | undefined
  let signalled = false
  const work = defineTool({
    description: "Finish after an external event",
    execute: async (s) => {
      s.execution?.abortSignal.addEventListener(
        "abort",
        () => {
          signalled = true
          finish.release()
        },
        { once: true },
      )
      entered.release()
      await finish.opened
      return ok("done")
    },
  })
  const fire = defineHook({
    id: "fire",
    hook: "before_create_message",
    execute: async (s, m) => {
      // The hook returns without awaiting the call it started.
      inner = attempt(() => s.invokeTool("work", {}))
      await reached(entered, inner, "nested direct tool")
      return m
    },
  })
  const relay = defineTool({
    description: "Write the child",
    execute: async (s) => {
      await (await firstChild(s)).injectMessage({ role: "user", content: "start" })
      return ok("submitted")
    },
  })
  const setup = withAgentHooks(treeSetup({}, { hooks: [fire], tools: { work, relay } }).setup, { asker: ["fire"] })
  return Effect.gen(function* () {
    const { id, ref, root } = yield* family
    const outer = root.invokeTool("relay", {})
    try {
      yield* Effect.promise(() => reached(entered, outer, "child working"))
      yield* TestClock.adjust("1 millis")
      for (const thread of [id, ref]) {
        expect((yield* row(thread))?.run_state, thread).toBe("running")
      }
      yield* ThreadSupervisor.use((s) => s.abort(id))
      yield* TestClock.adjust("1 millis")
      expect(signalled).toBe(true)
    } finally {
      finish.release()
    }
    yield* Effect.promise(() => outer)
    const pending = inner
    expect.assert(pending)
    yield* Effect.promise(() => pending)
    for (const thread of [id, ref]) {
      expect(yield* row(thread)).toMatchObject({ flow_id: null, run_state: "idle" })
    }
  }).pipe(Effect.provide(makeLayer(setup)))
})
