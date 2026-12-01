import { definePrompt } from "@standardagents/spec"

// M3a-2 lane 9. Hands the thread to reviewer with the file that the call names.
export default definePrompt({
  name: "triage",
  toolDescription: "Hands files to the reviewer",
  model: "lane",
  prompt: "Hand the file to reviewer.",
  tools: [{ name: "reviewer", initAttachmentsProperty: "file" }],
})
