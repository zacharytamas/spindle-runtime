import { Effect, FileSystem, Path } from "effect"
import { renderTypesInWorker } from "#platform"
import { inclusionProblem } from "#runtime/registry/tsconfig-inclusion.ts"
import { TypeRegistryError } from "#runtime/registry/typegen-render.ts"

// M7 design note rules 24 and 25: write or check the declaration file of a project's StandardAgentSpec registries.

export interface GenerateTypesOptions {
  readonly root: string
  // The declaration file. A relative path is relative to root, while the CLI's --out is relative to the working
  // directory. The default is .agents/types.d.ts.
  readonly out?: string
  // Compare the file with the definitions and the config instead of writing it.
  readonly check?: boolean
  // The TypeScript config that must compile the file, relative to root. The default is tsconfig.json.
  readonly projectConfig?: string
}

export interface GeneratedTypes {
  readonly file: string
  readonly changed: boolean
  readonly warnings: readonly string[]
}

const LOAD_SECONDS = 30
const LOADER_SECONDS = 120

// Each call reads the definitions afresh, so an edit made since the last call in this process is never missed.
const loadNames = (root: string) =>
  renderTypesInWorker(root, LOAD_SECONDS, LOADER_SECONDS).pipe(
    Effect.flatMap((rendered) =>
      "content" in rendered
        ? Effect.succeed(rendered.content)
        : Effect.fail(new TypeRegistryError({ message: rendered.failure })),
    ),
  )

const readCurrent = Effect.fn(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  return (yield* fs.exists(file)) ? yield* fs.readFileString(file) : undefined
})

// A reader sees the old file or the new one: the new text is written beside it and renamed over it.
const publish = Effect.fn(function* (file: string, content: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if ((yield* readCurrent(file)) === content) {
    return false
  }
  yield* fs.makeDirectory(path.dirname(file), { recursive: true })
  const staged = `${file}.${crypto.randomUUID()}.tmp`
  yield* fs.writeFileString(staged, content, { flag: "wx" }).pipe(
    Effect.andThen(fs.rename(staged, file)),
    Effect.onError(() => Effect.ignore(fs.remove(staged, { force: true }))),
  )
  return true
})

const check = Effect.fn(function* (file: string, content: string, excluded: string | undefined) {
  const current = yield* readCurrent(file)
  const problems = [
    current === undefined ? `${file} does not exist. Run spindle types to generate it.` : undefined,
    current !== undefined && current !== content
      ? `${file} does not match the definitions. Run spindle types to regenerate it.`
      : undefined,
    excluded,
  ].filter((problem) => problem !== undefined)
  if (problems.length > 0) {
    return yield* new TypeRegistryError({ message: problems.join("\n") })
  }
})

export const generateTypes = (options: GenerateTypesOptions) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const root = path.resolve(options.root)
    const file = path.resolve(root, options.out ?? ".agents/types.d.ts")
    const content = yield* loadNames(root)
    const excluded = yield* inclusionProblem(path.resolve(root, options.projectConfig ?? "tsconfig.json"), file, root)
    if (options.check === true) {
      yield* check(file, content, excluded)
      return { file, changed: false, warnings: [] } satisfies GeneratedTypes
    }
    const changed = yield* publish(file, content)
    return { file, changed, warnings: excluded === undefined ? [] : [excluded] } satisfies GeneratedTypes
  })
