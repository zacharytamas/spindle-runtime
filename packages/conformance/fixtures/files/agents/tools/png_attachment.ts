import { defineTool } from "@standardagents/spec"
import { png, pngSha256 } from "../../png.ts"

export default defineTool({
  description: "Return a PNG attachment and its SHA-256 digest",
  execute: async () => ({ status: "success" as const, result: pngSha256, attachments: [png] }),
})
