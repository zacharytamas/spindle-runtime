import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { PlatformLive } from "#platform"

const directive = new RegExp(`(?:^|[^\\w])${"@effect"}-diagnostics(?:-next-line)?\\b`, "u")
const sourceExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"])
const skippedDirectories = new Set(["node_modules", "dist", ".git"])

const suppressionLines = (source: string): readonly number[] =>
  source.split("\n").flatMap((line, index) => (directive.test(line) ? [index + 1] : []))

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

describe("Effect diagnostic suppression ban", () => {
  it("detects inline, next-line, and block suppression directives", () => {
    const tag = `${"@effect"}-diagnostics`
    const samples = [
      `// ${tag} floatingEffect:off`,
      `// ${tag}-next-line missingConcurrencyOption:off`,
      `/* ${tag} returnEffectInGen:warning */`,
      `/** ${tag} globalDateInEffect:off */`,
    ]
    for (const sample of samples) {
      expect(suppressionLines(sample)).toStrictEqual([1])
    }
    expect(suppressionLines("const clean = Effect.succeed(1)")).toStrictEqual([])
  })

  it.effect("forbids Effect diagnostic suppression comments across the workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL("../../../../", import.meta.url))
      const files = [...(yield* collectSources(path.join(root, "packages"))), path.join(root, "vitest.config.ts")]
      const findings = yield* Effect.forEach(
        files,
        (file) =>
          Effect.map(fs.readFileString(file), (source) =>
            suppressionLines(source).map((line) => `${path.relative(root, file)}:${line}`),
          ),
        { concurrency: "unbounded" },
      )
      expect(findings.flat()).toStrictEqual([])
    }).pipe(Effect.provide(PlatformLive)),
  )
})
