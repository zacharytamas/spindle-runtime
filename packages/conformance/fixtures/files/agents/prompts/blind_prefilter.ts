import { definePrompt } from "@standardagents/spec"

// M3a-3 lane 10. A hook adds an image for a model without supportsImages.
export default definePrompt({
  name: "blind_prefilter",
  toolDescription: "Gets an image from a hook",
  model: "lane",
  prompt: "Describe the picture.",
  hooks: ["prefilter_image"],
})
