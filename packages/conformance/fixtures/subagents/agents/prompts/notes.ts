import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "notes",
  model: "notes",
  toolDescription: "Runs notes",
  variables: [{ name: "WORK_ID", type: "text", required: false, description: "Work notebook" }],
  prompt: [
    { type: "text", content: "Notebook " },
    { type: "env", property: "WORK_ID" },
  ],
  tools: ["read_work_id", "tree", "read_arguments", "pause_step", "hold", "end_session"],
})
