import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { getTargetRepo, listDeclarationFiles, resolveInstalledPackage } from "../../lib/package-fs.ts"

export default defineTool({
  description: "Inspect an installed package version, exports map, and sample TypeScript declaration files.",
  args: z.object({
    packageName: z.string().describe("Installed npm package name such as effect, zod, or @standardagents/spec"),
  }),
  execute: async (state, { packageName }) => {
    const pkg = resolveInstalledPackage(packageName, getTargetRepo(state))
    if (pkg === null) {
      return { status: "error", result: `Package ${packageName} is not installed in the target repository.` }
    }
    const rawExports = pkg.packageJson.exports
    const exportKeys =
      rawExports !== null && typeof rawExports === "object" && !Array.isArray(rawExports)
        ? Object.keys(rawExports as Record<string, unknown>).slice(0, 60)
        : []
    const declarationFiles = listDeclarationFiles(pkg.rootDir, 40)
    return {
      status: "success",
      result: JSON.stringify({
        packageName: pkg.name,
        version: pkg.version,
        types: typeof pkg.packageJson.types === "string" ? pkg.packageJson.types : null,
        exportKeys,
        sampleDeclarationFiles: declarationFiles,
      }),
    }
  },
})
