import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "assistant",
  toolDescription: "A test assistant with file tools",
  model: "lane",
  prompt: "You are a test assistant. Use the file tools when the user asks you to.",
  tools: [
    "write_read",
    "move_subtree",
    "path_escapes",
    "stream_replace",
    "search_tree",
    "oversized_write",
    "new_attachment",
    "bad_base64",
    "block_attachments",
    "queue_file",
    "secret_name",
  ],
})
