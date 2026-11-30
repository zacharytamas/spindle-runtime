import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "dropping",
  toolDescription: "Stores tool results without their attachments",
  model: "lane",
  prompt: "Call new_attachment.",
  tools: ["new_attachment"],
  hooks: ["drop_attachments"],
})
