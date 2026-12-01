import { defineTool } from "@standardagents/spec"

// M3a-2 lane 6. Writes a file at /attachments, so a later new attachment cannot be stored below it.
export default defineTool({
  description: "Write a file at /attachments",
  execute: async (state) => {
    const record = await state.writeFile("/attachments", "in the way", "text/plain")
    return { status: "success", result: JSON.stringify(record) }
  },
})
