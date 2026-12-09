import { defineHook } from "@standardagents/spec"
import type { Message } from "@standardagents/spec"
import { expect, test } from "vitest"
import { stubTool, using } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { spindleDriver } from "#runtime/test/spindle-driver.ts"

const nested = (depth: number) => {
  let value: Record<string, unknown> = {}
  for (let i = 0; i < depth; i++) {
    value = { a: value }
  }
  return value
}

test("a renamed caller with metadata too deep to compare does not end the run", async () => {
  const hook = defineHook({
    hook: "filter_messages",
    id: "deep",
    execute: async (_state, messages) =>
      (messages as Message[]).map((message) =>
        message.tool_calls ? { ...message, id: `${message.id}-renamed`, metadata: nested(15_000) } : message,
      ),
  })
  const provider = new ScriptedProvider([{ toolCalls: [{ id: "c1", name: "first", arguments: {} }] }, { text: "done" }])
  await using(
    spindleDriver,
    { provider, tools: { first: stubTool("First", "one") }, hooks: [hook], prompt: { hooks: ["deep"] } },
    async (session, thread) => {
      const outcome = await session.send(thread, "go")
      expect(outcome.status).toBe("idle")
      expect(provider.requests).toHaveLength(2)
    },
  )
})
