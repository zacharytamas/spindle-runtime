import { defineTool } from "@standardagents/spec"
import { expect, it } from "vitest"
import { ScriptedProvider } from "../../../conformance/src/ScriptedProvider.ts"
import { stubTool, toolResults, using } from "../../../conformance/src/scenarios/harness.ts"
import { spindleDriver } from "../spindle-driver.ts"

it("stores a tool error and runs its sibling when reading the thrown Error's message throws", async () => {
  class UnreadableError extends Error {
    override get message(): string {
      throw new Error("message getter failed")
    }
  }
  const tools = {
    boom: defineTool({
      description: "Throws an unreadable error",
      execute: async () => {
        throw new UnreadableError()
      },
    }),
    fine: stubTool("Works", "fine"),
  }
  const provider = new ScriptedProvider([
    { toolCalls: ["boom", "fine"].map((name) => ({ id: `call_${name}`, name, arguments: {} })) },
    { text: "recovered" },
  ])
  await using(spindleDriver, { provider, tools }, async (session, thread) => {
    expect(await session.send(thread, "go")).toMatchObject({ reason: "stop_on_response", steps: 2 })
    expect(toolResults(await session.messages(thread))).toMatchObject([
      {
        tool_call_id: "call_boom",
        tool_status: "error",
        content: "Tool boom threw: The thrown value cannot be printed.",
      },
      { tool_call_id: "call_fine", tool_status: "success", content: "fine" },
    ])
  })
})
