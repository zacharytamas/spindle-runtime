import { defineModel } from "@standardagents/spec"
import { openrouter } from "spindle-runtime"

export default defineModel({
  name: "lead_model",
  provider: openrouter,
  model: "lead-model",
  capabilities: {
    supportsToolCalls: true,
    supportsStreaming: true,
  },
})
