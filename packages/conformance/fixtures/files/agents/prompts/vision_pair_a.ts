import { definePrompt } from "@standardagents/spec"

// M3a-3 lane 9, side A. Its queued message is its own, so its request shows the PNG's description.
export default definePrompt({
  name: "vision_pair_a",
  toolDescription: "Queues a message with a PNG",
  model: "vision",
  prompt: "Queue the picture.",
  tools: ["queue_png"],
  includeChat: true,
})
