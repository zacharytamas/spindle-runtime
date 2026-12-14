import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { PlatformLive } from "#platform"
import { DEFAULT_STEP_CAP, DEFAULT_TURN_CAP } from "#runtime/execution/step.ts"

const magicCap = /\b(?:turnCap|stepCap)\s*\?\?\s*1000\b/u
const skippedDirectories = new Set(["node_modules", "dist", ".git"])
const sourceExtensions = new Set([".ts", ".tsx", ".mts", ".cts"])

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

const magicSites = (source: string): readonly number[] =>
  source.split("\n").flatMap((line, index) => (magicCap.test(line) ? [index + 1] : []))

describe("default turnCap and stepCap", () => {
  it("names the shared defaults that prepareSteps must use", () => {
    expect(DEFAULT_TURN_CAP).toBe(1000)
    expect(DEFAULT_STEP_CAP).toBe(1000)
  })

  it("detects a magic turnCap or stepCap default of 1000", () => {
    expect(magicSites("options.turnCap ?? 1000")).toStrictEqual([1])
    expect(magicSites("options.stepCap ?? 1000")).toStrictEqual([1])
    expect(magicSites("const turnCap = options.turnCap ?? DEFAULT_TURN_CAP")).toStrictEqual([])
    expect(magicSites("const stepCap = options.stepCap ?? DEFAULT_STEP_CAP")).toStrictEqual([])
    expect(magicSites("export const DEFAULT_TURN_CAP = 1000")).toStrictEqual([])
  })

  it.effect("forbids turnCap ?? 1000 and stepCap ?? 1000 under packages/runtime/src", () =>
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
            return magicSites(source).map((line) => `${relative}:${line}`)
          }),
        { concurrency: "unbounded" },
      )
      expect(findings.flat()).toStrictEqual([])
    }).pipe(Effect.provide(PlatformLive)),
  )
})
