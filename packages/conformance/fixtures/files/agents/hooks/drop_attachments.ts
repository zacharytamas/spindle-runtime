import { defineHook } from "@standardagents/spec"

// M3a-2 lane 3. Removes every attachment of a tool result before it is stored.
export default defineHook({
  hook: "before_create_message",
  id: "drop_attachments",
  execute: async (_state, message) => (message.role === "tool" ? { ...message, attachments: [] } : message),
})
