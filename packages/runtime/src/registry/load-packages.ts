import type { PackageSignature } from "@standardagents/spec"
import { Effect, FileSystem, Path, Predicate, Result, SemVer } from "effect"
import { readDefinition } from "#platform"
import { issue, KINDS, pluralKind } from "#runtime/registry/definition.ts"
import type { Issue, Package } from "#runtime/registry/definition.ts"
import type { DiscoveredEndpoint } from "#runtime/registry/endpoints.ts"
import { loadFailure } from "#runtime/registry/load-error.ts"
import type { Discovered, ImportFile } from "#runtime/registry/load-error.ts"
import { packageEntry } from "#runtime/registry/package-entry.ts"
import { describeCause, someIndex } from "#runtime/untrusted.ts"

type Source = PackageSignature["source"]

const isStringArray = (value: unknown): value is string[] => {
  if (!Array.isArray(value)) {
    return false
  }
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index) || typeof value[index] !== "string") {
      return false
    }
  }
  return true
}

// PackedMeta.packageId is the npm name or a local identifier, so it may differ from the package.json name.
const metaProblem = (meta: unknown): string | undefined => {
  if (!Predicate.isObject(meta)) {
    return "exports no __meta object"
  }
  if (typeof meta.packageId !== "string" || meta.packageId === "") {
    return "has no __meta.packageId"
  }
  if (typeof meta.version !== "string") {
    return "has no __meta.version string"
  }
  if (!isStringArray(meta.entryAgents)) {
    return "has no __meta.entryAgents array of agent names"
  }
  if (typeof meta.packedAt !== "number") {
    return "has no __meta.packedAt timestamp"
  }
  return undefined
}

// Fix rule F3: the qualified names of the entry agents a package.json declares, which name a package's agents even when
// its module does not load. Only package.json is left to name a package whose module failed, so its name stands in.
const declaredEntries = (name: string, manifest: Record<string, unknown>) => {
  const listed = Predicate.isObject(manifest.standardagent) ? manifest.standardagent.entryAgents : undefined
  return isStringArray(listed) ? listed.map((agent) => `${name}/${agent}`) : []
}

const checkEntryAgents = (pkg: Package, issues: Issue[], severity: Issue["severity"]) => {
  const manifest = pkg.manifest.standardagent
  if (!Predicate.isObject(manifest) || !isStringArray(manifest.entryAgents)) {
    return
  }
  const declared = new Set(manifest.entryAgents)
  const exported = new Set(pkg.entryAgents)
  if (declared.size !== exported.size || someIndex([...exported], (name) => !declared.has(name))) {
    issues.push(
      issue(
        "package_entry_agents_mismatch",
        pkg.manifestFile,
        "standardagent.entryAgents",
        "The package.json entryAgents and __meta.entryAgents lists name different agents",
        severity,
      ),
    )
  }
}

const withSignature = (definition: unknown, signature: PackageSignature): unknown => {
  if (Array.isArray(definition)) {
    return Object.assign([...definition], { __package: signature })
  }
  if (Predicate.isObject(definition)) {
    return Object.create(Object.getPrototypeOf(definition), {
      ...Object.getOwnPropertyDescriptors(definition),
      __package: { value: signature, writable: true, enumerable: true, configurable: true },
    })
  }
  return definition
}

// A packed loader returns a Promise. One from another realm fails instanceof Promise, so any thenable counts.
const loading = (file: string, name: string, at: string, loader: unknown) =>
  readDefinition(
    file,
    async () => {
      if (typeof loader !== "function") {
        throw new TypeError(`${at} is not a loader function`)
      }
      const pending: unknown = loader()
      const then = typeof pending === "object" && pending !== null ? Reflect.get(pending, "then") : undefined
      if (typeof then !== "function") {
        throw new TypeError(`${at} returns a value, not a Promise`)
      }
      return (await pending) as unknown
    },
    (cause) => {
      const prefix = `${name} ${at} failed to load: `
      return loadFailure(cause, file, at, prefix, prefix + describeCause(cause))
    },
  )

// Packaging, "Packed Thread Endpoints": an optional registry whose keys are endpoint paths with a method suffix, mounted
// in the local route namespace (server design note rule 17).
const collectEndpoints = (
  pkg: Package,
  name: string,
  loaders: unknown,
  endpoints: DiscoveredEndpoint[],
  issues: Issue[],
) => {
  if (loaders === undefined) {
    return
  }
  if (!Predicate.isObject(loaders)) {
    const message = `${name} exports threadEndpoints that is not an object of loaders`
    issues.push(issue("package_invalid", pkg.file, "threadEndpoints", message))
    return
  }
  for (const [key, loader] of Object.entries(loaders)) {
    const at = `threadEndpoints.${key}`
    endpoints.push({ file: pkg.file, path: at, spec: key, load: loading(pkg.file, name, at, loader), package: pkg })
  }
}

const collectDefinitions = (
  pkg: Package,
  name: string,
  exports: Record<string, unknown>,
  definitions: Discovered[],
  issues: Issue[],
) => {
  const { file, signature } = pkg
  for (const kind of KINDS) {
    const plural = pluralKind(kind)
    const loaders = exports[plural]
    if (loaders === undefined && kind === "effect") {
      continue
    }
    if (!Predicate.isObject(loaders)) {
      issues.push({
        code: "package_invalid",
        severity: "error",
        message:
          loaders === undefined
            ? `${name} does not export ${plural}. A package exports every registry except effects and threadEndpoints, even when it is empty.`
            : `${name} exports ${plural} that is not an object of loaders`,
        file,
        path: plural,
      })
      continue
    }
    for (const [key, loader] of Object.entries(loaders)) {
      const at = `${plural}.${key}`
      const load = Effect.map(loading(file, name, at, loader), (value) => withSignature(value, signature))
      definitions.push({
        kind,
        name: key,
        qualifiedName: `${signature.packageId}/${key}`,
        package: pkg,
        file,
        path: at,
        load,
      })
    }
  }
}

export const packageDirs = Effect.fn(function* (root: string, source: Source) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = source === "npm" ? path.join(root, "node_modules") : path.join(root, "agents", "packed")
  const issues: Issue[] = []
  const directories: string[] = []
  const entriesOf = (directory: string) =>
    fs.readDirectory(directory).pipe(
      Effect.map((entries) => entries.toSorted()),
      Effect.catch((error) => {
        const file = path.relative(root, directory)
        issues.push(issue("package_invalid", file, "", `Spindle cannot read ${file} as a directory. ${error.message}`))
        return Effect.succeed([])
      }),
    )
  if (yield* fs.exists(dir).pipe(Effect.orElseSucceed(() => true))) {
    for (const entry of yield* entriesOf(dir)) {
      if (entry.startsWith(".")) {
        continue
      }
      const full = path.join(dir, entry)
      if (entry.startsWith("@")) {
        for (const child of yield* entriesOf(full)) {
          directories.push(path.join(full, child))
        }
      } else {
        directories.push(full)
      }
    }
  }
  return { directories, issues }
})

export interface PublicationTarget {
  readonly directory: string
  readonly bundled: ReadonlySet<string>
}

const localPath = /^(?:file:|link:|git\+file:|[a-z]:|[.\\/]|~[\\/])/iu
const localArchive = /^[^:/\\]+\.(?:tgz|tar|tar\.gz)$/iu

// npm treats owner/repo as a GitHub shorthand and deeper bare paths as directories.
const localDependency = (spec: string) => {
  const value = spec.trim()
  if (localPath.test(value) || localArchive.test(value)) {
    return true
  }
  const [source = ""] = value.split("#", 1)
  return !source.includes(":") && source.split("/").length > 2
}

// npm can place a dependency beside its parent or higher in the archive.
const bundledDependency = (bundled: ReadonlySet<string>, owner: string, name: string) => {
  let directory = owner
  while (directory) {
    if (bundled.has(`${directory}/node_modules/${name}`)) {
      return true
    }
    directory = directory.slice(0, Math.max(0, directory.lastIndexOf("/node_modules/")))
  }
  return bundled.has(`node_modules/${name}`)
}

const optionalDependency = (manifest: Record<string, unknown>, field: string, name: string) => {
  if (field === "dependencies") {
    return Predicate.isObject(manifest.optionalDependencies) && Object.hasOwn(manifest.optionalDependencies, name)
  }
  const meta = Predicate.isObject(manifest.peerDependenciesMeta) ? manifest.peerDependenciesMeta[name] : undefined
  return Predicate.isObject(meta) && meta.optional === true
}

const checkLocalDependencies = (
  manifest: Record<string, unknown>,
  file: string,
  bundled: ReadonlySet<string>,
  owner: string,
  issues: Issue[],
) => {
  for (const field of ["dependencies", "peerDependencies"]) {
    const dependencies = manifest[field]
    if (!Predicate.isObject(dependencies)) {
      continue
    }
    for (const [name, spec] of Object.entries(dependencies)) {
      if (typeof spec !== "string" || !localDependency(spec) || optionalDependency(manifest, field, name)) {
        continue
      }
      if (field === "dependencies" && bundledDependency(bundled, owner, name)) {
        continue
      }
      const message =
        field === "peerDependencies"
          ? `Replace the local peer path for ${name} with a published version.`
          : `Bundle ${name} or replace its local path with a published dependency.`
      issues.push(issue("package_invalid", file, `${field}.${name}`, message))
    }
  }
}

export const loadPackages = Effect.fn("loadPackages")(function* (
  root: string,
  importFile: ImportFile,
  npm: readonly string[],
  publicationTarget?: PublicationTarget,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const definitions: Discovered[] = []
  const endpoints: DiscoveredEndpoint[] = []
  const packages: Package[] = []
  const issues: Issue[] = []
  const declared: string[] = []
  const report = (code: Issue["code"], file: string, message: string, severity: Issue["severity"] = "error") =>
    issues.push({ code, severity, message, file, path: "" })

  // A failed check counts as present, so the read that follows reports the cause as an issue.
  const exists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => true))

  const readPackageJson = Effect.fn(function* (dir: string, required: boolean) {
    const manifestFile = path.join(dir, "package.json")
    const relativeManifest = path.relative(root, manifestFile)
    if (!(yield* exists(manifestFile))) {
      if (required) {
        report("package_invalid", relativeManifest, `${relativeManifest} does not exist`)
      }
      return
    }
    const read = yield* fs.readFileString(manifestFile).pipe(
      Effect.mapError(describeCause),
      Effect.flatMap((text) => Effect.try({ try: (): unknown => JSON.parse(text), catch: describeCause })),
      Effect.result,
    )
    if (Result.isFailure(read) || !Predicate.isObject(read.success)) {
      const reason = Result.isFailure(read) ? read.failure : "It holds JSON that is not an object."
      report(
        "package_invalid",
        relativeManifest,
        `${relativeManifest} is not a JSON object. ${reason}`,
        required ? "error" : "warning",
      )
      return
    }
    return { manifest: read.success, relativeManifest }
  })

  const readManifest = Effect.fn(function* (dir: string, source: Source, target: PublicationTarget | undefined) {
    const required = source === "local" || target !== undefined
    const info = yield* readPackageJson(dir, required)
    if (!info) {
      return
    }
    const { manifest, relativeManifest } = info
    if (manifest.standardagent === undefined) {
      if (required) {
        report("package_invalid", relativeManifest, `${relativeManifest} has no standardagent field`)
      }
      return
    }
    if (target) {
      if (!Predicate.isObject(manifest.standardagent) || !isStringArray(manifest.standardagent.entryAgents)) {
        issues.push(
          issue(
            "package_invalid",
            relativeManifest,
            "standardagent.entryAgents",
            "Expected an array of entry agent names",
          ),
        )
        return
      }
      checkLocalDependencies(manifest, relativeManifest, target.bundled, "", issues)
      for (const owner of target.bundled) {
        const child = yield* readPackageJson(path.join(dir, owner), true)
        if (child) {
          checkLocalDependencies(child.manifest, child.relativeManifest, target.bundled, owner, issues)
        }
      }
    }
    const name = typeof manifest.name === "string" ? manifest.name : path.relative(root, dir)
    if (!isStringArray(manifest.keywords) || !manifest.keywords.includes("standardagent")) {
      report(
        "package_keyword_missing",
        relativeManifest,
        `${name} must list "standardagent" in its package.json keywords`,
      )
    }
    if (!(name.startsWith("@") ? name.slice(name.indexOf("/") + 1) : name).startsWith("standardagent-")) {
      report(
        "package_name_prefix",
        relativeManifest,
        `${name} should have a name that starts with standardagent-`,
        "warning",
      )
    }
    return { manifest, name, relativeManifest }
  })

  const loadPackage = Effect.fn(function* (dir: string, source: Source) {
    const target = dir === publicationTarget?.directory ? publicationTarget : undefined
    const info = yield* readManifest(dir, source, target)
    if (!info) {
      return
    }
    const { manifest, name, relativeManifest } = info
    declared.push(...declaredEntries(name, manifest))
    const located = yield* Effect.result(packageEntry(dir, manifest))
    if (Result.isFailure(located)) {
      report("package_invalid", relativeManifest, `${name} ${located.failure}`)
      return
    }
    const entry = located.success
    const file = path.relative(root, entry)
    const loaded = yield* Effect.result(importFile(file, path.toFileUrl(entry)))
    if (Result.isFailure(loaded)) {
      issues.push(...loaded.failure.issues)
      return
    }
    const exports = loaded.success
    const problem = metaProblem(exports.__meta)
    if (problem !== undefined || !Predicate.isObject(exports.__meta)) {
      report("package_meta_invalid", file, `${name} ${problem}`)
      return
    }
    const meta = exports.__meta
    const packageId = String(meta.packageId)
    if (someIndex(packages, (existing) => existing.signature.packageId === packageId)) {
      report("package_duplicate", relativeManifest, `${packageId} is installed more than once`)
      return
    }
    const listed: unknown = Array.isArray(meta.entryAgents) ? [...meta.entryAgents] : undefined
    const entryAgents = isStringArray(listed) ? listed : []
    // Definitions may rename a package, but its shared signature must keep plain data properties.
    const signature: PackageSignature = Object.seal({
      packageId,
      version: String(meta.version),
      source,
      packedAt: Number(meta.packedAt),
    })
    const pkg: Package = { signature, entryAgents, file, manifestFile: relativeManifest, manifest, meta }
    checkEntryAgents(pkg, issues, target ? "error" : "warning")
    if (Result.isFailure(SemVer.parse(signature.version))) {
      issues.push(issue("package_meta_invalid", file, "version", "__meta.version must be a semantic version"))
    }
    packages.push(pkg)
    collectDefinitions(pkg, name, exports, definitions, issues)
    collectEndpoints(pkg, name, exports.threadEndpoints, endpoints, issues)
  })

  const inspect = (dir: string, source: Source) =>
    loadPackage(dir, source).pipe(
      Effect.catchDefect((cause) =>
        Effect.sync(() =>
          report(
            "package_invalid",
            path.relative(root, path.join(dir, "package.json")),
            `The package in ${path.relative(root, dir)} threw while Spindle read it. ${describeCause(cause)}`,
          ),
        ),
      ),
    )

  if (publicationTarget !== undefined && !npm.includes(publicationTarget.directory)) {
    report(
      "package_invalid",
      path.relative(root, publicationTarget.directory),
      "npm did not install the requested package",
    )
  }
  for (const dir of npm) {
    yield* inspect(dir, "npm")
  }
  const local = yield* packageDirs(root, "local")
  issues.push(...local.issues)
  for (const dir of local.directories) {
    yield* inspect(dir, "local")
  }
  return { definitions, endpoints, packages, issues, declared }
})
