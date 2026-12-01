import { defineTool } from "@standardagents/spec"
import { png } from "../../png.ts"

// M3a-3 lane 9. Queues an assistant message, side A's own, that carries the PNG as a new file.
export default defineTool({
  description: "Queue an assistant message with a PNG",
  execute: async (state) => {
    await state.queueMessage({ role: "assistant", content: "Here is the picture.", attachments: [png] })
    return { status: "success", result: "queued" }
  },
})
