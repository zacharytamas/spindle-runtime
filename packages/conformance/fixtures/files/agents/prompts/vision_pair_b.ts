import { definePrompt } from "@standardagents/spec"

// M3a-3 lane 9, side B. Side A's queued message reaches it as a user message with the PNG as an image part.
export default definePrompt({
  name: "vision_pair_b",
  toolDescription: "Looks at side A's picture",
  model: "vision",
  prompt: "Describe the picture.",
  includeChat: true,
})
