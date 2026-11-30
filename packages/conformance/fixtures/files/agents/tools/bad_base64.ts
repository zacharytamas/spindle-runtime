import { defineTool } from "@standardagents/spec"

// M3a-2 lane 5. The data is not base64, so the result is stored as an error that names the file.
export default defineTool({
  description: "Return an attachment whose data is not base64",
  execute: async () => ({
    status: "success",
    result: "made bad.png",
    attachments: [{ name: "bad.png", mimeType: "image/png", data: "not base64!" }],
  }),
})
