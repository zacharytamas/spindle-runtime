import { readFileSync } from "node:fs"
import path from "node:path"
import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { getTargetRepo, listDeclarationFiles, resolveInstalledPackage } from "../../lib/package-fs.ts"

const MAX_MATCHES = 30
const MAX_PER_FILE_MULTI = 5
const MAX_LINE_CHARS = 180
const EXPORT_LINE_RE = /^\s*export\b/u

interface MatchEntry {
  readonly file: string
  readonly line: number
  readonly text: string
}

export default defineTool({
  description:
    "Search TypeScript declaration files inside an installed package. Prioritizes top-level export declarations over comments and internal files.",
  args: z.object({
    packageName: z.string().describe("Installed npm package name"),
    query: z.string().min(1).describe("Case-insensitive symbol name or substring to search for"),
    pathPrefix: z
      .string()
      .optional()
      .describe(
        "Optional relative file or folder prefix such as dist/Effect.d.ts or dist/http. Omit to search across the package.",
      ),
  }),
  execute: async (state, { packageName, query, pathPrefix }) => {
    const pkg = resolveInstalledPackage(packageName, getTargetRepo(state))
    if (pkg === null) {
      return { status: "error", result: `Package ${packageName} is not installed in the target repository.` }
    }
    const needle = query.toLowerCase()
    const prefix = pathPrefix?.trim().replaceAll("\\", "/")
    const files = listDeclarationFiles(pkg.rootDir).filter((file) => !prefix || file.startsWith(prefix))
    const singleFile = files.length === 1
    const perFileCap = singleFile ? MAX_MATCHES : MAX_PER_FILE_MULTI

    const exportMatches: MatchEntry[] = []
    const otherMatches: MatchEntry[] = []
    let dropped = false

    for (const file of files) {
      if (exportMatches.length >= MAX_MATCHES && dropped) {
        break
      }
      const lines = readFileSync(path.join(pkg.rootDir, file), "utf8").split("\n")
      let fileExports = 0
      let fileOthers = 0
      for (let index = 0; index < lines.length; index += 1) {
        const lineText = lines[index] ?? ""
        if (!lineText.toLowerCase().includes(needle)) {
          continue
        }
        const entry: MatchEntry = {
          file,
          line: index + 1,
          text: lineText.trim().slice(0, MAX_LINE_CHARS),
        }
        if (EXPORT_LINE_RE.test(lineText)) {
          if (fileExports < perFileCap && exportMatches.length < MAX_MATCHES) {
            exportMatches.push(entry)
            fileExports += 1
          } else {
            dropped = true
          }
        } else if (fileOthers < perFileCap && otherMatches.length < MAX_MATCHES) {
          otherMatches.push(entry)
          fileOthers += 1
        } else {
          dropped = true
        }
      }
    }

    const combined = [...exportMatches, ...otherMatches].slice(0, MAX_MATCHES)
    const truncated = dropped || exportMatches.length + otherMatches.length > MAX_MATCHES
    const payload = JSON.stringify({
      packageName: pkg.name,
      version: pkg.version,
      truncated,
      matches: combined,
    })

    const previousBytes = await state.getValue<number>("declaration_bytes_read")
    await state.setValue("declaration_bytes_read", (previousBytes ?? 0) + Buffer.byteLength(payload, "utf8"))

    return {
      status: "success",
      result: payload,
    }
  },
})
