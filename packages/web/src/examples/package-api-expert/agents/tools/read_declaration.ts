import { readFileSync } from "node:fs"
import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { getTargetRepo, resolveDeclarationPath, resolveInstalledPackage } from "../../lib/package-fs.ts"

const MAX_WINDOW = 150

export default defineTool({
  description: "Read a numbered slice of a TypeScript declaration file inside an installed package.",
  args: z.object({
    packageName: z.string().describe("Installed npm package name"),
    relativePath: z.string().describe("Relative declaration path such as dist/index.d.ts"),
    startLine: z.number().int().min(1).optional().describe("1-based starting line number (default 1)"),
    endLine: z.number().int().min(1).optional().describe("1-based inclusive ending line number (max 150 lines)"),
  }),
  execute: async (state, { packageName, relativePath, startLine = 1, endLine }) => {
    if (endLine !== undefined && endLine < startLine) {
      return { status: "error", result: "endLine must be greater than or equal to startLine." }
    }
    const pkg = resolveInstalledPackage(packageName, getTargetRepo(state))
    if (pkg === null) {
      return { status: "error", result: `Package ${packageName} is not installed in the target repository.` }
    }
    const fullPath = resolveDeclarationPath(pkg.rootDir, relativePath)
    if (fullPath === null) {
      return { status: "error", result: `Declaration file ${relativePath} was not found inside ${pkg.name}.` }
    }
    const lines = readFileSync(fullPath, "utf8").split("\n")
    const clampedStart = Math.min(startLine, Math.max(1, lines.length))
    const clampedEnd = Math.min(endLine ?? clampedStart + MAX_WINDOW - 1, clampedStart + MAX_WINDOW - 1, lines.length)
    const slice = lines
      .slice(clampedStart - 1, clampedEnd)
      .map((line, offset) => `${clampedStart + offset}: ${line}`)
      .join("\n")

    const previousBytes = await state.getValue<number>("declaration_bytes_read")
    await state.setValue("declaration_bytes_read", (previousBytes ?? 0) + Buffer.byteLength(slice, "utf8"))

    return {
      status: "success",
      result: JSON.stringify({
        packageName: pkg.name,
        relativePath,
        startLine: clampedStart,
        endLine: clampedEnd,
        totalLines: lines.length,
        content: slice,
      }),
    }
  },
})
