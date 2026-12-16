import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { PlatformLive } from "#platform"
import { spindle } from "#runtime/test/cli/processes.ts"
import { project } from "#runtime/test/registry/typegen-fixture.ts"

it.live(
  "lists registered aliases and validates the current project without importing a registered project",
  () =>
    Effect.gen(function* () {
      const { at, fs, root, write } = yield* project
      const marker = at("imported")
      yield* write(
        "other/agents/agents/expert.ts",
        `import { writeFileSync } from "node:fs"
writeFileSync(${JSON.stringify(marker)}, "imported")
throw new Error("unrelated project")`,
      )
      const options = { cwd: root, env: { SPINDLE_CONFIG: at("config.toml") } }
      yield* write(
        "config.toml",
        `[tools.lookup]
project = ${JSON.stringify(at("other"))}
agent = "expert"
input = "structured"

[tools.ask]
project = ${JSON.stringify(at("missing"))}
agent = "assistant"
completion = "reply"`,
      )
      const list = yield* spindle(root, ["tools", "list"], options)
      expect(yield* list.exit, list.err.join("\n")).toBe(0)
      expect(list.out).toStrictEqual(["ask", "lookup"])
      const validate = yield* spindle(root, ["validate", "--json"], options)
      expect(yield* validate.exit, validate.err.join("\n")).toBe(0)
      expect(yield* fs.exists(marker)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  20_000,
)
