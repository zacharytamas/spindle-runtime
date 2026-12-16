import { Effect, FileSystem, Option, Path } from "effect"
import { parse, TomlError } from "smol-toml"
import { readRegularFile } from "#platform"
import { isTable, unknownField } from "#runtime/operator/table.ts"
import { everyIndex } from "#runtime/untrusted.ts"

const TOP_FIELDS: ReadonlySet<string> = new Set(["agents"])
const MAX_BYTES = 1024n * 1024n

type Scalar = string | boolean | number
type Setting = Scalar | readonly Scalar[]

// Only integer tokens parse as bigint. Even 1.0 and floats rounded to an integer stay out.
const scalar = (value: unknown): Scalar | undefined => {
  if (typeof value === "string" || typeof value === "boolean") {
    return value
  }
  return typeof value === "bigint" && Number.isSafeInteger(Number(value)) ? Number(value) : undefined
}

const setting = (value: unknown): Setting | undefined => {
  if (!Array.isArray(value)) {
    return scalar(value)
  }
  const items = value.map(scalar)
  return everyIndex(items, (item) => item !== undefined) ? items : undefined
}

const settingsOf = Effect.fnUntraced(function* (bytes: Uint8Array, id: string) {
  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => "invalid UTF-8",
  })
  const document = yield* Effect.try({
    try: () => parse(text, { integersAsBigInt: true }),
    catch: (error) =>
      error instanceof TomlError ? `malformed TOML at line ${error.line}, column ${error.column}` : "malformed TOML",
  })
  yield* unknownField("config", document, TOP_FIELDS)
  const agents = document.agents ?? {}
  if (!isTable(agents)) {
    return yield* Effect.fail("agents must be a table")
  }
  const settings: [string, Setting][] = []
  for (const [name, table] of Object.entries(agents)) {
    if (!isTable(table)) {
      return yield* Effect.fail(`agents.${JSON.stringify(name)} must be a table`)
    }
    if (name !== id) {
      continue
    }
    for (const [field, raw] of Object.entries(table)) {
      const value = setting(raw)
      if (value === undefined) {
        return yield* Effect.fail(
          `agents.${JSON.stringify(id)}.${JSON.stringify(field)} must be a string, boolean, safe integer or flat array of those values`,
        )
      }
      settings.push([field, value])
    }
  }
  return Object.fromEntries(settings)
})

const directory = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, root: string) {
  const info = yield* fs.lstat(root).pipe(Effect.mapError(() => `Cannot access workspace ${root}`))
  if (info.type !== "Directory") {
    return yield* Effect.fail(`Expected a workspace directory at ${root}`)
  }
  if (Option.isNone(info.ino)) {
    return yield* Effect.fail(`Cannot identify workspace ${root}`)
  }
  return { dev: info.dev.toString(), ino: info.ino.value.toString() }
})

// Bind once per host. Only the selected file's contents are refreshed between calls.
export const bindWorkspace = Effect.fnUntraced(function* (dir?: string) {
  if (dir === "") {
    return yield* Effect.fail("Expected a workspace directory")
  }
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const requested = path.resolve(dir ?? ".")
  const root = yield* fs.realPath(requested).pipe(Effect.mapError(() => `Cannot resolve workspace ${requested}`))
  // Decimal identifiers preserve the directory identity through JSON worker IPC.
  return { root, ...(yield* directory(fs, root)) }
})

export type WorkspaceBinding = Effect.Success<ReturnType<typeof bindWorkspace>>

export const resolveWorkspace = Effect.fnUntraced(function* (dir?: string | WorkspaceBinding) {
  const bound = typeof dir === "object" ? dir : yield* bindWorkspace(dir)
  const { root } = bound
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(root, "agents.toml")
  const settingsFor = Effect.fnUntraced(function* (configId: string) {
    const info = yield* fs
      .lstat(file)
      .pipe(
        Effect.catchTag("PlatformError", (error) =>
          error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(`Cannot inspect ${file}`),
        ),
      )
    // Check the binding after lookup, even for a missing file. An editor may replace the
    // file between calls, but a different repository at the same path needs a new binding.
    const current = yield* directory(fs, root)
    if (current.dev !== bound.dev || current.ino !== bound.ino) {
      return yield* Effect.fail(`The workspace directory changed at ${root}`)
    }
    if (info === undefined) {
      return {}
    }
    if (info.type !== "File") {
      return yield* Effect.fail(`${file} must be a regular file`)
    }
    if (info.size > MAX_BYTES) {
      return yield* Effect.fail(`${file} exceeds 1 MiB`)
    }
    const bytes = yield* readRegularFile(file, info)
    return yield* settingsOf(bytes, configId).pipe(Effect.mapError((error) => `${file}: ${error}`))
  })
  return { root, settingsFor }
})
