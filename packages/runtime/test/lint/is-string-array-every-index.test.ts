import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { PlatformLive } from "#platform"

const declaration = /^\s*const isStringArray\s*=/
const skippedDirectories = new Set(["node_modules", "dist", ".git"])
const sourceExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"])

const collectSources = (
  root: string,
): Effect.Effect<ReadonlyArray<string>, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const entries = yield* fs.readDirectory(root)
    const found: Array<string> = []
    for (const entry of entries) {
      if (skippedDirectories.has(entry)) continue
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

// A local isStringArray must call everyIndex in the next few lines so sparse arrays cannot pass.
const usesEveryIndex = (source: string, start: number): boolean => {
  const lines = source.split("\n").slice(start - 1, start + 5)
  return lines.some((line) => /\beveryIndex\s*\(/.test(line))
}

describe("isStringArray uses everyIndex", () => {
  it("rejects the historical Array.every form and a hand-rolled Object.hasOwn loop", () => {
    const everyForm = [
      "const isStringArray = (value: unknown): value is Array<string> =>",
      '  Array.isArray(value) && value.every((item) => typeof item === "string")',
    ].join("\n")
    const loopForm = [
      "const isStringArray = (value: unknown): value is Array<string> => {",
      "  if (!Array.isArray(value)) return false",
      "  for (let index = 0; index < value.length; index++) {",
      '    if (!Object.hasOwn(value, index) || typeof value[index] !== "string") return false',
      "  }",
      "  return true",
      "}",
    ].join("\n")
    const good = [
      "const isStringArray = (value: unknown): value is Array<string> =>",
      '  Array.isArray(value) && everyIndex(value, (item) => typeof item === "string")',
    ].join("\n")
    expect(usesEveryIndex(everyForm, 1)).toBe(false)
    expect(usesEveryIndex(loopForm, 1)).toBe(false)
    expect(usesEveryIndex(good, 1)).toBe(true)
  })

  it.effect("requires every local isStringArray under packages/runtime/src to call everyIndex", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL("../../../../", import.meta.url))
      const files = yield* collectSources(path.join(root, "packages/runtime/src"))
      const findings = yield* Effect.forEach(
        files,
        (file) =>
          Effect.map(fs.readFileString(file), (source) => {
            const relative = path.relative(root, file)
            return source.split("\n").flatMap((line, index) => {
              if (!declaration.test(line)) return []
              const at = index + 1
              return usesEveryIndex(source, at)
                ? []
                : [`${relative}:${at}: use everyIndex so sparse arrays cannot pass`]
            })
          }),
        { concurrency: "unbounded" },
      )
      expect(findings.flat()).toEqual([])
    }).pipe(Effect.provide(PlatformLive)),
  )
})
