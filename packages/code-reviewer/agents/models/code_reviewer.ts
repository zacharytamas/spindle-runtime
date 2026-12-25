import { defineModel } from "@standardagents/spec"
import { openaiCompatible } from "spindle-runtime/openai-compatible"

// The operator routes this model ID to a connection in their Spindle configuration. Another runtime supplies its own
// model definition under the same name.
export default defineModel({
  name: "code_reviewer",
  provider: openaiCompatible,
  model: "claude-opus-5-5",
  capabilities: { supportsToolCalls: true, supportsStreaming: true },
})
