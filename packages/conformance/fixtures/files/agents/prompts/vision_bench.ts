import { definePrompt } from "@standardagents/spec"

// For step-probe: step-loop's bench on the vision model. includeChat sends the seeded rows, so selection reads them.
export default definePrompt({
  name: "vision_bench",
  toolDescription: "Calls a tool that returns at once",
  model: "vision",
  prompt: "Call noop.",
  tools: ["noop"],
  includeChat: true,
})
