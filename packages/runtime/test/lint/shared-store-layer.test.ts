import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { PlatformLive } from "#platform"

const localLayer = /^\s*const (?<name>storeAt|inMemory)\s*=/u
const skippedDirectories = new Set(["node_modules", "dist", ".git"])
const sourceExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"])
const allowed = new Set([
  "packages/runtime/test/store/contract-fixtures.ts",
  // Open M4-2 (#88) still owns this suite's store wiring; migrate after that lands.
  "packages/runtime/test/cli/queue.test.ts",
])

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

const localSites = (source: string): readonly string[] =>
  source.split("\n").flatMap((line, index) => {
    const match = localLayer.exec(line)
    return match ? [`${index + 1}:${match[1]}`] : []
  })

describe("shared storeAt and inMemory layers", () => {
  it("detects a local storeAt or inMemory layer helper", () => {
    expect(
      localSites(
        "const storeAt = (filename: string) => Layer.fresh(layer.pipe(Layer.provide(SqliteLive({ filename }))))",
      ),
    ).toStrictEqual(["1:storeAt"])
    expect(
      localSites('const inMemory = () => Layer.fresh(layer.pipe(Layer.provide(SqliteLive({ filename: ":memory:" }))))'),
    ).toStrictEqual(["1:inMemory"])
    expect(localSites('import { inMemory, storeAt } from "#runtime/test/store/contract-fixtures.ts"')).toStrictEqual([])
  })

  it.effect("forbids local storeAt or inMemory outside the shared fixture and the M4-2 queue suite", () =>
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
            if (allowed.has(relative)) {
              return []
            }
            return localSites(source).map((site) => `${relative}:${site}`)
          }),
        { concurrency: "unbounded" },
      )
      expect(findings.flat()).toStrictEqual([])
    }).pipe(Effect.provide(PlatformLive)),
  )
})
