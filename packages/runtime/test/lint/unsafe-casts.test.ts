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
      code: Schema.optionalKey(Schema.String),
      filename: Schema.String,
    }),
  ),
})

const lint = (sources: readonly string[], folder: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* path.fromFileUrl(new URL("../../../../", import.meta.url))
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-lint-" })
    const files = sources.map((_, index) => path.join(folder, `probe-${index}.ts`))
    yield* fs.makeDirectory(path.join(scratch, "packages", "runtime"), { recursive: true })
    yield* fs.copy(path.join(root, "packages", "runtime", "lint"), path.join(scratch, "packages", "runtime", "lint"))
    yield* fs.copyFile(path.join(root, "oxlint.config.ts"), path.join(scratch, "oxlint.config.ts"))
    // The config imports the Ultracite presets, which resolve from the repository's node_modules.
    yield* fs.symlink(path.join(root, "node_modules"), path.join(scratch, "node_modules"))
    yield* fs.makeDirectory(path.join(scratch, folder), { recursive: true })
    yield* Effect.forEach(
      sources,
      (source, index) => fs.writeFileString(path.join(scratch, files[index] ?? ""), `${source}\n`),
      { concurrency: "unbounded", discard: true },
    )
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const output = yield* spawner.string(
      ChildProcess.make(path.join(root, "node_modules", ".bin", "oxlint"), ["--format=json", ...files], {
        cwd: scratch,
      }),
    )
    const report = yield* Schema.decodeEffect(Schema.fromJsonString(Report))(output)
    const findings = report.diagnostics.filter((diagnostic) => diagnostic.code?.startsWith("spindle("))
    return sources.filter((_, index) =>
      findings.some((diagnostic) => diagnostic.filename.endsWith(`probe-${index}.ts`)),
    )
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

describe("unsafe cast ban", () => {
  it.effect("rejects double casts and casts to any or never under packages/runtime/src", () =>
    Effect.gen(function* () {
      expect(yield* lint(rejected, "packages/runtime/src/probe")).toStrictEqual(rejected)
    }),
  )

  it.effect("allows narrowing, as const, satisfies, and single typed assertions", () =>
    Effect.gen(function* () {
      expect(yield* lint(allowed, "packages/runtime/src/probe")).toStrictEqual([])
    }),
  )

  it.effect("leaves tests free to construct invalid inputs", () =>
    Effect.gen(function* () {
      expect(yield* lint(rejected, "packages/runtime/test/probe")).toStrictEqual([])
    }),
  )
})
