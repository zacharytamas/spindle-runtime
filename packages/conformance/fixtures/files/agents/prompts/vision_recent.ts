import { definePrompt } from "@standardagents/spec"

// M3a-3 lane 4. Only the newest message may carry an image. Earlier turns stay in the request, so an older image shows
// as its description.
export default definePrompt({
  name: "vision_recent",
  toolDescription: "Returns an image and keeps one recent image",
  model: "vision",
  prompt: "Use the image tool when asked.",
  tools: ["png_attachment"],
  includeChat: true,
  includePastTools: true,
  recentImageThreshold: 1,
})
