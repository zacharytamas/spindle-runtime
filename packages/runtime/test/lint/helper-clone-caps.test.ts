import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { PlatformLive } from "#platform"

type Cap = {
  readonly name: string
  readonly root: string
  readonly pattern: RegExp
  readonly limit: number
  readonly fix: string
}

// Caps lock today's known clones so agents cannot grow a fourth isRecord, a third
// optionalString/isStringArray, or more script option/median parsers before sharing one.
const caps: ReadonlyArray<Cap> = [
  {
    name: "isRecord",
    root: "packages/runtime/src",
    pattern: /^\s*const isRecord\s*=/,
    limit: 3,
    fix: "Export one isRecord beside isPlain in execution/redact.ts and import it.",
  },
  {
    name: "optionalString",
    root: "packages/runtime/src",
    // Schema.optional(string) bindings are a different helper; only guard clones count.
    pattern: /^\s*const optionalString\s*=\s*\(/,
    limit: 2,
    fix: "Share one optionalString type guard (for example next to everyIndex in untrusted.ts) and import it.",
  },
  {
    name: "isStringArray",
    root: "packages/runtime/src",
    pattern: /^\s*const isStringArray\s*=/,
    limit: 2,
    fix: "Share one hole-aware isStringArray that uses everyIndex and import it.",
  },
  {
    name: "option",
    root: "packages/runtime/scripts",
    pattern: /^\s*const option\s*=/,
    limit: 5,
    fix: "Extract one option parser into scripts/probe-args.ts and import it.",
  },
  {
    name: "median",
    root: "packages/runtime/scripts",
    pattern: /^\s*const median\s*=/,
    limit: 2,
    fix: "Extract one median helper into scripts/probe-args.ts and import it.",
  },
]

const skippedDirectories = new Set(["node_modules", "dist", ".git"])
const sourceExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"])

const collectSources = (
  root: string,
): Effect.Effect<ReadonlyArray<string>, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const entries = yield* fs.readDirectory(root)
    const found: Array<string> = []
    for (const entry of entries) {
      if (skippedDirectories.has(entry)) continue
      const full = path.join(root, entry)
      const info = yield* fs.stat(full)
      if (info.type === "Directory") {
        found.push(...(yield* collectSources(full)))
      } else if (sourceExtensions.has(path.extname(entry))) {
        found.push(full)
      }
    }
    return found
  })

const sitesFor = (source: string, pattern: RegExp): ReadonlyArray<number> =>
  source.split("\n").flatMap((line, index) => (pattern.test(line) ? [index + 1] : []))

describe("helper clone caps", () => {
  it("detects the helper declaration forms the caps watch", () => {
    expect(sitesFor("const isRecord = (value: unknown) => true", caps[0]!.pattern)).toEqual([1])
    expect(sitesFor("const optionalString = (value: unknown) => true", caps[1]!.pattern)).toEqual([1])
    expect(sitesFor("const isStringArray = (value: unknown) => true", caps[2]!.pattern)).toEqual([1])
    expect(sitesFor("const option = (name: string) => undefined", caps[3]!.pattern)).toEqual([1])
    expect(sitesFor("const median = (values: ReadonlyArray<number>) => 0", caps[4]!.pattern)).toEqual([1])
    expect(sitesFor("const optionalString = Schema.optional(string)", caps[1]!.pattern)).toEqual([])
  })

  it.effect("keeps each known helper clone set from growing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const workspace = yield* path.fromFileUrl(new URL("../../../../", import.meta.url))
      const over: Array<string> = []
      for (const cap of caps) {
        const files = yield* collectSources(path.join(workspace, cap.root))
        const sites = (yield* Effect.forEach(
          files,
          (file) =>
            Effect.map(fs.readFileString(file), (source) =>
              sitesFor(source, cap.pattern).map((line) => `${path.relative(workspace, file)}:${line}`),
            ),
          { concurrency: "unbounded" },
        )).flat()
        if (sites.length > cap.limit) {
          over.push(
            `${cap.name}: ${sites.length} copies (cap ${cap.limit}). ${cap.fix} Found:\n${sites.map((site) => `  ${site}`).join("\n")}`,
          )
        }
      }
      expect(over).toEqual([])
    }).pipe(Effect.provide(PlatformLive)),
  )
})
