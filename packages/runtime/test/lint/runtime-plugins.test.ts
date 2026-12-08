import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { PlatformLive } from "#platform"

const Report = Schema.Struct({
  diagnostics: Schema.Array(
    Schema.Struct({
      code: Schema.optionalKey(Schema.String),
      filename: Schema.String,
    })
  ),
})

const lint = (sources: readonly string[], folder: string) =>
  Effect.gen(function* lint() {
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
      { concurrency: "unbounded", discard: true }
    )
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const output = yield* spawner.string(
      ChildProcess.make(path.join(root, "node_modules", ".bin", "oxlint"), ["--format=json", ...files], {
        cwd: scratch,
      })
    )
    const report = yield* Schema.decodeEffect(Schema.fromJsonString(Report))(output)
    const findings = report.diagnostics.filter((diagnostic) => diagnostic.code?.startsWith("spindle("))
    return sources.filter((_, index) =>
      findings.some((diagnostic) => diagnostic.filename.endsWith(`probe-${index}.ts`))
    )
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

describe('ChildProcess.make("node") ban', () => {
  const rejected = ['ChildProcess.make("node", ["--version"])', "ChildProcess.make('node', ['--version'])"]
  const allowed = [
    "ChildProcess.make(platformName, ['--version'])",
    'ChildProcess.make(name, ["--conditions=spindle-source", flag])',
    'spawn("node", ["--version"])',
  ]

  it.effect("rejects ChildProcess.make with a node string literal under packages/runtime", () =>
    Effect.gen(function* () {
      expect(yield* lint(rejected, "packages/runtime/test/probe")).toStrictEqual(rejected)
      expect(yield* lint(rejected, "packages/runtime/src/probe")).toStrictEqual(rejected)
    })
  )

  it.effect("allows platformName, a variable command, and non-ChildProcess spawns", () =>
    Effect.gen(function* () {
      expect(yield* lint(allowed, "packages/runtime/test/probe")).toStrictEqual([])
    })
  )
})

describe("hole-skipping check ban", () => {
  const rejected = [
    "const ok = rows.every((row) => row !== undefined)",
    "const any = rows.some((row) => row.ready)",
    "const maybe = rows?.every((row) => row.ok)",
    "const soft = rows?.some((row) => row.ok)",
  ]
  const allowed = [
    "const ok = everyIndex(rows, (row) => row !== undefined)",
    "const any = someIndex(rows, (row) => row.ready)",
  ]

  it.effect("rejects Array.every and Array.some under packages/runtime/src", () =>
    Effect.gen(function* () {
      expect(yield* lint(rejected, "packages/runtime/src/probe")).toStrictEqual(rejected)
    })
  )

  it.effect("allows everyIndex and someIndex, and leaves tests alone", () =>
    Effect.gen(function* () {
      expect(yield* lint([...allowed, ...rejected], "packages/runtime/test/probe")).toStrictEqual([])
      expect(yield* lint(allowed, "packages/runtime/src/probe")).toStrictEqual([])
    })
  )
})

describe("thrown-value formatting ban", () => {
  const rejected = [
    "const text = String(cause)",
    "const text = String(error)",
    "const text = cause instanceof Error ? cause.message : String(cause)",
    'const text = error instanceof Error ? error.message : "unknown"',
    "if (cause instanceof Error) return cause.message",
  ]
  const allowed = [
    'const text = describeCause(cause, "a value that has no string form")',
    "const text = describeCause(error)",
    "const text = String(path)",
  ]

  it.effect("rejects String(cause) and Error.message under packages/runtime/src", () =>
    Effect.gen(function* () {
      expect(yield* lint(rejected, "packages/runtime/src/probe")).toStrictEqual(rejected)
    })
  )

  it.effect("allows describeCause and String of a non-thrown name, and leaves tests alone", () =>
    Effect.gen(function* () {
      expect(yield* lint(allowed, "packages/runtime/src/probe")).toStrictEqual([])
      expect(yield* lint(rejected, "packages/runtime/test/probe")).toStrictEqual([])
    })
  )
})
