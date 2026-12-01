import { definePrompt } from "@standardagents/spec"

// M3a-3 lane 3. The vision prompt on the lane model, which does not set supportsImages.
export default definePrompt({
  name: "blind",
  toolDescription: "Returns an image to a model without vision",
  model: "lane",
  prompt: "Use the image tool when asked.",
  tools: ["png_attachment", "replace_attachments", "noop", "error_image"],
})
