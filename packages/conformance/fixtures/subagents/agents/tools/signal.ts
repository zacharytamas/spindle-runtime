import { defineTool } from "@standardagents/spec"
import { z } from "zod"

export default defineTool({
  description: "Notify the parent, set a status, or close the session",
  args: z.object({
    notify: z.string().optional(),
    status: z.string().optional(),
    stop: z
      .object({ result: z.string().optional(), notifyParent: z.string().optional(), status: z.string().optional() })
      .optional(),
  }),
  execute: async (state, { notify, status, stop }) => {
    if (notify !== undefined) {
      await state.notifyParent(notify)
    }
    if (status !== undefined) {
      await state.setStatus(status)
    }
    if (stop !== undefined) {
      await state.stopSession({
        ...(stop.result !== undefined && { result: stop.result }),
        ...(stop.status !== undefined && { status: stop.status }),
        ...(stop.notifyParent !== undefined && { notifyParent: stop.notifyParent }),
      })
    }
    return { status: "success", result: "sent" }
  },
})
