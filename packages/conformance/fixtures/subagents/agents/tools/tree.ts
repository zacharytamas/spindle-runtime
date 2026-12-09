import { defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { z } from "zod"

export default defineTool({
  description: "Inspect or write through a thread handle",
  args: z.object({
    target: z.enum(["parent", "child", "self"]),
    reference: z.string().optional(),
    action: z.enum(["inspect", "queue", "inject", "set", "stop", "message"]),
    content: z.string().default(""),
  }),
  execute: async (state: ThreadState, { target, reference, action, content }) => {
    let handle: ThreadState | null
    if (target === "self") {
      handle = state
    } else if (target === "parent") {
      handle = await state.getParentThread()
    } else {
      handle = await state.getChildThread(reference ?? state.children[0]?.reference ?? "missing")
    }
    if (!handle) {
      return { status: "success", result: "null" }
    }
    switch (action) {
      case "inspect": {
        return {
          status: "success",
          result: JSON.stringify({
            id: handle.threadId,
            children: handle.children,
            arguments: handle.arguments,
            atRest: handle.execution === null,
          }),
        }
      }
      case "queue": {
        await handle.queueMessage({ role: "user", content })
        break
      }
      case "inject": {
        await handle.injectMessage({ role: "assistant", content })
        break
      }
      case "set": {
        await handle.setValue("relayed", content)
        break
      }
      case "stop": {
        await handle.stopSession()
        break
      }
      case "message": {
        return state.invokeTool("subagent_message", { agent: "researcher", reference: handle.threadId, content })
      }
      // no default
    }
    return { status: "success", result: "written" }
  },
})
