import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "researcher",
  model: "researcher",
  provider: () => {
    throw new Error("Supply a script for researcher")
  },
})
