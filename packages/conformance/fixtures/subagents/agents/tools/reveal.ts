import { defineTool } from "@standardagents/spec"
import { z } from "zod"

export default defineTool({
  description: "Report the child's own token",
  args: z.object({ via: z.enum(["notify", "status", "stop"]) }),
  execute: async (state, { via }) => {
    const token = await state.env("TOKEN")
    if (via === "notify") {
      await state.notifyParent(token)
    }
    if (via === "status") {
      await state.setStatus(token)
    }
    if (via === "stop") {
      await state.stopSession({ result: token, notifyParent: token, status: token })
    }
    return { status: "success", result: "reported" }
  },
})
