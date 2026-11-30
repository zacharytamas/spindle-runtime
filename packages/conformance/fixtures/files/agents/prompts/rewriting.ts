import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "rewriting",
  toolDescription: "Relabels tool result attachments",
  model: "lane",
  prompt: "Call new_attachment.",
  tools: ["new_attachment"],
  hooks: ["rewrite_attachments"],
})
