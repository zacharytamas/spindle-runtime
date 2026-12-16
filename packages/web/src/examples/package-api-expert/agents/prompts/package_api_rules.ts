import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "package_api_rules",
  toolDescription: "Verification workflow for inspecting installed npm TypeScript declarations",
  model: "default",
  prompt: [
    "Follow this workflow for every API question:",
    "1. Call inspect_package first to read the installed version, exports map, and top-level declaration files.",
    "2. Call search_declarations with the exact symbol name (leave pathPrefix omitted first, or pass one specific file such as dist/Effect.d.ts). When you need more context, call read_declaration in one 100-to-150-line window rather than many small slices.",
    "3. Aim to call verify_snippet by step 4 with a concise TypeScript usage snippet, then use any compiler diagnostic to refine it until verified: true.",
    "4. Call answer_api_question with the exact verified snippet, the exact installed packageVersion, real declaration file:line citations, and a brief explanation.",
    "5. Never use @ts-ignore, @ts-expect-error, @ts-nocheck, or any in your snippet.",
  ].join("\n"),
})
