import { describe, expect, it } from "@effect/vitest"
import { ConfigProvider, Console, Effect, Exit, FileSystem, Path } from "effect"
import { Command } from "effect/cli"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { PlatformLive, platformName } from "#platform"
import { spindle } from "#runtime/cli/main.ts"
import { packageArchive } from "#runtime/cli/validate-package.ts"
import { spindle as startSpindle } from "#runtime/test/cli/processes.ts"
import { packageEntryNames } from "#runtime/test/package-entry-fixture.ts"
import { project } from "#runtime/test/registry/typegen-fixture.ts"

const run = (...args: readonly string[]) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fixtures = yield* path.fromFileUrl(new URL("../../../conformance/fixtures/", import.meta.url))
    const lines: string[] = []
    const capture = { ...globalThis.console, log: (...parts: readonly unknown[]) => lines.push(parts.join(" ")) }
    const argv = args.map((arg) => (arg.startsWith("@") ? path.join(fixtures, arg.slice(1)) : arg))
    const exit = yield* Command.runWith(spindle, { version: "test" })(["validate", ...argv]).pipe(
      Effect.provideService(Console.Console, capture),
      Effect.exit,
    )
    return { exit, lines }
  }).pipe(Effect.provide(PlatformLive))

const copyFixture = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const fixture = yield* path.fromFileUrl(new URL(`../../../conformance/fixtures/${name}`, import.meta.url))
    const root = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "spindle-cli-" }), "project")
    yield* fs.copy(fixture, root)
    return root
  })

const brokenManifest = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const fixture = yield* path.fromFileUrl(
    new URL("../../../conformance/fixtures/invalid/broken-manifest", import.meta.url),
  )
  const root = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "spindle-cli-" }), "project")
  yield* fs.copy(fixture, root)
  yield* fs.makeDirectory(path.join(root, "agents", "packed", "sample"), { recursive: true })
  yield* fs.writeFileString(path.join(root, "agents", "packed", "sample", "package.json"), "{")
  return root
})

const multilineLoader = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "spindle-cli-" }), "project")
  const dir = path.join(root, "agents", "packed", "standardagent-multiline")
  yield* fs.makeDirectory(dir, { recursive: true })
  yield* fs.writeFileString(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "standardagent-multiline", type: "module", keywords: ["standardagent"], standardagent: {} }),
  )
  yield* fs.writeFileString(
    path.join(dir, "index.js"),
    [
      "export const agents = {}",
      "export const handlers = {}",
      "export const prompts = {}",
      "export const models = {}",
      "export const hooks = {}",
      'export const tools = { multiline: async () => { throw new Error("first line\\nsecond line") } }',
      'export const __meta = { packageId: "standardagent-multiline", version: "1.0.0", entryAgents: [], packedAt: 0 }',
    ].join("\n"),
  )
  return root
})

// A copy of a fixture package whose package.json the edit rewrites.
const editedPackage = (fixture: string, edit: (manifest: Record<string, unknown>) => Record<string, unknown>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dir = yield* copyFixture(fixture)
    const file = path.join(dir, "package.json")
    yield* fs.writeFileString(file, JSON.stringify(edit(JSON.parse(yield* fs.readFileString(file)))))
    return dir
  })

// The --package tests run up to six serial npm processes, and a full-suite load slows every test here 3 to 5 times.
describe("spindle validate", { timeout: 20_000 }, () => {
  // This copies a second runtime and starts two real CLI processes. Use the same budget as validate-isolation.
  it.live(
    "inspects XDG routes without reading project overrides or printing credentials",
    () =>
      Effect.gen(function* () {
        const { fs, root, runtime, write, at } = yield* project
        // The project and CLI load distinct built-in factories. Keep TypeScript sources outside node_modules.
        const local = at("local-runtime")
        yield* fs.makeDirectory(local)
        yield* fs.copyFile(`${runtime}/package.json`, `${local}/package.json`)
        yield* fs.copy(`${runtime}/src`, `${local}/src`)
        yield* fs.symlink(`${runtime}/node_modules`, `${local}/node_modules`)
        yield* fs.symlink(local, at("node_modules/spindle-runtime"))
        for (const [name, model] of [
          ["main", "claude-test"],
          ["plain", "claude-plain"],
        ] as const) {
          yield* write(
            `agents/models/${name}.ts`,
            `import { anthropic } from "spindle-runtime"
export default { name: "${name}", provider: anthropic, model: "${model}" }`,
          )
        }
        yield* write("spindle.toml", "invalid project file")
        yield* write(
          "config/spindle/config.toml",
          `[providers.direct]
type = "anthropic"
base_url = "https://team.test/api"
api_key_env = "WORK_TOKEN"
[[routes]]
provider = "anthropic"
model = "claude-test"
via = "direct"
[[routes]]
provider = "anthropic"
model = "other-test-only-key"
via = "direct"`,
        )
        const options = {
          cwd: root,
          env: {
            SPINDLE_CONFIG: "",
            XDG_CONFIG_HOME: at("config"),
            WORK_TOKEN: "test-only-key",
            ANTHROPIC_API_KEY: "test-only-key-direct",
            ANTHROPIC_BASE_URL: "https://team.test/other",
          },
        }
        const child = yield* startSpindle(root, ["validate", "--routes", "--json"], options)
        expect(yield* child.exit, child.err.join("\n")).toBe(0)
        const output = child.out.join("\n")
        expect(output).not.toContain("test-only-key")
        expect(JSON.parse(output)).toMatchObject({
          routes: [
            {
              kind: "routed",
              definition: "main",
              provider: "anthropic",
              model: "claude-test",
              connection: "direct",
              origin: "https://team.test",
              credentials: "configured",
            },
            {
              kind: "direct",
              definition: "plain",
              connection: null,
              origin: "https://team.test",
              credentials: "configured",
            },
            {
              kind: "unmatched",
              definition: null,
              model: "other-[redacted]",
              connection: "direct",
              origin: null,
              credentials: null,
            },
          ],
        })
        const text = yield* startSpindle(root, ["validate", "--routes"], options)
        expect(yield* text.exit, text.err.join("\n")).toBe(0)
        const table = text.out.join("\n")
        expect(table).not.toContain("test-only-key")
        expect(table).toMatch(/^routed +main +anthropic +claude-test +direct /mu)
        expect(table).toMatch(/^direct +plain +anthropic +claude-plain +- /mu)
        expect(table).toMatch(/^unmatched +- +anthropic +other-\[redacted\] +direct /mu)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )

  it.effect("keeps JSON issues and routes when operator configuration cannot load", () =>
    Effect.gen(function* () {
      const { at, root, write } = yield* project
      const config = at("config.toml")
      const environment = ConfigProvider.layer(ConfigProvider.fromEnvRecord({ SPINDLE_CONFIG: config }))
      const plain = yield* run("--json", root).pipe(Effect.provide(environment))
      expect(Exit.isFailure(plain.exit)).toBe(true)
      const issues = [
        expect.objectContaining({
          code: "provider_config_invalid",
          severity: "error",
          message: expect.stringContaining(config),
        }),
      ]
      expect(JSON.parse(plain.lines.join("\n"))).toStrictEqual(issues)
      const listed = yield* run("--json", "--list", root).pipe(Effect.provide(environment))
      expect(Exit.isFailure(listed.exit)).toBe(true)
      expect(JSON.parse(listed.lines.join("\n"))).toStrictEqual({ definitions: [], issues })
      const missing = yield* run("--routes", "--json", root).pipe(Effect.provide(environment))
      expect(Exit.isFailure(missing.exit)).toBe(true)
      expect(JSON.parse(missing.lines.join("\n"))).toStrictEqual({
        issues,
        routes: [],
      })
      yield* write("config.toml", 'api_key = "secret-not-for-output')
      const malformed = yield* run("--routes", "--json", "--list", root).pipe(Effect.provide(environment))
      expect(Exit.isFailure(malformed.exit)).toBe(true)
      const output = malformed.lines.join("\n")
      expect(output).not.toContain("secret-not-for-output")
      expect(JSON.parse(output)).toStrictEqual({
        definitions: [],
        issues: [
          expect.objectContaining({
            code: "provider_config_invalid",
            severity: "error",
            message: expect.stringContaining("Malformed TOML"),
          }),
        ],
        routes: [],
      })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("reports a tool registration error separately from provider errors and skips route inspection", () =>
    Effect.gen(function* () {
      const { at, root, write } = yield* project
      yield* write("config.toml", '[tools.ask]\nproject = "private-path"\nagent = "assistant"')
      const environment = ConfigProvider.layer(ConfigProvider.fromEnvRecord({ SPINDLE_CONFIG: at("config.toml") }))
      const { exit, lines } = yield* run("--routes", "--json", root).pipe(Effect.provide(environment))
      expect(Exit.isFailure(exit)).toBe(true)
      const output = lines.join("\n")
      expect(output).not.toContain("private-path")
      expect(JSON.parse(output)).toStrictEqual({
        issues: [
          expect.objectContaining({ code: "tool_config_invalid", message: expect.stringContaining("tools.ask") }),
        ],
        routes: [],
      })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("prints the count of each kind and exits 0 for a valid directory", () =>
    Effect.gen(function* () {
      const { exit, lines } = yield* run("@agents-basic")
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(lines).toStrictEqual([
        "agents 3, prompts 3, tools 1, models 1, hooks 2, handlers 1, effects 1",
        "0 errors, 0 warnings",
      ])
    }),
  )

  it.effect("prints one line per issue as code, severity, path, and message, and exits 1", () =>
    Effect.gen(function* () {
      const { exit, lines } = yield* run("@invalid/both-sides-human")
      expect(Exit.isFailure(exit)).toBe(true)
      expect(lines[0]).toBe(
        "agent_both_sides_human error agents/agents/both_human.ts:sideB Both sides human is reserved in this version — runtimes reject it. Back at least one side with a prompt or handler.",
      )
      expect(lines.at(-1)).toBe("1 error, 0 warnings")
    }),
  )

  it.effect("exits 0 when every issue is a warning", () =>
    Effect.gen(function* () {
      const { exit, lines } = yield* run("@invalid/naming-warnings")
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(lines.at(-1)).toBe("0 errors, 4 warnings")
    }),
  )

  it.live("keeps definition console output on stderr during JSON validation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(`${root}/agents/tools`, { recursive: true })
      yield* fs.writeFileString(
        `${root}/agents/tools/noisy.js`,
        [
          'console.log("loading log")',
          'console.info("loading info")',
          'console.debug("loading debug")',
          'export default { description: "Noisy tool", execute: async () => ({ status: "success" }) }',
        ].join("\n"),
      )
      const child = yield* startSpindle(root, ["validate", "--json", root])
      expect(yield* child.exit).toBe(0)
      expect(JSON.parse(child.out.join("\n"))).toStrictEqual([])
      expect(child.err).toStrictEqual(["loading log", "loading info", "loading debug"])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("keeps the JSON routes array when validation errors prevent inspection", () =>
    Effect.gen(function* () {
      const { exit, lines } = yield* run("--routes", "--json", "@invalid/three-errors")
      expect(Exit.isFailure(exit)).toBe(true)
      expect(JSON.parse(lines.join("\n"))).toMatchObject({
        routes: [],
        issues: expect.arrayContaining([expect.objectContaining({ severity: "error" })]),
      })
    }),
  )

  it.effect("prints the issues as a JSON list of code, severity, message, and path with --json", () =>
    Effect.gen(function* () {
      const { exit, lines } = yield* run("--json", "@invalid/three-errors")
      expect(Exit.isFailure(exit)).toBe(true)
      const issues: unknown = JSON.parse(lines.join("\n"))
      expect(issues).toStrictEqual([
        expect.objectContaining({ code: "agent_both_sides_human", severity: "error", path: "sideB" }),
        expect.objectContaining({ code: "model_id_missing", severity: "error", path: "model" }),
        expect.objectContaining({ code: "prompt_tool_choice_invalid", severity: "error", path: "toolChoice" }),
      ])
      for (const issue of issues as Record<string, unknown>[]) {
        expect(Object.keys(issue).toSorted()).toStrictEqual(["code", "file", "message", "path", "severity"])
      }
    }),
  )

  it.effect("prints JSON for every issue when a package manifest is not JSON", () =>
    Effect.gen(function* () {
      const { exit, lines } = yield* run("--json", yield* brokenManifest)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(JSON.parse(lines.join("\n"))).toStrictEqual([
        expect.objectContaining({ code: "agent_both_sides_human", file: "agents/agents/both_human.ts" }),
        expect.objectContaining({ code: "package_invalid", file: "agents/packed/sample/package.json" }),
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("prints a multi-line issue message on one line and keeps its line break with --json", () =>
    Effect.gen(function* () {
      const root = yield* multilineLoader
      const message = "standardagent-multiline tools.multiline failed to load: first line\nsecond line"
      const text = yield* run(root)
      expect(Exit.isFailure(text.exit)).toBe(true)
      const physical = text.lines.join("\n").split("\n")
      expect(physical).toHaveLength(3)
      expect(physical[0]).toBe(
        "definition_load_failed error agents/packed/standardagent-multiline/index.js:tools.multiline standardagent-multiline tools.multiline failed to load: first line\\nsecond line",
      )
      expect(physical.at(-1)).toBe("1 error, 0 warnings")
      const json = yield* run("--json", root)
      expect(JSON.parse(json.lines.join("\n"))).toStrictEqual([
        expect.objectContaining({ code: "definition_load_failed", message }),
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("reports an empty or export-free file as missing its export when the runtime itself imports it", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const main = yield* path.fromFileUrl(new URL("../../src/cli/main.ts", import.meta.url))
      const root = yield* copyFixture("invalid/empty-files")
      const output = yield* spawner.string(
        ChildProcess.make(platformName, ["--conditions=spindle-source", main, "validate", "--json", root]),
      )
      expect(JSON.parse(output)).toStrictEqual(
        ["comment_only", "emptyfile", "unexported"].map((name) =>
          expect.objectContaining({ code: "definition_export_missing", file: `agents/tools/${name}.ts` }),
        ),
      )
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("loads each package entry shape when the runtime itself imports it", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const main = yield* path.fromFileUrl(new URL("../../src/cli/main.ts", import.meta.url))
      const root = yield* copyFixture("package-entries")
      const output = yield* spawner.string(
        ChildProcess.make(platformName, ["--conditions=spindle-source", main, "validate", "--json", "--list", root]),
      )
      const { definitions, issues } = JSON.parse(output)
      expect(issues).toStrictEqual([])
      expect(definitions.map((d: { qualifiedName: string }) => d.qualifiedName)).toStrictEqual(packageEntryNames)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("lists every definition by kind, qualified name, package, and name with --list", () =>
    Effect.gen(function* () {
      const { exit, lines } = yield* run("--list", "@namespace-isolation")
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(lines.slice(0, 9)).toStrictEqual([
        "KIND    QUALIFIED NAME       PACKAGE   NAME        VISIBILITY",
        "agent   packed-a/researcher  packed-a  researcher  entry",
        "agent   packed-b/writer      packed-b  writer      entry",
        "prompt  packed-a/researcher  packed-a  researcher  internal",
        "prompt  packed-b/writer      packed-b  writer      internal",
        "tool    packed-a/search      packed-a  search      internal",
        "tool    packed-b/search      packed-b  search      internal",
        "model   packed-a/fast        packed-a  fast        internal",
        "model   packed-b/fast        packed-b  fast        internal",
      ])
    }),
  )

  it.effect("validates a scoped package directory as npm installs it with --package", () =>
    Effect.gen(function* () {
      const { exit, lines } = yield* run("--package", "--list", "@scoped-pkg")
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(lines).toStrictEqual([
        "KIND    QUALIFIED NAME     PACKAGE     NAME    VISIBILITY",
        "agent   @scope/pkg/agent   @scope/pkg  agent   entry",
        "prompt  @scope/pkg/agent   @scope/pkg  agent   internal",
        "tool    @scope/pkg/lookup  @scope/pkg  lookup  internal",
        "model   @scope/pkg/fast    @scope/pkg  fast    internal",
        "package_name_prefix warning node_modules/@scope/pkg/package.json @scope/pkg should have a name that starts with standardagent-",
        "agents 1, prompts 1, tools 1, models 1, hooks 0, handlers 0, effects 0",
        "0 errors, 1 warning",
      ])
    }),
  )

  it.effect("validates a package tarball with --package", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const fixtures = yield* path.fromFileUrl(new URL("../../../conformance/fixtures/", import.meta.url))
      const { tarball } = yield* packageArchive(path.join(fixtures, "packed-a"))
      const { exit, lines } = yield* run("--package", "--json", tarball)
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(JSON.parse(lines.join("\n"))).toStrictEqual([
        expect.objectContaining({ code: "package_name_prefix", file: "node_modules/packed-a/package.json" }),
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("reports an entry that the package files leave out of the tarball with --package", () =>
    Effect.gen(function* () {
      const dir = yield* editedPackage("scoped-pkg", ({ main: _, ...manifest }) => ({
        ...manifest,
        exports: "./index.js",
        files: ["README.md"],
      }))
      const { exit, lines } = yield* run("--package", "--json", dir)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(JSON.parse(lines.join("\n"))).toStrictEqual([
        expect.objectContaining({
          code: "package_invalid",
          file: "node_modules/@scope/pkg/package.json",
          message: "@scope/pkg names the entry ./index.js, which does not exist",
        }),
        expect.objectContaining({ code: "package_name_prefix" }),
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("skips lifecycle scripts when packing and installing a directory", () =>
    Effect.gen(function* () {
      const dir = yield* editedPackage("scoped-pkg", (manifest) => ({
        ...manifest,
        scripts: { prepare: "exit 37", prepack: "exit 38", postinstall: "exit 39" },
      }))
      const { exit, lines } = yield* run("--package", "--list", dir)
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(lines.join("\n")).toContain("@scope/pkg/agent")
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("finds the installed target even when npm defaults to save-dev", () =>
    Effect.gen(function* () {
      const dir = yield* copyFixture("scoped-pkg")
      const child = yield* startSpindle(dir, ["validate", "--package", "--list", dir], {
        env: { npm_config_save_dev: "true" },
      })
      expect(yield* child.exit).toBe(0)
      expect(child.out.join("\n")).toContain("@scope/pkg/agent")
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("keeps the package out of the configured global npm prefix", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const prefix = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-global-" })
      const dir = yield* copyFixture("scoped-pkg")
      const child = yield* startSpindle(dir, ["validate", "--package", dir], {
        env: { npm_config_global: "true", npm_config_location: "global", npm_config_prefix: prefix },
      })
      const code = yield* child.exit
      expect(yield* fs.readDirectory(prefix)).toStrictEqual([])
      expect(code).toBe(0)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("rejects a local tarball dependency until its contents are bundled", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dependency = yield* copyFixture("scoped-pkg")
      const { tarball: archive } = yield* packageArchive(dependency)
      const dir = yield* editedPackage("packed-a", (manifest) => ({
        ...manifest,
        name: "standardagent-demo",
        dependencies: { "@scope/pkg": `file:${archive}` },
        bundleDependencies: ["@scope/pkg"],
      }))
      const missing = yield* run("--package", "--json", dir)
      expect(Exit.isFailure(missing.exit)).toBe(true)
      expect(JSON.parse(missing.lines.join("\n"))).toContainEqual(
        expect.objectContaining({ code: "package_invalid", path: "dependencies.@scope/pkg" }),
      )
      yield* fs.makeDirectory(path.join(dir, "node_modules", "@scope"), { recursive: true })
      yield* fs.copy(dependency, path.join(dir, "node_modules", "@scope", "pkg"))
      const { tarball: bundled } = yield* packageArchive(dir)
      yield* fs.remove(archive)
      const included = yield* run("--package", "--json", bundled)
      expect(Exit.isSuccess(included.exit), included.lines.join("")).toBe(true)
      expect(JSON.parse(included.lines.join("\n"))).toStrictEqual([])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("rejects a required local peer even when npm can install it, but skips optional peers", () =>
    Effect.gen(function* () {
      const peer = yield* editedPackage("scoped-pkg", () => ({ name: "@scope/pkg", version: "1.0.0" }))
      const { tarball } = yield* packageArchive(peer)
      const dir = yield* editedPackage("packed-a", (manifest) => ({
        ...manifest,
        name: "standardagent-demo",
        peerDependencies: { "@scope/pkg": `file:${tarball}`, optional: "file:/absent.tgz" },
        peerDependenciesMeta: { optional: { optional: true } },
      }))
      const { exit, lines } = yield* run("--package", "--json", dir)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(JSON.parse(lines.join("\n"))).toStrictEqual([
        expect.objectContaining({ code: "package_invalid", path: "peerDependencies.@scope/pkg", severity: "error" }),
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("requires a bundled package's local dependency to ship in the archive", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* editedPackage("packed-a", (manifest) => ({
        ...manifest,
        name: "standardagent-demo",
        dependencies: { middle: "1.0.0" },
        bundleDependencies: ["middle"],
      }))
      const middle = path.join(dir, "node_modules", "middle")
      yield* fs.makeDirectory(middle, { recursive: true })
      yield* fs.writeFileString(
        path.join(middle, "package.json"),
        JSON.stringify({
          name: "middle",
          version: "1.0.0",
          dependencies: { "@scope/pkg": "file:/absent.tgz" },
        }),
      )
      const missing = yield* run("--package", "--json", dir)
      expect(Exit.isFailure(missing.exit)).toBe(true)
      expect(JSON.parse(missing.lines.join("\n"))).toStrictEqual([
        expect.objectContaining({
          code: "package_invalid",
          file: "node_modules/standardagent-demo/node_modules/middle/package.json",
          path: "dependencies.@scope/pkg",
        }),
      ])
      yield* fs.makeDirectory(path.join(middle, "node_modules", "@scope"), { recursive: true })
      yield* fs.copy(yield* copyFixture("scoped-pkg"), path.join(middle, "node_modules", "@scope", "pkg"))
      const included = yield* run("--package", "--json", dir)
      expect(Exit.isSuccess(included.exit), included.lines.join("")).toBe(true)
      expect(JSON.parse(included.lines.join("\n"))).toStrictEqual([])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("reports a missing pack artifact before trying to install it", () =>
    Effect.gen(function* () {
      const dir = yield* copyFixture("scoped-pkg")
      const child = yield* startSpindle(dir, ["validate", "--package", "--json", dir], {
        env: { npm_config_dry_run: "true" },
      })
      expect(yield* child.exit).toBe(1)
      expect(JSON.parse(child.out.join("\n"))).toStrictEqual([
        expect.objectContaining({
          code: "package_invalid",
          message: expect.stringContaining("one .tgz archive, found 0"),
        }),
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("fails publication when the manifest advertises a different entry agent", () =>
    Effect.gen(function* () {
      const dir = yield* editedPackage("scoped-pkg", (manifest) => ({
        ...manifest,
        name: "standardagent-demo",
        standardagent: { entryAgents: ["ghost"] },
      }))
      const { exit, lines } = yield* run("--package", "--json", dir)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(JSON.parse(lines.join("\n"))).toStrictEqual([
        expect.objectContaining({ code: "package_entry_agents_mismatch", severity: "error" }),
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("rejects a null standardagent field in a package manifest", () =>
    Effect.gen(function* () {
      const dir = yield* editedPackage("scoped-pkg", (manifest) => ({ ...manifest, standardagent: null }))
      const { exit, lines } = yield* run("--package", "--json", dir)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(JSON.parse(lines.join("\n"))).toStrictEqual([
        expect.objectContaining({ code: "package_invalid", path: "standardagent.entryAgents" }),
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("rejects a package without its own standardagent field even when a dependency has one", () =>
    Effect.gen(function* () {
      const { tarball: dependency } = yield* packageArchive(
        yield* editedPackage("scoped-pkg", (manifest) => ({
          ...manifest,
          name: "@scope/standardagent-dep",
        })),
      )
      const dir = yield* editedPackage("scoped-pkg", ({ standardagent: _, ...manifest }) => ({
        ...manifest,
        name: "standardagent-unmarked",
        dependencies: { "@scope/standardagent-dep": `file:${dependency}` },
      }))
      const { exit, lines } = yield* run("--package", "--json", dir)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(JSON.parse(lines.join("\n"))).toStrictEqual([
        {
          code: "package_invalid",
          severity: "error",
          message: "node_modules/standardagent-unmarked/package.json has no standardagent field",
          file: "node_modules/standardagent-unmarked/package.json",
          path: "",
        },
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )
})
