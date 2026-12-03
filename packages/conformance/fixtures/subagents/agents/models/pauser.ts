import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "pauser",
  model: "pauser",
  provider: () => {
    throw new Error("Supply a script for pauser")
  },
})
