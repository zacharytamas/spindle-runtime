import { defineTool } from "@standardagents/spec"
import { png } from "../../png.ts"

export default defineTool({
  description: "Return an error with a PNG attachment",
  execute: async () => ({ status: "error" as const, error: "Image processing failed", attachments: [png] }),
})
