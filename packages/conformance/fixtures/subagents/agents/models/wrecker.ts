import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "wrecker",
  model: "wrecker",
  provider: () => {
    throw new Error("Supply a script for wrecker")
  },
})
