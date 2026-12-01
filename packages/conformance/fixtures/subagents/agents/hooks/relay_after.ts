import { defineHook } from "@standardagents/spec"
import { releaseProbe } from "../../relay-probe.ts"
export default defineHook({
  id: "relay_after",
  hook: "after_create_message",
  execute: async (parent, message) => {
    if (message.role === "user" && message.content === "check expired relay") await releaseProbe(parent)
  },
})
