import { defineAgent } from "@standardagents/spec"

export default defineAgent({ name: "blind_prefilter", sideA: { prompt: "blind_prefilter" }, sideB: { human: true } })
