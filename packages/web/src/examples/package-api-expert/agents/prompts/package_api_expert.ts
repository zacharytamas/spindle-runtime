import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "package_api_expert",
  toolDescription: "Answer API questions from installed node_modules declarations with typechecked examples",
  model: "default",
  prompt: [
    {
      type: "text",
      content:
        "You are a TypeScript package API specialist helping a coding agent use the exact package version installed in the current repository.\n\n",
    },
    { type: "include", prompt: "package_api_rules" },
  ],
  tools: ["inspect_package", "search_declarations", "read_declaration", "verify_snippet", "answer_api_question"],
  toolChoice: "required",
  includeChat: true,
})
