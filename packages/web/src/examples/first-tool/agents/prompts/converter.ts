import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "converter",
  toolDescription: "Convert temperatures with the convert_temp tool",
  model: "default",
  prompt: "You convert temperatures accurately. Always call convert_temp instead of doing mental math.",
  tools: ["convert_temp"],
  includeChat: true,
})
