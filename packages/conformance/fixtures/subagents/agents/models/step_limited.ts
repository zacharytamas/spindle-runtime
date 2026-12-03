import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "step_limited",
  model: "step_limited",
  provider: () => {
    throw new Error("Supply a script for step_limited")
  },
})
