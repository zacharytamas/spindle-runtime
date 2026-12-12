import { defineProvider, providerEnv } from "@standardagents/spec"
import { openaiCompatible } from "spindle-runtime"

// This fixture uses the OpenAI-compatible endpoint configured for live tests.
export default defineProvider({
  name: "spindle_test",
  baseProvider: openaiCompatible,
  config: {
    baseUrl: providerEnv("SPINDLE_TEST_BASE_URL", { valueType: "url", required: true }),
    apiKey: providerEnv("SPINDLE_TEST_API_KEY", { valueType: "secret" }),
  },
})
