import { expect, it } from "@effect/vitest"
import { defineHook, defineTool } from "@standardagents/spec"
import { Duration, Effect } from "effect"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { firstChild, reached, withAgentHooks } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

for (const boundary of ["message hook", "argument schema"] as const) {
  it.effect(`C26: the relayed ${boundary} times out at the caller deadline`, () => {
    const entered = gate(),
      release = gate()
    let receipt: Promise<string> | undefined,
      executions = 0
    const hold = async () => {
      entered.release()
      await release.opened
    }
    const hook = defineHook({
      id: "hold",
      hook: "before_create_message",
      execute: async (_, m) => {
        await hold()
        return m
      },
    })
    const validate = defineTool({
      description: "Validate before entering",
      args: z.object({ note: z.string() }).refine(async () => {
        await hold()
        return true
      }),
      execute: async () => {
        executions++
        return ok("ran")
      },
    })
    const relay = defineTool({
      description: "Cross under a shorter limit",
      execute: async (s) => {
        const child = await firstChild(s)
        const call =
          boundary === "message hook"
            ? child.injectMessage({ role: "user", content: "late" })
            : child.invokeTool("validate", { note: "late" })
        receipt = call.then(
          (v) => ("id" in v ? "inserted" : (v.error ?? v.status)),
          (e) => String(e?.message ?? e),
        )
        return ok(await receipt)
      },
    })
    const { setup } = treeSetup({}, { tools: { relay, validate }, hooks: [hook] })
    return Effect.gen(function* () {
      const { root, own } = yield* family
      const outer = root.invokeTool("relay", {})
      try {
        yield* Effect.promise(() => reached(entered, outer, boundary))
        yield* TestClock.adjust("99 millis")
        expect.assert(receipt)
        const pending = receipt
        const state = () => Promise.race([pending, Promise.resolve("pending")])
        expect(yield* Effect.promise(state)).toBe("pending")
        yield* TestClock.adjust("2 millis")
        expect(yield* Effect.promise(state)).toMatch(/timed out|deadline|expired/i)
      } finally {
        release.release()
      }
      yield* Effect.promise(() => outer)
      expect(executions).toBe(0)
      expect((yield* Effect.promise(() => own.getMessages())).messages.map((m) => m.content)).not.toContain("late")
      const onTime = yield* Effect.promise(() => root.invokeTool("relay", {}))
      expect(onTime).toEqual(ok(boundary === "message hook" ? "inserted" : "success"))
      expect(executions).toBe(boundary === "argument schema" ? 1 : 0)
    }).pipe(
      Effect.provide(
        makeLayer(withAgentHooks(setup, { asker: ["hold"] }), {
          toolTimeout: (n) => (n === "relay" ? Duration.millis(100) : Duration.seconds(30)),
        }),
      ),
    )
  })
}
