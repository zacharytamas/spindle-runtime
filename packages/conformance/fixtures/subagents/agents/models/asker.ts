import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "asker",
  model: "asker",
  provider: () => {
    throw new Error("Supply a script for asker")
  },
})
