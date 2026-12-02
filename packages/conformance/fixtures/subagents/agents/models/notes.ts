import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "notes",
  model: "notes",
  provider: () => {
    throw new Error("Supply a script for notes")
  },
})
