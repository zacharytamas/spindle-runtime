import { Data, Effect, FileSystem, Path, Predicate } from "effect"
import { Json5 } from "effect/encoding"
import { someIndex } from "#runtime/untrusted.ts"

// M7 design note rule 25: whether a project's tsconfig.json compiles a file, decided the way tsc decides it but without
// TypeScript at runtime. shortcut: a bare extends is found through a package's tsconfig field and file names, not its
// exports, and project references are not followed; upgrade if a project's base config sits behind exports.

class ConfigUnreadable extends Data.TaggedError("ConfigUnreadable")<{ readonly message: string }> {}

const LISTS = ["files", "include", "exclude"] as const
const OUTPUTS = ["outDir", "declarationDir"] as const
// A setting with the directory of the config that declared it, which its relative paths start from.
interface Declared<A> {
  readonly dir: string
  readonly value: A
}
interface Effective {
  readonly lists: Partial<Record<(typeof LISTS)[number], Declared<readonly string[]>>>
  // undefined where a config cleared an inherited directory with null.
  readonly outputs: Partial<Record<(typeof OUTPUTS)[number], Declared<string> | undefined>>
}
interface Scope {
  readonly config: string
  readonly files: readonly string[] | undefined
  readonly include: readonly string[]
  readonly exclude: readonly string[]
  // True when the exclusions are the outDir and declarationDir tsc adds because no config declares exclude.
  readonly outputsExcluded: boolean
  readonly globPath: (file: string) => string
  readonly flags: string
  readonly key: (file: string) => string
}

// tsc's implicit exclusions inside a wildcard.
const IMPLICIT = ["node_modules", "bower_components", "jspm_packages"]
const UNMATCHED_DIRECTORY = `(?!(${IMPLICIT.join("|")})(/|$))`
const WILDCARD: Readonly<Record<string, string>> = { "*": "[^/]*", "?": "[^/]" }
// A wildcard at the start of an include component never matches a name that starts with a dot.
const LEADING: Readonly<Record<string, string>> = { "*": "([^./][^/]*)?", "?": "[^./]" }
const SPECIAL = /[$()*+.?[\\\]^{|}]/gu
const HAS_WILDCARD = /[*?]/u
const IMPLICIT_GLOB = /[*.?]/u
const CONFIG_DIR = /\$\{configDir\}/gu
const TRAILING_RECURSION = /(?:^|\/)\*\*\/?$/u
// tsc reads a config that starts with a byte order mark.
const BOM = /^﻿/u
const TYPESCRIPT = /\.(?:tsx|[cm]?ts)$/u
// tsc drops a wildcard match when an included file of the same name with a higher-priority extension sits beside it.
const HIGHER: readonly (readonly [string, readonly string[]])[] = [
  [".d.ts", [".ts", ".tsx"]],
  [".tsx", [".ts"]],
  [".d.mts", [".mts"]],
  [".d.cts", [".cts"]],
]

const componentSource = (component: string) => component.replaceAll(SPECIAL, (c) => WILDCARD[c] ?? `\\${c}`)

// As in tsc, an include component with a wildcard never matches node_modules or its kin.
const includeComponent = (component: string) => {
  const lead = Object.hasOwn(LEADING, component.charAt(0)) ? LEADING[component.charAt(0)] : undefined
  const rest = componentSource(lead === undefined ? component : component.slice(1))
  return `${HAS_WILDCARD.test(component) ? UNMATCHED_DIRECTORY : ""}${lead ?? ""}${rest}`
}

// As in tsc: an include ending in a directory name matches the files below it, and a recursive wildcard skips dot names.
const patternRegex = (pattern: string, exclude: boolean, flags: string) => {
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
    source += exclude ? componentSource(component) : includeComponent(component)
  }
  return new RegExp(`^${source}${exclude ? "($|/)" : "$"}`, flags)
}

const readConfig = Effect.fn(function* (file: string) {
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
  return config
})

const isFile = (file: string) =>
  FileSystem.FileSystem.use((fs) => fs.stat(file)).pipe(
    Effect.map((info) => info.type === "File"),
    Effect.orElseSucceed(() => false),
  )

// The config a package directory's package.json names in its tsconfig field, as tsc's lookup of a bare extends reads it.
const packageConfig = Effect.fn(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const manifest = yield* fs.readFileString(path.join(dir, "package.json")).pipe(
    Effect.flatMap((text) => Effect.try({ try: (): unknown => JSON.parse(text), catch: () => undefined })),
    Effect.orElseSucceed(() => undefined),
  )
  if (!Predicate.isObject(manifest) || typeof manifest.tsconfig !== "string") {
    return []
  }
  const named = path.resolve(dir, manifest.tsconfig)
  return [named.endsWith(".json") ? named : `${named}.json`]
})

// A relative or absolute extends names a file. A bare one names a file or a package under a node_modules directory.
const locate = Effect.fn(function* (specifier: string, from: string) {
  const path = yield* Path.Path
  const bare = !path.isAbsolute(specifier) && !specifier.startsWith("./") && !specifier.startsWith("../")
  const searched = [from]
  for (let dir = from; path.dirname(dir) !== dir; dir = path.dirname(dir)) {
    searched.push(path.dirname(dir))
  }
  for (const dir of bare ? searched : [from]) {
    const named = path.join(dir, "node_modules", specifier)
    const candidates = bare
      ? [
          specifier.endsWith(".json") ? named : `${named}.json`,
          ...(yield* packageConfig(named)),
          `${named}/tsconfig.json`,
        ]
      : [path.resolve(from, specifier), path.resolve(from, `${specifier}.json`)]
    for (const candidate of candidates) {
      if (yield* isFile(candidate)) {
        return candidate
      }
    }
  }
  return yield* new ConfigUnreadable({
    message: `cannot find the config ${specifier} that a tsconfig in ${from} extends`,
  })
})

const ownSettings = (config: Readonly<Record<string, unknown>>, dir: string): Effective => {
  const lists: Effective["lists"] = {}
  for (const key of LISTS) {
    const list = config[key]
    if (Array.isArray(list)) {
      lists[key] = { dir, value: list.filter((entry): entry is string => typeof entry === "string") }
    }
  }
  const outputs: Effective["outputs"] = {}
  const options = Predicate.isObject(config.compilerOptions) ? config.compilerOptions : {}
  for (const key of OUTPUTS) {
    const value = options[key]
    if (typeof value === "string" || value === null) {
      outputs[key] = typeof value === "string" ? { dir, value } : undefined
    }
  }
  return { lists, outputs }
}

// A base inherits relative to the path used to reach it. Two aliases of one file can therefore have different
// effective settings. Only cycle detection needs to recognize a directory reached through another symlink.
const effectiveOf = (
  file: string,
  active: ReadonlySet<string>,
  memo: Map<string, Effective>,
): Effect.Effect<Effective, ConfigUnreadable, Path.Path | FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const dir = path.dirname(file)
    const physicalDir = yield* fs.realPath(dir).pipe(Effect.orElseSucceed(() => dir))
    const identity = path.join(physicalDir, path.basename(file))
    if (active.has(identity)) {
      return yield* new ConfigUnreadable({ message: `${file} extends itself` })
    }
    const known = memo.get(file)
    if (known !== undefined) {
      return known
    }
    const config = yield* readConfig(file)
    const parents: unknown[] = Array.isArray(config.extends) ? config.extends : [config.extends]
    const effective = { lists: {}, outputs: {} }
    const within = new Set([...active, identity])
    for (const parent of parents) {
      if (parent === undefined) {
        continue
      }
      if (typeof parent !== "string") {
        return yield* new ConfigUnreadable({ message: `${file} has an extends that is not a string` })
      }
      const inherited = yield* effectiveOf(yield* locate(parent, dir), within, memo)
      Object.assign(effective.lists, inherited.lists)
      Object.assign(effective.outputs, inherited.outputs)
    }
    const own = ownSettings(config, dir)
    Object.assign(effective.lists, own.lists)
    Object.assign(effective.outputs, own.outputs)
    memo.set(file, effective)
    return effective
  })

const swapCase = (text: string) =>
  text.replaceAll(/[A-Za-z]/gu, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))

// tsc compares names without case where the disk does, which it learns by looking up a known path in swapped case.
const caseInsensitive = Effect.fn(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const swapped = swapCase(file)
  return swapped !== file && (yield* fs.exists(swapped).pipe(Effect.orElseSucceed(() => false)))
})

// As in tsc, which drops an include or exclude with a parent directory after a recursive wildcard, and an include that
// ends in one. Each reads the spec as written, before resolving it erases the parent directory.
const validExclude = (spec: string) => {
  const wildcard = spec.startsWith("**/") ? 0 : spec.indexOf("/**/")
  const parent = spec.endsWith("/..") ? spec.length : spec.lastIndexOf("/../")
  return wildcard < 0 || parent <= wildcard
}
const validInclude = (spec: string) => validExclude(spec) && !TRAILING_RECURSION.test(spec)

// Each list comes from the last config that declares it and is relative to that config.
const scopeOf = Effect.fn(function* (config: string) {
  const path = yield* Path.Path
  const top = path.dirname(config)
  const globPath = (file: string) => file.replaceAll(path.sep, "/")
  const { lists, outputs } = yield* effectiveOf(config, new Set(), new Map())
  const resolve = ({ dir, value }: Declared<string>) =>
    path.resolve(
      dir,
      value.replaceAll(CONFIG_DIR, () => top),
    )
  const all = (declared: Declared<readonly string[]> | undefined, valid: (spec: string) => boolean = () => true) =>
    // TypeScript 7 checks the written spec for TS5065 before treating backslashes as path separators.
    declared?.value.filter(valid).map((value) => resolve({ dir: declared.dir, value: value.replaceAll("\\", "/") }))
  const files = all(lists.files)
  const defaultInclude = files === undefined ? [path.join(top, "**/*")] : []
  const outputDirs = OUTPUTS.flatMap((key) => (outputs[key] === undefined ? [] : [resolve(outputs[key])]))
  const insensitive = yield* caseInsensitive(config)
  return {
    config,
    files,
    globPath,
    // A final ** selects directories only, even if normalization exposed it after validation.
    include: (all(lists.include, validInclude) ?? defaultInclude)
      .map(globPath)
      .filter((glob) => !TRAILING_RECURSION.test(glob)),
    exclude: (all(lists.exclude, validExclude) ?? outputDirs).map(globPath),
    outputsExcluded: lists.exclude === undefined,
    flags: insensitive ? "iu" : "u",
    key: insensitive ? (file: string) => file.toLowerCase() : (file: string) => file,
  } satisfies Scope
})

const matches = (target: string, patterns: readonly string[], exclude: boolean, flags: string) =>
  someIndex(patterns, (pattern) => patternRegex(pattern, exclude, flags).test(target))

const standing = (scope: Scope, file: string) => {
  if (scope.files !== undefined && someIndex(scope.files, (listed) => scope.key(listed) === scope.key(file))) {
    return "listed"
  }
  const target = scope.globPath(file)
  if (!matches(target, scope.include, false, scope.flags)) {
    return "unmatched"
  }
  return matches(target, scope.exclude, true, scope.flags) ? "excluded" : "matched"
}

// The included file with a higher-priority extension that makes tsc skip a wildcard-matched target, if there is one.
const shadowOf = Effect.fn(function* (scope: Scope, target: string) {
  const fs = yield* FileSystem.FileSystem
  const [suffix, higher] = HIGHER.find(([extension]) => target.endsWith(extension)) ?? ["", []]
  for (const extension of higher) {
    const sibling = `${target.slice(0, -suffix.length)}${extension}`
    const state = standing(scope, sibling)
    const included = state === "listed" || state === "matched"
    if (included && (yield* fs.exists(sibling).pipe(Effect.orElseSucceed(() => false)))) {
      return sibling
    }
  }
  return undefined
})

const problemOf = Effect.fn(function* (scope: Scope, target: string) {
  const { config } = scope
  const state = standing(scope, target)
  if (state === "unmatched") {
    return `${config} does not include ${target}. Add it to the config's "include" or "files".`
  }
  if (state === "excluded") {
    return scope.outputsExcluded
      ? `${config} excludes ${target}, because tsc leaves out the outDir and declarationDir of a config without "exclude". Move the file, list it in "files", or set "exclude".`
      : `${config} excludes ${target}. Remove it from the config's "exclude" or list it in "files".`
  }
  const shadow = state === "matched" ? yield* shadowOf(scope, target) : undefined
  return shadow === undefined
    ? undefined
    : `${config} compiles ${shadow} in place of ${target}, because tsc skips a declaration file beside an included source of the same name. Rename one of them or list ${target} in "files".`
})

// Match the configured root files. Source imports and triple-slash references can add more files to a program.
export const inclusionProblem = (configFile: string, targetFile: string, projectRoot?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    if (!TYPESCRIPT.test(targetFile)) {
      return `${targetFile} is not a TypeScript file, so tsc does not compile it. Give it a .d.ts name.`
    }
    // A shell can give us the physical working directory and a symlinked project argument.
    // Rebase both paths at the project directory, keeping symlinks below it as written in the globs.
    const dir = projectRoot ?? path.dirname(configFile)
    const root = yield* fs.realPath(dir).pipe(Effect.orElseSucceed(() => dir))
    const rebase = (file: string) =>
      file.startsWith(`${dir}${path.sep}`) ? path.join(root, path.relative(dir, file)) : file
    return yield* problemOf(yield* scopeOf(rebase(configFile)), rebase(targetFile))
  }).pipe(
    Effect.catchTag("ConfigUnreadable", (error) =>
      Effect.succeed(`${error.message}, so ${targetFile} cannot be checked against it`),
    ),
  )
