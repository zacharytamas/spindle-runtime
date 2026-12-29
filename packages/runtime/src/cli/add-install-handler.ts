import { Effect, Exit, FileSystem, Option, Path } from "effect"
import type { PlatformError } from "effect"
import { sha256Hex } from "#platform"
import { installPackage } from "#runtime/cli/validate-package.ts"
import { env } from "#runtime/operator/config.ts"

const INSTALLED = ["node_modules", "package.json", "package-lock.json"]

// One file can have several paths. The end of the path may not exist yet, or be a link to a file that does not.
const canonical = (
  file: string,
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const missing = Effect.fnUntraced(function* () {
      const folder = yield* canonical(path.dirname(file))
      const target = yield* Effect.option(fs.readLink(file))
      return Option.isSome(target)
        ? yield* canonical(path.resolve(folder, target.value))
        : path.join(folder, path.basename(file))
    })
    return yield* fs
      .realPath(file)
      .pipe(
        Effect.catchTag("PlatformError", (error) =>
          error.reason._tag === "NotFound" && path.dirname(file) !== file ? missing() : Effect.fail(error),
        ),
      )
  })

// An update is checked against the tools of one operator file only, so files do not share an installation.
// No package name starts with an underscore.
export const locate = Effect.fnUntraced(function* (home: string, file: string, name: string) {
  const path = yield* Path.Path
  const usual = path.join(home, ".config", "spindle", "config.toml")
  const identity = yield* canonical(file)
  const owner = identity === (yield* canonical(usual)) ? [] : [`_${sha256Hex(identity).slice(0, 16)}`]
  return {
    project: path.join(home, ".local", "share", "spindle", ...owner, ...name.split("/")),
    lock: `${identity}.lock`,
    // A client may not pass on the variable that led here, such as XDG_CONFIG_HOME.
    clientEnv: file === usual && (yield* env("SPINDLE_CONFIG")) === undefined ? {} : { SPINDLE_CONFIG: file },
  }
})

// Installs a copy to check. It sits beside the project, so its relative links still work once it moves there.
export const installTrial = Effect.fnUntraced(function* (project: string, spec: string, dryRun: boolean) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.dirname(project)
  if (!dryRun) {
    yield* fs.makeDirectory(directory, { recursive: true })
  }
  const trial = yield* fs.makeTempDirectoryScoped({ prefix: ".spindle-add-", ...(!dryRun && { directory }) })
  // Spindle loads a project from its agents folder, which stays empty here.
  yield* fs.makeDirectory(path.join(trial, "agents"))
  yield* fs.writeFileString(
    path.join(trial, "package.json"),
    `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`,
  )
  yield* installPackage(trial, spec)
  return trial
})

// Moves the checked files into the project, because a second npm install could resolve other versions.
export const promote = Effect.fnUntraced(function* (trial: string, project: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const previous = path.join(trial, "previous")
  yield* fs.makeDirectory(previous)
  yield* fs.makeDirectory(path.join(project, "agents"), { recursive: true })
  const move = Effect.fnUntraced(function* (name: string, from: string, to: string) {
    if (yield* fs.exists(path.join(from, name))) {
      yield* fs.rename(path.join(from, name), path.join(to, name))
    }
  })
  yield* Effect.forEach(
    INSTALLED,
    (name) =>
      Effect.acquireRelease(move(name, project, previous), (_, exit) =>
        Exit.isSuccess(exit)
          ? Effect.void
          : Effect.ignore(
              Effect.andThen(
                fs.remove(path.join(project, name), { recursive: true, force: true }),
                move(name, previous, project),
              ),
            ),
      ).pipe(Effect.andThen(move(name, trial, project))),
    { concurrency: 1, discard: true },
  ).pipe(Effect.scoped, Effect.uninterruptible)
})
