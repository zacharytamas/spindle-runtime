import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { PlatformLive } from "#platform"

const Report = Schema.Struct({
  diagnostics: Schema.Array(
    Schema.Struct({
      code: Schema.optionalKey(Schema.String),
      filename: Schema.String,
    }),
  ),
})

interface LintEntry {
  readonly file: string
  readonly source: string
}

const lintEntries = (entries: readonly LintEntry[], flags: readonly string[] = [], rule?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* path.fromFileUrl(new URL("../../../../", import.meta.url))
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-lint-" })
    yield* fs.makeDirectory(path.join(scratch, "packages", "runtime"), { recursive: true })
    yield* fs.copy(path.join(root, "packages", "runtime", "lint"), path.join(scratch, "packages", "runtime", "lint"))
    yield* fs.copyFile(path.join(root, "oxlint.config.ts"), path.join(scratch, "oxlint.config.ts"))
    // The config imports the Ultracite presets, which resolve from the repository's node_modules.
    yield* fs.symlink(path.join(root, "node_modules"), path.join(scratch, "node_modules"))
    yield* Effect.forEach(
      entries,
      ({ file, source }) =>
        Effect.gen(function* () {
          const target = path.join(scratch, file)
          yield* fs.makeDirectory(path.dirname(target), { recursive: true })
          yield* fs.writeFileString(target, `${source}\n`)
        }),
      { concurrency: "unbounded", discard: true },
    )
    const files = entries.map((entry) => entry.file)
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const output = yield* spawner.string(
      ChildProcess.make(path.join(root, "node_modules", ".bin", "oxlint"), ["--format=json", ...flags, ...files], {
        cwd: scratch,
      }),
    )
    const report = yield* Schema.decodeEffect(Schema.fromJsonString(Report))(output)
    const findings = report.diagnostics.filter((diagnostic) =>
      rule === undefined ? diagnostic.code?.startsWith("spindle(") : diagnostic.code === `spindle(${rule})`,
    )
    const flagged = files.filter((file) => findings.some((diagnostic) => diagnostic.filename.endsWith(file)))
    // Each flagged probe as it reads after the run, without the newline written above, so a --fix rewrite shows.
    return yield* Effect.forEach(
      flagged,
      (file) => fs.readFileString(path.join(scratch, file)).pipe(Effect.map((text) => text.slice(0, -1))),
      { concurrency: "unbounded" },
    )
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

const lint = (sources: readonly string[], folder: string, flags: readonly string[] = [], rule?: string) =>
  lintEntries(
    sources.map((source, index) => ({ file: `${folder}/probe-${index}.ts`, source })),
    flags,
    rule,
  )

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
    }),
  )

  it.effect("allows platformName, a variable command, and non-ChildProcess spawns", () =>
    Effect.gen(function* () {
      expect(yield* lint(allowed, "packages/runtime/test/probe")).toStrictEqual([])
    }),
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
    }),
  )

  it.effect("allows everyIndex and someIndex, and leaves tests alone", () =>
    Effect.gen(function* () {
      expect(yield* lint([...allowed, ...rejected], "packages/runtime/test/probe")).toStrictEqual([])
      expect(yield* lint(allowed, "packages/runtime/src/probe")).toStrictEqual([])
    }),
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
    }),
  )

  it.effect("allows describeCause and String of a non-thrown name, and leaves tests alone", () =>
    Effect.gen(function* () {
      expect(yield* lint(allowed, "packages/runtime/src/probe")).toStrictEqual([])
      expect(yield* lint(rejected, "packages/runtime/test/probe")).toStrictEqual([])
    }),
  )
})

describe("object type alias ban", () => {
  const rejected = [
    "export type Row = { id: string }",
    "export type Box<T> = { value: T }",
    "export type Grouped = ({ id: string })",
    "export declare type Declared = { id: string }",
  ]
  const allowed = [
    "export interface Row { id: string }",
    "export type Either = { a: string } | { b: number }",
    "export type Both = { a: string } & { b: number }",
    'export type Flags = { [K in "a" | "b"]: boolean }',
    "export type Table = Record<string, string>",
    "export type Pair = [string, number]",
    "export type Read = (id: string) => string",
  ]

  it.effect("rejects an alias of an object type literal in any package", () =>
    Effect.gen(function* () {
      expect(yield* lint(rejected, "packages/runtime/src/probe")).toStrictEqual(rejected)
      expect(yield* lint(rejected, "packages/conformance/src/probe")).toStrictEqual(rejected)
    }),
  )

  it.effect("allows interfaces and aliases of unions, intersections, mapped types and other types", () =>
    Effect.gen(function* () {
      expect(yield* lint(allowed, "packages/runtime/src/probe")).toStrictEqual([])
    }),
  )

  it.effect("offers no fix, so the agent edit hook cannot rewrite a type that needs an index signature", () =>
    Effect.gen(function* () {
      const fix = ["--fix", "--fix-suggestions", "--fix-dangerously"]
      expect(yield* lint(rejected, "packages/runtime/src/probe", fix)).toStrictEqual(rejected)
    }),
  )
})

describe("platform barrel import ban", () => {
  const rejected = [
    'import * as Node from "@effect/platform-node"',
    'import { BunHttpServer } from "@effect/platform-bun"',
    'import type * as NodeTypes from "@effect/platform-node"',
    'export * from "@effect/platform-node"',
    'export { BunHttpServer } from "@effect/platform-bun"',
    'type T = import("@effect/platform-node").NodeServices',
    'const load = () => import("@effect/platform-bun")',
  ]
  const allowed = [
    'import * as NodeServices from "@effect/platform-node/NodeServices"',
    'import * as BunServices from "@effect/platform-bun/BunServices"',
    'import { realpathSync } from "node:fs"',
    'const load = () => import("@effect/platform-node/NodeHttpServer")',
  ]

  it.effect("rejects bare @effect/platform-node and @effect/platform-bun under packages/runtime/src/platform", () =>
    Effect.gen(function* () {
      expect(yield* lint(rejected, "packages/runtime/src/platform/probe", [], "no-platform-barrel")).toStrictEqual(
        rejected,
      )
    }),
  )

  it.effect("allows subpath imports under platform and leaves scripts alone", () =>
    Effect.gen(function* () {
      expect(yield* lint(allowed, "packages/runtime/src/platform/probe", [], "no-platform-barrel")).toStrictEqual([])
      expect(yield* lint(rejected, "packages/runtime/scripts/probe", [], "no-platform-barrel")).toStrictEqual([])
    }),
  )
})

describe("shared worker vi.mock ban", () => {
  const rejected = [
    'vi.mock("@effect/sql-sqlite-node", () => ({}))',
    'vi.doMock("#runtime/store/sqlite.ts", () => ({}))',
    'vi.unmock("#runtime/store/sqlite.ts")',
    'vi.doUnmock("#runtime/store/sqlite.ts")',
    "vi.resetModules()",
  ]
  const allowed = [
    'vi.spyOn(target, "method")',
    'vi.stubEnv("SPINDLE_GATE_DIR", "gate")',
    "vi.useFakeTimers()",
    "const spy = vi.fn()",
  ]

  it.effect("rejects vi.mock and vi.resetModules in shared test files", () =>
    Effect.gen(function* () {
      expect(yield* lint(rejected, "packages/runtime/test/probe", [], "no-shared-vi-mock")).toStrictEqual(rejected)
      expect(yield* lint(rejected, "packages/conformance/test/probe", [], "no-shared-vi-mock")).toStrictEqual(rejected)
    }),
  )

  it.effect("allows spies, env stubs, fake timers, and isolated test files", () =>
    Effect.gen(function* () {
      expect(yield* lint(allowed, "packages/runtime/test/probe", [], "no-shared-vi-mock")).toStrictEqual([])
      expect(
        yield* lintEntries(
          rejected.map((source) => ({ file: "packages/runtime/test/platform.test.ts", source })).slice(0, 1),
          [],
          "no-shared-vi-mock",
        ),
      ).toStrictEqual([])
    }),
  )
})

describe("heavy CLI entry import ban", () => {
  const rejected = [
    'import { execute } from "#runtime/cli/run-handler.ts"',
    'import { commandRegistry } from "#runtime/cli/shared.ts"',
    'import { openDatabase } from "#runtime/cli/database.ts"',
    'import { readToolInput } from "#runtime/cli/tool-input.ts"',
    'import { resolveWorkspace } from "#runtime/invocation/workspace.ts"',
    'import { loadOperatorConfig } from "#runtime/operator/config.ts"',
    'import { SqliteLive } from "#runtime/store/sqlite.ts"',
    'import { validate } from "#runtime/registry/validate.ts"',
    'import { loadRoutes } from "#runtime/providers/routes.ts"',
    'import { serve } from "#runtime/server/live.ts"',
    'import { step } from "#runtime/execution/step.ts"',
    'export { commandRegistry } from "#runtime/cli/shared.ts"',
    'export * from "#runtime/store/sqlite.ts"',
  ]
  const allowed = [
    'const load = () => import("#runtime/cli/run-handler.ts")',
    'import type { Thread } from "#runtime/store/sqlite.ts"',
    'import { type Thread } from "#runtime/store/sqlite.ts"',
    'export type { Thread } from "#runtime/store/sqlite.ts"',
    'import { deliveryFlags } from "#runtime/cli/flags.ts"',
    'import { MAX_BODY } from "#runtime/server/defaults.ts"',
    'import { ThreadTerminated } from "#runtime/store/model.ts"',
    'import { commandEnvironment } from "#runtime/execution/command-environment.ts"',
  ]

  it.effect("rejects static value imports of heavy runtime modules in CLI command entry files", () =>
    Effect.gen(function* () {
      expect(yield* lint(rejected, "packages/runtime/src/cli/probe", [], "no-heavy-cli-import")).toStrictEqual(rejected)
    }),
  )

  it.effect("allows dynamic imports, type-only imports, light modules, and *-handler.ts files", () =>
    Effect.gen(function* () {
      expect(yield* lint(allowed, "packages/runtime/src/cli/probe", [], "no-heavy-cli-import")).toStrictEqual([])
      expect(
        yield* lintEntries(
          rejected.map((source) => ({ file: "packages/runtime/src/cli/probe-handler.ts", source })).slice(0, 1),
          [],
          "no-heavy-cli-import",
        ),
      ).toStrictEqual([])
    }),
  )
})
