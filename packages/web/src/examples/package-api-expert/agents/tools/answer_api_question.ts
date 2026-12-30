import { readFileSync } from "node:fs"
import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import {
  extractImportSpecifiers,
  getTargetRepo,
  hashSnippet,
  resolveDeclarationPath,
  resolveInstalledPackage,
  snippetImportsPackage,
} from "../../lib/package-fs.ts"

export default defineTool({
  description:
    "Return the verified API answer and end the session. Requires prior verify_snippet success and real citations.",
  args: z.object({
    packageName: z.string().describe("Installed npm package name"),
    packageVersion: z.string().describe("Installed package version from inspect_package"),
    symbols: z.array(z.string().min(1)).min(1).describe("Exported symbol names demonstrated"),
    citations: z
      .array(
        z.object({
          file: z.string().describe("Relative path inside the package such as dist/index.d.ts"),
          line: z.number().int().min(1).describe("1-based line number in the declaration file"),
          note: z.string().describe("What this declaration line defines"),
        }),
      )
      .min(1),
    snippet: z.string().min(1).describe("Exact TypeScript snippet that passed verify_snippet"),
    explanation: z.string().min(1).describe("Short guidance for the calling coding agent"),
  }),
  execute: async (state, args) => {
    const reject = (reason: string) => ({ status: "error" as const, result: reason })

    const pkg = resolveInstalledPackage(args.packageName, getTargetRepo(state))
    if (pkg === null) {
      return reject(`Package ${args.packageName} is not installed in the target repository.`)
    }
    if (args.packageVersion.trim() !== pkg.version) {
      return reject(`Expected packageVersion ${pkg.version} for ${pkg.name}, got ${args.packageVersion}.`)
    }
    if (!snippetImportsPackage(args.snippet, pkg.name)) {
      return reject(`Snippet must import from ${pkg.name} or one of its subpaths.`)
    }

    const verifiedHashes = (await state.getValue<string[]>("verified_hashes")) ?? []
    const snippetHash = hashSnippet(args.snippet)
    if (!verifiedHashes.includes(snippetHash)) {
      return reject("Run verify_snippet on this exact snippet and fix all TypeScript diagnostics before answering.")
    }

    for (const citation of args.citations) {
      const fullPath = resolveDeclarationPath(pkg.rootDir, citation.file)
      if (fullPath === null) {
        return reject(`Citation file ${citation.file} does not exist inside ${pkg.name}.`)
      }
      const lineCount = readFileSync(fullPath, "utf8").split("\n").length
      if (citation.line > lineCount) {
        return reject(`Citation ${citation.file}:${citation.line} exceeds line count (${lineCount}).`)
      }
    }

    const imports = extractImportSpecifiers(args.snippet)
    const brief = [
      `${pkg.name}@${pkg.version}`,
      `Imports: ${imports.join(", ")}`,
      `Symbols: ${args.symbols.join(", ")}`,
      `Citations: ${args.citations.map((c) => `${c.file}:${c.line}`).join(", ")}`,
      "",
      args.explanation,
      "",
      "```ts",
      args.snippet.trim(),
      "```",
    ].join("\n")

    const answer = {
      packageName: pkg.name,
      packageVersion: pkg.version,
      imports,
      symbols: args.symbols,
      citations: args.citations,
      snippet: args.snippet,
      explanation: args.explanation,
      brief,
    }
    await state.setValue("answer", answer)
    await state.stopSession({ result: brief })

    return {
      status: "success",
      result: brief,
    }
  },
})
