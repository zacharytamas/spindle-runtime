import { defineTool } from "@standardagents/spec"

// M3a-2 lane 7. Queues a user message with a new file of five bytes, "hello".
export default defineTool({
  description: "Queue a message with a new file",
  execute: async (state) => {
    await state.queueMessage({
      role: "user",
      content: "queued with a file",
      attachments: [{ name: "queued.txt", mimeType: "text/plain", data: "aGVsbG8=" }],
    })
    return { status: "success", result: "queued" }
  },
})
