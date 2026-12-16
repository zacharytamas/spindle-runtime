import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { z } from "zod"
import { PlatformLive } from "#platform"
import { describeTool } from "#runtime/invocation/describe.ts"
import { publicInputSchema } from "#runtime/invocation/input.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { project } from "#runtime/test/registry/typegen-fixture.ts"

const fixture = Effect.gen(function* () {
  const { at, fs, root, write } = yield* project
  const tool = { project: root, agent: "expert", completion: "session", input: "structured" } satisfies ToolRegistration
  yield* write(
    "agents/agents/expert.ts",
    'export default { name: "expert", toolDescription: "Ask the expert", sideA: {prompt: "ask"}, sideB: {human: true} }',
  )
  const prompt = (fields: string) =>
    write(
      "agents/prompts/ask.ts",
      `import { z } from "zod"
import { writeFileSync } from "node:fs"
const ran = () => { writeFileSync(${JSON.stringify(at("ran"))}, "ran"); return "hidden" }
export default {
  name: "ask", model: "example", toolDescription: "Internal", prompt: "Ask",
  requiredSchema: z.object({ ${fields} }),
}`,
    )
  return { tool, prompt, write, ran: fs.exists(at("ran")) }
})

describe("registered tool discovery", () => {
  it.effect("publishes only the caller object and never probes defaults or refinements on startup", () =>
    Effect.gen(function* () {
      const { tool, prompt, ran } = yield* fixture
      yield* prompt(`
        workspace: z.string(),
        config: z.object({ private_setting: z.string().default(ran) }).default(() => ({ private_setting: ran() })),
        input: z.strictObject({
          package: z.string().min(1).meta({description:"Package name", examples:["hidden"], type:"number"}),
          include_examples: z.boolean().optional()
        }).meta({id:"secret", additionalProperties:true}).refine(ran)`)
      const registration = { ...tool, configId: "example.expert" }
      expect(yield* describeTool("lookup", registration)).toStrictEqual({
        name: "lookup",
        description: "Ask the expert",
        inputSchema: {
          type: "object",
          properties: {
            package: { type: "string", minLength: 1, description: "Package name" },
            include_examples: { type: "boolean" },
          },
          required: ["package"],
          additionalProperties: false,
        },
      })
      expect((yield* Effect.flip(describeTool("lookup", tool))).message).toContain("requiredSchema")
      expect(yield* ran).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("resolves the entry point's own prompt and refuses private package agents", () =>
    Effect.gen(function* () {
      const { tool, prompt, write } = yield* fixture
      yield* prompt("input: z.strictObject({ local: z.string() })")
      yield* write(
        "agents/packed/pack/package.json",
        '{"name":"standardagent-pack","type":"module","keywords":["standardagent"],"standardagent":{"entryAgents":["entry"]}}',
      )
      yield* write(
        "agents/packed/pack/index.js",
        `import { z } from "zod"
export const __meta = { packageId: "pack", version: "1.0.0", entryAgents: ["entry"], packedAt: 0 }
const agent = name => ({name, toolDescription: "Package", sideA: {prompt:"ask"}, sideB: {human:true}})
export const agents = {entry: async () => agent("entry"), hidden: async () => agent("hidden")}
export const models = {}, tools = {}, hooks = {}, handlers = {}
export const prompts = {ask: async () => ({
  name: "ask", model: "example", prompt: "Ask", toolDescription:"Ask",
  requiredSchema: z.object({ input: z.strictObject({ packed: z.string() }) })
})}`,
      )
      const describeEntry = (agent: string) => describeTool("ask", { ...tool, description: "Override", agent })
      expect(yield* describeEntry("pack/entry")).toMatchObject({
        description: "Override",
        inputSchema: { required: ["packed"] },
      })
      expect((yield* Effect.flip(describeEntry("pack/hidden"))).message).toContain("registered agent")
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("keeps message publication explicit and requires a public description", () =>
    Effect.gen(function* () {
      const { tool, prompt, write } = yield* fixture
      yield* prompt("input: z.strictObject({ files: z.array(z.string()) }).optional()")
      yield* write(
        "agents/agents/legacy.ts",
        'export default { name: "legacy", sideA: {prompt: "ask"}, sideB: {human: true} }',
      )
      const legacy = { ...tool, agent: "legacy", input: "message" as const }
      expect((yield* Effect.flip(describeTool("ask", legacy))).message).toContain("description")
      expect(yield* describeTool("ask", { ...legacy, description: "Operator" })).toStrictEqual({
        name: "ask",
        description: "Operator",
        inputSchema: {
          type: "object",
          properties: { message: { type: "string", pattern: "\\S" } },
          required: ["message"],
          additionalProperties: false,
        },
      })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("rejects unsupported public defaults without evaluating them or leaking schema diagnostics", () =>
    Effect.gen(function* () {
      const { tool, prompt, ran } = yield* fixture
      yield* prompt("input: z.strictObject({ private_field: z.string().default(ran) })")
      const error = yield* Effect.flip(describeTool("ask", tool))
      expect(error.message).toContain("requiredSchema")
      expect(error.message).not.toContain("private_field")
      expect(yield* ran).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it("keeps nested constraints, reuse, nullability and optionality without running refinements", () => {
    let calls = 0
    const path = z
      .string()
      .min(1)
      .refine(() => {
        calls += 1
        return true
      })
    const file = z.strictObject({
      path,
      previous: path.optional(),
      line: z.number().nullable(),
      kind: z.enum(["add", "edit"]),
    })
    const input = z.strictObject({ files: z.array(file).min(1) })
    expect(publicInputSchema(input)).toMatchObject({
      additionalProperties: false,
      properties: {
        files: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["path", "line", "kind"],
            properties: {
              path: { minLength: 1 },
              previous: { minLength: 1 },
              line: { type: ["number", "null"] },
              kind: { enum: ["add", "edit"] },
            },
          },
        },
      },
    })
    expect(calls).toBe(0)
    expect(input.safeParse({ files: [{ path: "src", line: null, kind: "edit", extra: true }] }).success).toBe(false)
  })

  it("rejects open, recursive and nonrepresentable fields even under optional arrays", () => {
    const recursive = z.strictObject({
      get child(): z.ZodOptional<typeof recursive> {
        return recursive.optional()
      },
    })
    for (const field of [
      z.object({}),
      z.looseObject({}),
      z.strictObject({}).catchall(z.string()),
      recursive,
      z.unknown(),
      z.record(z.string(), z.string()),
      z.union([z.string(), z.number()]),
      z.coerce.boolean(),
      z.string().transform(Number),
      z.string().trim(),
      z.enum({ A: 1 }),
      z.string().regex(/abc/iu),
      z.number().min(Infinity),
      z.array(z.string()).min(-1),
    ]) {
      expect(() => publicInputSchema(z.strictObject({ values: z.array(field).optional() }))).toThrow(Error)
    }
  })
})
