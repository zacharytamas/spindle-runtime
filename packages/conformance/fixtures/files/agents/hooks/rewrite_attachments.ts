import { defineHook } from "@standardagents/spec"

// M3a-2 lane 4. Sets each attachment's size to 1 and its name to renamed.png. The store keeps the name and restores
// the size from the bytes.
export default defineHook({
  hook: "before_create_message",
  id: "rewrite_attachments",
  execute: async (_state, message) =>
    message.role === "tool" && message.attachments
      ? { ...message, attachments: message.attachments.map((ref) => ({ ...ref, size: 1, name: "renamed.png" })) }
      : message,
})
