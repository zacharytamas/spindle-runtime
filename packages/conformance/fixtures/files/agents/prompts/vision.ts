import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "vision",
  toolDescription: "Returns an image",
  model: "vision",
  prompt: "Use the image tool when asked.",
  tools: ["png_attachment", "replace_attachments", "noop", "error_image"],
})
