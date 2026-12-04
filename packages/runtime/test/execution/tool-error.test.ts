import { defineTool } from "@standardagents/spec"
import { expect, it } from "vitest"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { stubTool, toolResults, using } from "#conformance/scenarios/harness.ts"
import { spindleDriver } from "#runtime/test/spindle-driver.ts"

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

it("keeps valid file references and reports malformed attachments on the stored result", async () => {
  const ref = { type: "file" as const, id: "f", path: "/f", name: "sample", mimeType: "text/plain", size: 1 }
  const files = defineTool({
    description: "Returns sample file references",
    execute: async () =>
      ({
        status: "success",
        result: "files",
        attachments: [
          { ...ref, label: "extra" },
          { ...ref, size: { value: 1 } },
          { ...ref, description: 5 },
        ],
      }) as never,
  })
  const provider = new ScriptedProvider([
    { toolCalls: [{ id: "call", name: "files", arguments: {} }] },
    { text: "done" },
  ])
  await using(spindleDriver, { provider, tools: { files } }, async (session, thread) => {
    await (await session.state(thread)).writeFile(ref.path, "f", ref.mimeType)
    expect((await session.send(thread, "go")).reason).toBe("stop_on_response")
    const [result] = toolResults(await session.messages(thread))
    // The store gives a reference the id of its file's content, which no ThreadState method reports.
    expect(result?.attachments).toEqual([{ ...ref, id: expect.any(String) }])
    expect(result?.tool_status).toBe("error")
    expect(result?.content).toContain("dropped 2 attachments")
  })
})
