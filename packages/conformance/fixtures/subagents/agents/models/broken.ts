import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "broken",
  model: "broken",
  provider: () => {
    throw new Error("Supply a script for broken")
  },
})
