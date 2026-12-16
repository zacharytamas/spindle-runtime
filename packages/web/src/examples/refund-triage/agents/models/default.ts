import { defineModel } from "@standardagents/spec"
import { openrouter } from "spindle-runtime"

const optionalNumber = (value: string | undefined): number | undefined => {
  if (value === undefined || value === "") {
    return undefined
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

export default defineModel({
  name: "default",
  provider: openrouter,
  model: process.env.MODEL_ID ?? "openai/gpt-4.1-mini",
  inputPrice: optionalNumber(process.env.MODEL_INPUT_PRICE),
  outputPrice: optionalNumber(process.env.MODEL_OUTPUT_PRICE),
  cachedPrice: optionalNumber(process.env.MODEL_CACHED_PRICE),
  capabilities: {
    supportsToolCalls: true,
    supportsStreaming: true,
  },
})
