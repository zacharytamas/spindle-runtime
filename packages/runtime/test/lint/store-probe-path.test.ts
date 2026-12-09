import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { PlatformLive } from "#platform"

const script = `scripts/${"store-probe"}.ts`
const clone = new RegExp(
  String.raw`new\s+URL\s*\(\s*(['"${"`"}])[^'"${"`"}]*${script.replace(".", String.raw`\.`)}\1`,
  "u",
)
const skippedDirectories = new Set(["node_modules", "dist", ".git"])
const sourceExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"])
const allowed = "packages/runtime/test/cli/processes.ts"

const collectSources = (root: string): Effect.Effect<readonly string[], unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const entries = yield* fs.readDirectory(root)
    const found: string[] = []
    for (const entry of entries) {
      if (skippedDirectories.has(entry)) {
        continue
      }
      const full = path.join(root, entry)
      const info = yield* fs.stat(full)
      if (info.type === "Directory") {
        found.push(...(yield* collectSources(full)))
      } else if (sourceExtensions.has(path.extname(entry))) {
        found.push(full)
      }
    }
    return found
  })

const cloneSites = (source: string): readonly number[] =>
  source.split("\n").flatMap((line, index) => (clone.test(line) ? [index + 1] : []))

describe("shared storeProbe path", () => {
  it("detects a relative new URL clone of scripts/store-probe.ts", () => {
    const path = `../../${script}`
    expect(cloneSites(`const probe = new URL("${path}", import.meta.url).pathname`)).toStrictEqual([1])
    expect(cloneSites(`const probe = new URL('${path}', import.meta.url).pathname`)).toStrictEqual([1])
    expect(cloneSites(`export const storeProbe = source("../../${script}")`)).toStrictEqual([])
    expect(cloneSites('import { storeProbe } from "#runtime/test/cli/processes.ts"')).toStrictEqual([])
  })

  it.effect("forbids resolving scripts/store-probe.ts outside cli/processes.ts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL("../../../../", import.meta.url))
      const files = yield* collectSources(path.join(root, "packages/runtime/test"))
      const findings = yield* Effect.forEach(
        files,
        (file) =>
          Effect.map(fs.readFileString(file), (source) => {
            const relative = path.relative(root, file)
            if (relative === allowed) {
              return []
            }
            return cloneSites(source).map((line) => `${relative}:${line}`)
          }),
        { concurrency: "unbounded" },
      )
      expect(findings.flat()).toStrictEqual([])
    }).pipe(Effect.provide(PlatformLive)),
  )
})
