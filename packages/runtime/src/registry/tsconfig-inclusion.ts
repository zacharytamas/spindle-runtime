import { Data, Effect, FileSystem, Path, Predicate } from "effect"
import { Json5 } from "effect/encoding"
import { someIndex } from "#runtime/untrusted.ts"

// M7 design note rule 25: whether a project's tsconfig.json compiles a file, decided the way tsc decides it but without
// TypeScript at runtime. shortcut: paths match case-sensitively and the outDir default exclusion is not applied; upgrade
// if a project on a case-insensitive disk or with a generated file inside outDir reports a false exclusion.

class ConfigUnreadable extends Data.TaggedError("ConfigUnreadable")<{ readonly message: string }> {}

type Patterns = Partial<Record<"files" | "include" | "exclude", readonly string[]>>
interface Layer {
  readonly file: string
  readonly config: Readonly<Record<string, unknown>>
}

// tsc's implicit exclusions inside a recursive wildcard, and its default exclude list.
const IMPLICIT = ["node_modules", "bower_components", "jspm_packages"]
const UNMATCHED_DIRECTORY = `(?!(${IMPLICIT.join("|")})(/|$))`
const WILDCARD: Readonly<Record<string, string>> = { "*": "[^/]*", "?": "[^/]" }
const SPECIAL = /[$()*+.?[\\\]^{|}]/gu
const IMPLICIT_GLOB = /[*.?]/u
const CONFIG_DIR = /\$\{configDir\}/gu
// tsc reads a config that starts with a byte order mark.
const BOM = /^\uFEFF/u

const componentSource = (component: string) => component.replaceAll(SPECIAL, (c) => WILDCARD[c] ?? `\\${c}`)

// As in tsc: an include ending in a directory name matches the files below it, and a wildcard at the start of an
// include component, or a recursive one, never matches a name that starts with a dot.
const patternRegex = (pattern: string, exclude: boolean) => {
  const components = pattern.split("/")
  if (!exclude && !IMPLICIT_GLOB.test(components.at(-1) ?? "")) {
    components.push("**", "*")
  }
  let source = ""
  for (const [index, component] of components.entries()) {
    if (component === "**") {
      source += exclude ? "(/.+?)?" : `(/${UNMATCHED_DIRECTORY}[^/.][^/]*)*?`
      continue
    }
    source += index === 0 ? "" : "/"
    const hidden = !exclude && component.startsWith("*")
    source += hidden ? `([^./][^/]*)?${componentSource(component.slice(1))}` : componentSource(component)
  }
  return new RegExp(`^${source}${exclude ? "($|/)" : "$"}`, "u")
}

const readLayer = Effect.fn(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs
    .readFileString(file)
    .pipe(Effect.mapError((error) => new ConfigUnreadable({ message: `cannot read ${file}: ${error.message}` })))
  const config = yield* Effect.fromResult(Json5.parse(text.replace(BOM, ""))).pipe(
    Effect.mapError((error) => new ConfigUnreadable({ message: `${file} is not valid JSON5: ${error.message}` })),
  )
  if (!Predicate.isObject(config)) {
    return yield* new ConfigUnreadable({ message: `${file} does not hold a JSON object` })
  }
  return { file, config }
})

// A relative or absolute extends names a file; a bare one names a file in a package under a node_modules directory.
const locate = Effect.fn(function* (specifier: string, from: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const bare = !path.isAbsolute(specifier) && !specifier.startsWith("./") && !specifier.startsWith("../")
  const bases = [from]
  if (bare) {
    for (let dir = from; path.dirname(dir) !== dir; dir = path.dirname(dir)) {
      bases.push(path.dirname(dir))
    }
  }
  const names = bare ? [specifier, `${specifier}.json`, `${specifier}/tsconfig.json`] : [specifier, `${specifier}.json`]
  for (const base of bases) {
    for (const name of names) {
      const candidate = path.resolve(base, bare ? "node_modules" : "", name)
      const info = yield* fs.stat(candidate).pipe(Effect.option)
      if (info._tag === "Some" && info.value.type === "File") {
        // A real path, so a symlinked config cannot hide an extends cycle from chainOf.
        return yield* fs.realPath(candidate).pipe(Effect.orElseSucceed(() => candidate))
      }
    }
  }
  return yield* new ConfigUnreadable({
    message: `cannot find the config ${specifier} that a tsconfig in ${from} extends`,
  })
})

// Every config of the chain, bases first, so a later one overrides an earlier one.
const chainOf = (
  file: string,
  seen: ReadonlySet<string>,
): Effect.Effect<Layer[], ConfigUnreadable, Path.Path | FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    if (seen.has(file)) {
      return yield* new ConfigUnreadable({ message: `${file} extends itself` })
    }
    const layer = yield* readLayer(file)
    const parents: unknown[] = Array.isArray(layer.config.extends) ? layer.config.extends : [layer.config.extends]
    const layers: Layer[] = []
    for (const parent of parents) {
      if (parent === undefined) {
        continue
      }
      if (typeof parent !== "string") {
        return yield* new ConfigUnreadable({ message: `${file} has an extends that is not a string` })
      }
      const base = yield* locate(parent, path.dirname(file))
      layers.push(...(yield* chainOf(base, new Set([...seen, file]))))
    }
    layers.push(layer)
    return layers
  })

// Each list comes from the last config that declares it and is relative to that config.
const patternsOf = (layers: readonly Layer[], top: string, path: Path.Path): Patterns => {
  const patterns: Patterns = {}
  for (const { file, config } of layers) {
    for (const key of ["files", "include", "exclude"] as const) {
      const list = config[key]
      if (Array.isArray(list)) {
        patterns[key] = list
          .filter((entry): entry is string => typeof entry === "string")
          .map((entry) =>
            path.resolve(
              path.dirname(file),
              entry.replaceAll(CONFIG_DIR, () => top),
            ),
          )
      }
    }
  }
  return patterns
}

const matches = (target: string, patterns: readonly string[], exclude: boolean) =>
  someIndex(patterns, (pattern) => patternRegex(pattern, exclude).test(target))

// Undefined when the config compiles target, otherwise why it does not.
export const inclusionProblem = (configFile: string, targetFile: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    // tsc sees real paths, and a shell's working directory can be the real path of a symlinked root.
    const real = (file: string) => fs.realPath(file).pipe(Effect.orElseSucceed(() => file))
    const config = yield* real(configFile)
    const target = path.join(yield* real(path.dirname(targetFile)), path.basename(targetFile))
    const top = path.dirname(config)
    const { files, include, exclude } = patternsOf(yield* chainOf(config, new Set()), top, path)
    if (files?.includes(target)) {
      return undefined
    }
    const includes = include ?? (files === undefined ? [path.join(top, "**/*")] : [])
    const excludes = exclude ?? IMPLICIT.map((name) => path.join(top, name))
    if (!matches(target, includes, false)) {
      return `${config} does not include ${target}. Add it to the config's "include" or "files".`
    }
    return matches(target, excludes, true)
      ? `${config} excludes ${target}. Remove it from the config's "exclude" or list it in "files".`
      : undefined
  }).pipe(
    Effect.catchTag("ConfigUnreadable", (error) =>
      Effect.succeed(`${error.message}, so ${targetFile} cannot be checked against it`),
    ),
  )
