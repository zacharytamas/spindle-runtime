import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { PlatformLive } from "#platform"

const rejected = [
  "const a = (x: string) => x as unknown as number",
  "const b = (x: string) => (x as unknown) as number",
  "const c = (x: unknown) => x as any",
  "const d = (x: unknown) => x as never",
  "const e = (entries: ReadonlyArray<[string, unknown]>) => Object.fromEntries(entries) as unknown as { a: number }",
]

const allowed = [
  'const f = { kind: "ok" } as const',
  "const g = (x: unknown) => (typeof x === 'string' ? x : '')",
  "const h = (x: unknown) => x as Record<string, unknown>",
  "const i = { a: 1 } satisfies Record<string, number>",
]

const Report = Schema.Struct({
  diagnostics: Schema.Array(
    Schema.Struct({
      category: Schema.String,
      location: Schema.Struct({ path: Schema.String }),
    }),
  ),
})

const lint = (sources: ReadonlyArray<string>, folder: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* path.fromFileUrl(new URL("../../../../", import.meta.url))
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-lint-" })
    const files = sources.map((_, index) => path.join(folder, `probe-${index}.ts`))
    yield* fs.makeDirectory(path.join(scratch, "packages", "runtime"), { recursive: true })
    yield* fs.copy(path.join(root, "packages", "runtime", "lint"), path.join(scratch, "packages", "runtime", "lint"))
    yield* fs.copyFile(path.join(root, "biome.json"), path.join(scratch, "biome.json"))
    yield* fs.copyFile(path.join(root, ".gitignore"), path.join(scratch, ".gitignore"))
    yield* fs.makeDirectory(path.join(scratch, folder), { recursive: true })
    yield* Effect.forEach(
      sources,
      (source, index) => fs.writeFileString(path.join(scratch, files[index] ?? ""), `${source}\n`),
      { concurrency: "unbounded", discard: true },
    )
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const output = yield* spawner.string(
      ChildProcess.make(
        path.join(root, "node_modules", ".bin", "biome"),
        ["lint", "--vcs-enabled=false", "--reporter=json", "--max-diagnostics=none", ...files],
        { cwd: scratch },
      ),
    )
    const report = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Report))(output.trim().split("\n").at(-1))
    const findings = report.diagnostics.filter((diagnostic) => diagnostic.category === "plugin")
    return sources.filter((_, index) =>
      findings.some((diagnostic) => diagnostic.location.path.endsWith(`probe-${index}.ts`)),
    )
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

describe("unsafe cast ban", () => {
  it.effect("rejects double casts and casts to any or never under packages/runtime/src", () =>
    Effect.gen(function* () {
      expect(yield* lint(rejected, "packages/runtime/src/probe")).toEqual(rejected)
    }),
  )

  it.effect("allows narrowing, as const, satisfies, and single typed assertions", () =>
    Effect.gen(function* () {
      expect(yield* lint(allowed, "packages/runtime/src/probe")).toEqual([])
    }),
  )

  it.effect("leaves tests free to construct invalid inputs", () =>
    Effect.gen(function* () {
      expect(yield* lint(rejected, "packages/runtime/test/probe")).toEqual([])
    }),
  )
})
