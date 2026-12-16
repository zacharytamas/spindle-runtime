import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { ThreadState } from "@standardagents/spec"
import { afterEach, expect, test } from "vitest"
import { prompts, tools } from "#expert/definitions.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

const fixture = (includeExamples = true) => {
  const workspace = mkdtempSync(path.join(tmpdir(), "package-expert-"))
  roots.push(workspace)
  const pkg = path.join(workspace, "store")
  const scope = path.join(workspace, "node_modules", "@demo")
  mkdirSync(scope, { recursive: true })
  mkdirSync(pkg)
  symlinkSync(pkg, path.join(scope, "math"), "dir")
  writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({
      name: "@demo/math",
      version: "1.2.3",
      type: "module",
      exports: { ".": { import: "./index.d.ts" } },
    }),
  )
  writeFileSync(path.join(pkg, "index.d.ts"), 'export * as math from "./math.js"')
  writeFileSync(path.join(pkg, "math.d.ts"), "// public API\nexport declare function twice(n: number): number")
  const results: string[] = []
  const state: Pick<ThreadState, "arguments" | "stopSession" | "context"> = {
    context: {},
    arguments: {
      input: { package: "@demo/math", question: "How do I double a number?", include_examples: includeExamples },
      config: { format: "explained" },
      workspace,
    },
    stopSession: async ({ result } = {}) => {
      if (result) {
        results.push(result)
      }
    },
  }
  return { state: state as ThreadState, results, pkg, workspace }
}

const snippet = 'import { math } from "@demo/math"\nexport const result = math.twice(21)'
const answer = { summary: "Use twice.", explanation: "It takes a number.", snippet }

test("binds lookup to the caller's package and workspace", async () => {
  const schema = (await prompts.package_api_expert()).requiredSchema
  const { state } = fixture()
  expect(schema?.safeParse(state.arguments).success).toBe(true)
  for (const input of [{ package: "../local" }, { package: "other", workspace: "/tmp" }]) {
    expect(schema?.safeParse({ ...state.arguments, input: { question: "how", ...input } }).success).toBe(false)
  }
  const search = await tools.search_declarations()
  expect((await search.execute(state, { symbol: "twice" })).result).toContain("math.d.ts:2")
  const read = await tools.read_declaration()
  expect((await read.execute(state, { file: "math.d.ts", line: 2 })).result).toMatch(/^2 export/u)
  expect((await read.execute(state, { file: "../store/math.d.ts", line: 1 })).status).toBe("error")
})

test("reports a missing installation without guessing an answer", async () => {
  const { state, results } = fixture()
  state.arguments.input = { package: "@demo/missing", question: "Which function?" }
  const inspect = await tools.inspect_package()
  await inspect.execute(state)
  expect(results).toStrictEqual(["Could not find @demo/missing installed under that name in the workspace."])
})

test("uses the requested npm alias for imports and the manifest name for the version", async () => {
  const { state, workspace, pkg, results } = fixture()
  symlinkSync(pkg, path.join(workspace, "node_modules", "numbers"), "dir")
  state.arguments.input = { package: "numbers", question: "How do I double a number?" }
  const inspect = await tools.inspect_package()
  const inventory = await inspect.execute(state)
  expect(results).toHaveLength(0)
  expect(JSON.parse(inventory.result ?? "null")).toMatchObject({
    importName: "numbers",
    name: "@demo/math",
    version: "1.2.3",
  })

  const tool = await tools.answer_api_question()
  expect((await tool.execute(state, answer)).error).toContain("Import from numbers")
  const aliased = snippet.replace("@demo/math", "numbers")
  await tool.execute(state, { ...answer, snippet: aliased })
  expect(results[0]).toContain("@demo/math@1.2.3 (installed as numbers)")
  expect(results[0]).toContain(aliased)
  expect(results[0]).toContain("math.d.ts:2")
}, 20_000)

test("rejects a wrong call and reports the declaration behind the re-export on retry", async () => {
  const { state, results } = fixture()
  const tool = await tools.answer_api_question()
  for (const bad of [snippet.replace("21", '"21"'), snippet.replace("21", "21 as any"), `// @ts-nocheck\n${snippet}`]) {
    expect((await tool.execute(state, { ...answer, snippet: bad })).status).toBe("error")
  }
  expect(results).toHaveLength(0)
  expect((await tool.execute(state, answer)).status).toBe("success")
  expect(results).toStrictEqual([
    ["@demo/math@1.2.3", answer.summary, answer.explanation, `\`\`\`ts\n${snippet}\n\`\`\``, "math.d.ts:2"].join(
      "\n\n",
    ),
  ])
}, 20_000)

test("still checks the example when returning only prose", async () => {
  const { state, results } = fixture(false)
  const tool = await tools.answer_api_question()
  const rejected = await tool.execute(state, { ...answer, snippet: snippet.replace("twice", "missing") })
  expect(rejected.error).toContain("TS2339")
  await tool.execute(state, answer)
  expect(results).toStrictEqual([["@demo/math@1.2.3", answer.summary, answer.explanation, "math.d.ts:2"].join("\n\n")])
}, 20_000)

test("keeps unchecked code out of prose even when the example is hidden", async () => {
  const tool = await tools.answer_api_question()
  for (const includeExamples of [false, true]) {
    const { state, results } = fixture(includeExamples)
    for (const extra of [
      { summary: "Try this.\n\n```ts\nmath.twice(false)\n```" },
      { explanation: "~~~ts\nmath.twice(false)\n~~~" },
      { summary: "Try `math.twice(false)`" },
      { explanation: "<pre>math.twice(false)</pre>" },
      { snippet: `${snippet}\n/*\n\`\`\`\n*/` },
    ]) {
      expect((await tool.execute(state, { ...answer, ...extra })).status).toBe("error")
    }
    expect(results).toHaveLength(0)
  }
})

test("checks all external references but allows a suppression name in a string", async () => {
  const { state } = fixture()
  const tool = await tools.answer_api_question()
  for (const extra of [
    'export type T = import("other").T',
    'export type { T } from "other"',
    'export * from "other"',
    'export const x = import("other")',
    'import x = require("other")',
    'export const x = require("other")',
    'export const x = import("@demo/math/../other")',
    "export const x = import(variable)",
  ]) {
    const result = await tool.execute(state, { ...answer, snippet: `${snippet}\n${extra}` })
    expect(result.error).toContain("Import from @demo/math")
  }
  const hidden = snippet.replace(".twice", "\n// @ts-ignore\n.missing")
  expect((await tool.execute(state, { ...answer, snippet: hidden })).error).toContain("suppressions")
  const text = '\nexport const message = "@ts-ignore"'
  expect((await tool.execute(state, { ...answer, snippet: snippet + text })).status).toBe("success")
}, 20_000)

test("cites the overload selected for the actual call", async () => {
  const { state, results, pkg } = fixture()
  writeFileSync(
    path.join(pkg, "math.d.ts"),
    [
      "export declare function twice(n: string): string",
      "// Number overload",
      "export declare function twice(n: number): number",
    ].join("\n"),
  )
  const tool = await tools.answer_api_question()
  await tool.execute(state, answer)
  expect(results[0]).toMatch(/\n\nmath\.d\.ts:3$/u)
}, 20_000)

test("cites the namespace export when the example uses the namespace itself", async () => {
  const { state, results } = fixture()
  const tool = await tools.answer_api_question()
  await tool.execute(state, { ...answer, snippet: 'import { math } from "@demo/math"\nexport const api = math' })
  expect(results[0]).toMatch(/\n\nindex\.d\.ts:1$/u)
}, 20_000)

const namedCall = 'import {double as twice} from "@demo/math"\nexport const n = twice(2)'
const namespace = 'import * as math from "@demo/math"'
const wildcard = 'export * from "helper"'

test.each([
  ["renamed import", 'export {double} from "helper"', namedCall],
  ["renamed import via wildcard", wildcard, namedCall],
  ["namespace call", wildcard, `${namespace}\nexport const n = math.double(2)`],
  ["indexed member", wildcard, `${namespace}\nexport const fn = math["double"]`],
  ["qualified type", wildcard, `${namespace}\nexport type Input = math.Input`],
])(
  "cites the matching public re-export for a %s",
  async (_label, statement, example) => {
    const { state, results, pkg, workspace } = fixture()
    const dep = path.join(workspace, "node_modules", "helper")
    mkdirSync(dep)
    writeFileSync(
      path.join(dep, "package.json"),
      JSON.stringify({ name: "helper", type: "module", types: "index.d.ts" }),
    )
    writeFileSync(
      path.join(dep, "index.d.ts"),
      "export type Input = number\nexport declare function double(n: Input): number",
    )
    writeFileSync(path.join(pkg, "index.d.ts"), `export * from "./math.js"\n${statement}`)
    const tool = await tools.answer_api_question()
    await tool.execute(state, { ...answer, snippet: example })
    expect(results[0]).toMatch(/\n\nindex\.d\.ts:2$/u)
  },
  20_000,
)

test("finds symbols past column 500 and reuses the inventory only within one invocation", async () => {
  const { state, pkg } = fixture()
  const inspect = await tools.inspect_package()
  await inspect.execute(state)
  const prefix = `export { ${"LongIdentifier, ".repeat(75)}`
  writeFileSync(path.join(pkg, "wide.d.ts"), `${prefix}twice }`)
  const read = await tools.read_declaration()
  const args = { file: "wide.d.ts", line: 1, column: prefix.length + 1 }
  expect((await read.execute({ ...state }, args)).status).toBe("error")
  const fresh = { ...state, context: {} }
  const search = await tools.search_declarations()
  const result = await search.execute(fresh, { symbol: "twice" })
  expect(result.result).toMatch(new RegExp(`wide.d.ts:1:${args.column} .*twice`, "u"))
  expect((await read.execute(fresh, args)).result).toBe("1 twice }")
  expect((await read.execute(fresh, { ...args, column: prefix.length + 8 })).status).toBe("error")
})
