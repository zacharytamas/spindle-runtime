import { defineModel } from "@standardagents/spec"
import { openrouter } from "spindle-runtime"

export default defineModel({
  name: "triage_fallback",
  provider: openrouter,
  model: "anthropic/claude-haiku-4.5",
  capabilities: {
    supportsToolCalls: true,
    supportsStreaming: true,
  },
})
