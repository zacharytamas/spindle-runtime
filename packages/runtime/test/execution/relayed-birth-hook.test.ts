import { expect, it } from "@effect/vitest"
import { defineHook, defineTool } from "@standardagents/spec"
import { Effect } from "effect"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { reached } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"

it.effect("C33: after_subagent_created tracks the child and initializes state its next turn reads", () => {
  const first = gate()
  const release = gate()
  const written = gate()
  let seen: unknown
  let write: string | undefined
  const hold = defineTool({
    description: "Hold the first turn",
    execute: async () => {
      first.release()
      await release.opened
      return ok("first")
    },
  })
  const inspect = defineTool({
    description: "Observe the initialization on the next turn",
    execute: async (s) => {
      const data = await s.readFile("/intro")
      seen = {
        value: await s.getValue("welcome"),
        env: await s.env("GREETING"),
        file: data && new TextDecoder().decode(data),
        messages: (await s.getMessages()).messages.map((m) => m.content),
      }
      return ok("read")
    },
  })
  const hook = defineHook({
    id: "track",
    hook: "after_subagent_created",
    execute: async (s, child) => {
      await first.opened
      write = await attempt(async () => {
        await s.setValue("tracked", child.threadId)
        await child.setValue("welcome", true)
        await child.setEnv("GREETING", "hello", { type: "text" })
        await child.writeFile("/intro", "child file", "text/plain")
        await child.injectMessage({ role: "assistant", content: "child message" })
      })
      written.release()
    },
  })
  const { layer } = treeSetup(
    {
      byModel: {
        asker: {
          responses: [
            { toolCalls: [{ name: "hold", arguments: {} }] },
            { toolCalls: [{ name: "inspect", arguments: {} }] },
            { text: "done" },
          ],
        },
      },
    },
    { hooks: [hook], agent: { hooks: ["track"] }, tools: { hold, inspect } },
  )
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const root = yield* stateAtRest(id)
    const call = root.invokeTool("subagent_create", { agent: "asker", name: "kid", arguments: {} })
    try {
      yield* Effect.promise(() => reached(written, call, "announcement writes"))
      expect(write).toBe("done")
    } finally {
      release.release()
    }
    const result = yield* Effect.promise(() => call)
    expect(result).toMatchObject({ status: "success" })
    const ref = JSON.parse(result.result ?? "{}").reference
    expect(yield* Effect.promise(() => root.getValue("tracked"))).toBe(ref)
    yield* settled(ref)
    expect(seen).toMatchObject({
      value: true,
      env: "hello",
      file: "child file",
      messages: expect.arrayContaining(["child message"]),
    })
  }).pipe(Effect.provide(layer))
})
