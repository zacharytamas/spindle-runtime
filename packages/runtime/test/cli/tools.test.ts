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
completion = "interactive"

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

it.live(
  "checks the interactive question binding without probing arguments or running a model",
  () =>
    Effect.gen(function* () {
      const { root, at, fs, write } = yield* project
      const env = { SPINDLE_CONFIG: at("operator.toml") }
      yield* write(
        "operator.toml",
        `[tools.plan]
project = ${JSON.stringify(root)}
agent = "planner"
description = "Plan"
completion = "interactive"`,
      )
      yield* write(
        "agents/tools/ask.ts",
        `import {z} from "zod"
export default { description:"Ask", args:z.object({}),execute:async()=>({status:"success",result:"done"}) }`,
      )
      yield* write(
        "agents/prompts/plan.ts",
        `import {z} from "zod"
import {writeFileSync} from "node:fs"
export default {name:"plan",prompt:"Plan",model:"unused",tools:["ask"],requiredSchema:z.object({
  optional:z.string().default(()=>{writeFileSync(${JSON.stringify(at("probed"))},"x");return "x"})
})}`,
      )
      const describe = Effect.fnUntraced(function* (sideA: object, sideB: object) {
        yield* write("agents/agents/planner.ts", `export default ${JSON.stringify({ name: "planner", sideA, sideB })}`)
        const child = yield* spindle(root, ["tools", "describe", "plan", "--json"], { env })
        return { exit: yield* child.exit, reply: JSON.parse(child.out.join("")) }
      })
      const side = { prompt: "plan", stopTool: "ask", stopToolResponseProperty: "turn" }
      const human = { human: true }
      expect(yield* describe(side, human)).toMatchObject({
        exit: 0,
        reply: { name: "plan", description: "Plan", inputSchema: { required: ["message"] } },
      })
      for (const bad of [
        { prompt: "plan" },
        { ...side, stopTool: "missing" },
        { ...side, stopToolResponseProperty: "" },
        { ...side, stopToolResponseProperty: "   " },
      ]) {
        expect(yield* describe(bad, human)).toMatchObject({
          exit: 1,
          reply: { code: "invalid_config", message: expect.stringContaining("stopTool") },
        })
      }
      expect(yield* describe(side, { prompt: "plan" })).toMatchObject({ exit: 1, reply: { code: "invalid_config" } })
      expect(yield* fs.exists(at("probed"))).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  35_000,
)
