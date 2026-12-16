import { defineModel } from "@standardagents/spec"
import { openrouter } from "spindle-runtime"

export default defineModel({
  name: "researcher_model",
  provider: openrouter,
  model: "researcher-model",
  capabilities: {
    supportsToolCalls: true,
    supportsStreaming: true,
  },
})
