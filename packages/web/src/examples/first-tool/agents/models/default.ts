import { defineModel } from "@standardagents/spec"
import { openrouter } from "spindle-runtime"

export default defineModel({
  name: "default",
  provider: openrouter,
  model: process.env.MODEL_ID ?? "openai/gpt-4.1-mini",
  capabilities: {
    supportsToolCalls: true,
    supportsStreaming: true,
  },
})
