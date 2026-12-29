import { Config, Data, Effect, FileSystem, Option, Path } from "effect"
import { parse, TomlError } from "smol-toml"
import { readRegularFile } from "#platform"
import { unknownField } from "#runtime/operator/table.ts"
import { toolsOf } from "#runtime/operator/tools.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { connectionsOf, routesOf } from "#runtime/providers/routes.ts"
import type { Connection, Routes } from "#runtime/providers/routes.ts"

interface OperatorConfig {
  readonly routes: Routes
  readonly tools: ReadonlyMap<string, ToolRegistration>
}

// The operator file itself, for a command that adds to it. file is undefined when no home directory is known.
export interface OperatorFile extends OperatorConfig {
  readonly file: string | undefined
  readonly explicit: boolean
  readonly text: string
  readonly connections: ReadonlyMap<string, Connection>
}

export class ToolConfigError extends Data.TaggedError("ToolConfigError")<{ readonly message: string }> {}

const TOP_FIELDS: ReadonlySet<string> = new Set(["providers", "routes", "tools"])

export const env = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.mapError(() => `Could not read ${name} from the environment`),
  )

// An explicit absolute SPINDLE_CONFIG, then an absolute XDG_CONFIG_HOME, then the home directory. Never the project.
const locate = Effect.fnUntraced(function* (path: Path.Path) {
  const explicit = yield* env("SPINDLE_CONFIG")
  if (explicit !== undefined) {
    if (!path.isAbsolute(explicit)) {
      return yield* Effect.fail("SPINDLE_CONFIG must be an absolute path")
    }
    return { file: explicit, required: true }
  }
  const xdg = yield* env("XDG_CONFIG_HOME")
  if (xdg !== undefined && path.isAbsolute(xdg)) {
    return { file: path.join(xdg, "spindle", "config.toml"), required: false }
  }
  const home = (yield* env("HOME")) ?? (yield* env("USERPROFILE"))
  if (home !== undefined && path.isAbsolute(home)) {
    return { file: path.join(home, ".config", "spindle", "config.toml"), required: false }
  }
  return undefined
})

const parseToml = (text: string, file: string) =>
  Effect.try({
    try: () => parse(text),
    catch: (cause) =>
      cause instanceof TomlError
        ? `Malformed TOML in ${file} at line ${cause.line}, column ${cause.column}`
        : `Malformed TOML in ${file}`,
  })

// Keep registered projects as data. Only an explicit invocation should load their definitions.
export const parseOperatorConfig = Effect.fnUntraced(function* (text: string, file: string) {
  const path = yield* Path.Path
  const document = yield* parseToml(text, file)
  const invalid = (message: string) => `Invalid Spindle configuration ${file}: ${message}`
  yield* unknownField("config", document, TOP_FIELDS).pipe(Effect.mapError(invalid))
  const connections = yield* connectionsOf(document).pipe(Effect.mapError(invalid))
  const routes = yield* routesOf(document, connections).pipe(Effect.mapError(invalid))
  const tools = yield* toolsOf(path, document.tools).pipe(
    Effect.mapError((message) => new ToolConfigError({ message: invalid(message) })),
  )
  return { connections, routes, tools }
})

const absent = (file?: string): OperatorFile => ({
  file,
  explicit: false,
  text: "",
  connections: new Map(),
  routes: new Map(),
  tools: new Map(),
})

export const readOperatorFile: Effect.Effect<
  OperatorFile,
  string | ToolConfigError,
  FileSystem.FileSystem | Path.Path
> = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const location = yield* locate(path)
  if (location === undefined) {
    return absent()
  }
  const { file, required } = location
  const unreadable = `Could not read the Spindle configuration ${file}`
  const info = yield* fs
    .stat(file)
    .pipe(
      Effect.catchTag("PlatformError", (error) =>
        !required && error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(unreadable),
      ),
    )
  if (!info) {
    return absent(file)
  }
  if (info.type !== "File") {
    return yield* Effect.fail(`Expected a regular file for the Spindle configuration ${file}`)
  }
  // Permit operator symlinks. The nonblocking open checks the resulting handle against the original stat.
  const target = yield* fs.realPath(file).pipe(Effect.mapError(() => unreadable))
  const bytes = yield* readRegularFile(target, info).pipe(Effect.mapError(() => unreadable))
  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => `Spindle configuration ${file} is not valid UTF-8`,
  })
  return { file, explicit: required, text, ...(yield* parseOperatorConfig(text, file)) }
})

export const loadOperatorConfig = readOperatorFile.pipe(
  Effect.map(({ routes, tools }): OperatorConfig => ({ routes, tools })),
)
