import { Effect, FileSystem, Path, Predicate, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { issue } from "#runtime/registry/definition.ts"
import { describeCause } from "#runtime/untrusted.ts"

// npm 10 can still invoke prepare with --ignore-scripts. Give it a shell that ignores the command.
const npm = (cwd: string, args: readonly string[]) =>
  Effect.gen(function* () {
    const child = yield* ChildProcess.make(
      "npm",
      [...args, "--ignore-scripts", "--script-shell=/usr/bin/true", "--loglevel=error"],
      {
        cwd,
        stdin: "ignore",
      },
    )
    const { code, output, errors } = yield* Effect.all(
      {
        code: child.exitCode,
        output: Stream.mkString(Stream.decodeText(child.stdout)),
        errors: Stream.mkString(Stream.decodeText(child.stderr)),
      },
      { concurrency: 3 },
    )
    if (code !== 0) {
      return yield* Effect.fail(`npm ${args[0]} exited with code ${code}. ${(errors || output).trim()}`)
    }
    return output
  }).pipe(Effect.scoped)

// Saves one package as a direct dependency of the project at root, whatever the operator's npm settings say.
export const installPackage = (root: string, spec: string, extra: readonly string[] = []) =>
  npm(root, [
    "install",
    spec,
    "--no-global",
    "--location=project",
    "--prefix",
    root,
    "--save",
    "--save-prod",
    "--no-audit",
    "--no-fund",
    ...extra,
  ])

const parseJson = (text: string) => Effect.try({ try: (): unknown => JSON.parse(text), catch: describeCause })

const bundledManifest =
  /^(?<directory>node_modules\/(?:@[^/]+\/)?[^/]+(?:\/node_modules\/(?:@[^/]+\/)?[^/]+)*)\/package\.json$/u

// npm reports archive contents even for a dry run on an existing tarball.
export const packageArchive = (target: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const absolute = yield* fs.realPath(path.resolve(target))
    const directory = (yield* fs.stat(absolute)).type === "Directory"
    const packed = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-pack-" })
    const mode = directory ? ["--pack-destination", packed] : ["--dry-run"]
    const report = yield* parseJson(yield* npm(packed, ["pack", absolute, "--json", ...mode]))
    const result: unknown = Array.isArray(report) && report.length === 1 ? report[0] : undefined
    if (!Predicate.isObject(result) || !Array.isArray(result.files)) {
      return yield* Effect.fail("Expected a file list for one npm archive.")
    }
    const bundled = new Set<string>()
    for (const file of result.files) {
      if (Predicate.isObject(file) && typeof file.path === "string") {
        const directoryPath = bundledManifest.exec(file.path)?.groups?.directory
        if (directoryPath) {
          bundled.add(directoryPath)
        }
      }
    }
    if (!directory) {
      return { tarball: absolute, bundled }
    }
    const archives = (yield* fs.readDirectory(packed)).filter((file) => file.endsWith(".tgz"))
    const [archive] = archives
    if (archives.length !== 1 || archive === undefined) {
      return yield* Effect.fail(`Expected npm pack to produce one .tgz archive, found ${archives.length}.`)
    }
    return { tarball: path.join(packed, archive), bundled }
  })

export const preparePackage = (target: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { tarball, bundled } = yield* packageArchive(target)
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-package-" })
    yield* fs.makeDirectory(path.join(root, "agents"))
    yield* fs.writeFileString(path.join(root, "package.json"), JSON.stringify({ private: true }))
    yield* installPackage(root, tarball, ["--no-package-lock"])
    const consumer = yield* parseJson(yield* fs.readFileString(path.join(root, "package.json")))
    const dependencies = Predicate.isObject(consumer) ? consumer.dependencies : undefined
    const names = Predicate.isObject(dependencies) ? Object.keys(dependencies) : []
    const [name] = names
    if (names.length !== 1 || !name) {
      return yield* Effect.fail(`Expected npm install to save one direct dependency, found ${names.length}.`)
    }
    return { root, publicationTarget: { directory: path.join(root, "node_modules", name), bundled } }
  }).pipe(
    Effect.mapError((failure) => {
      const reason = typeof failure === "string" ? failure : describeCause(failure)
      return issue("package_invalid", target, "", `Spindle could not prepare ${target} for validation. ${reason}`)
    }),
  )
