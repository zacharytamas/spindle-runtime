import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "assistant",
  toolDescription: "A test assistant with file tools",
  model: "lane",
  prompt: "You are a test assistant. Use the file tools when the user asks you to.",
  tools: ["write_read", "oversized_write"],
})
