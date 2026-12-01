import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "vision_error",
  toolDescription: "Returns an image",
  model: "vision",
  prompt: "Use the image tool when asked.",
  tools: ["error_image"],
})
