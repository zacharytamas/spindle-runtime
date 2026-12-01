import { defineTool } from "@standardagents/spec"

// M3a-2 lane 8. The attachment's name is the FILE_SECRET value, and it queues one too, so the lane can check that no
// messages, files, or queue column holds the secret.
export default defineTool({
  description: "Return and queue attachments named by a secret",
  variables: [{ name: "FILE_SECRET", type: "secret", required: true, description: "A secret used as a file name" }],
  execute: async (state) => {
    const name = `${await state.env("FILE_SECRET")}.txt`
    await state.queueMessage({
      role: "user",
      content: "queued secret file",
      attachments: [{ name, mimeType: "text/plain", data: "aGVsbG8=" }],
    })
    return { status: "success", result: "named", attachments: [{ name, mimeType: "text/plain", data: "aGVsbG8=" }] }
  },
})
