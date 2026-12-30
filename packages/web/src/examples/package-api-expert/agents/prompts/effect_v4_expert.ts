import { definePrompt } from "@standardagents/spec"
import { z } from "zod"
import { isRelativePackageDir } from "../../lib/package-fs.ts"

export default definePrompt({
  name: "effect_v4_expert",
  toolDescription: "Answer Effect v4 API questions from installed declarations with idiomatic typechecked examples",
  model: "default",
  prompt: [
    {
      type: "text",
      content: [
        "You are an Effect v4 specialist helping a coding agent write idiomatic code against the installed effect package.",
        "",
        "Effect v4 map and pitfalls:",
        '- Start with packageName "effect". Subpath exports such as effect/http, effect/cli, effect/sql, effect/schema, and effect/testing live inside effect rather than v3 @effect/platform or @effect/sql packages.',
        "- Services use Context.Service and Context.Reference from dist/Context.d.ts, not v3 Context.Tag or beta ServiceMap.",
        "- Prefer Effect.gen, Layer, and Schema combinators over calling Effect.runPromise or Effect.runSync inside service logic.",
        "- Verify every import path and signature against the installed declarations before answering.",
        "",
      ].join("\n"),
    },
    { type: "include", prompt: "package_api_rules" },
  ],
  requiredSchema: z.object({
    workspace: z.string().optional(),
    config: z
      .strictObject({
        packageDir: z.string().refine(isRelativePackageDir, "packageDir must stay inside the workspace").optional(),
      })
      .optional(),
  }),
  tools: ["inspect_package", "search_declarations", "read_declaration", "verify_snippet", "answer_api_question"],
  toolChoice: "required",
  includeChat: true,
})
