import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "reviewer",
  model: "reviewer",
  provider: () => {
    throw new Error("Supply a script for reviewer")
  },
})
