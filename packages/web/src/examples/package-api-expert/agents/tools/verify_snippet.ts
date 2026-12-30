import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { getTargetRepo } from "../../lib/package-fs.ts"
import { typecheckSnippet } from "../../lib/typecheck.ts"

export default defineTool({
  description: "Typecheck a TypeScript usage snippet against the installed node_modules of the target repository.",
  args: z.object({
    code: z.string().min(1).describe("Complete TypeScript snippet to compile with strict mode"),
  }),
  execute: async (state, { code }) => {
    const check = typecheckSnippet(code, getTargetRepo(state))
    if (!check.ok) {
      return {
        status: "error",
        result: JSON.stringify({
          verified: false,
          snippetHash: check.snippetHash,
          diagnostics: check.diagnostics,
        }),
      }
    }
    const existing = (await state.getValue<string[]>("verified_hashes")) ?? []
    if (!existing.includes(check.snippetHash)) {
      await state.setValue("verified_hashes", [...existing, check.snippetHash])
    }
    return {
      status: "success",
      result: JSON.stringify({
        verified: true,
        snippetHash: check.snippetHash,
      }),
    }
  },
})
