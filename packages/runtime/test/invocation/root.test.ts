import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHook, definePrompt } from "@standardagents/spec"
import type { ToolArgs } from "@standardagents/spec"
import { Effect, FileSystem, Path } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { PlatformLive } from "#platform"
import { createThread, sendMessage } from "#runtime/execution/trigger.ts"
import { createInvocationRoot } from "#runtime/invocation/root.ts"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped()
  const workspace = yield* resolveWorkspace(dir)
  const plain = {
    agent: "assistant",
    project: path.resolve("memory"),
    input: "message",
    completion: "session",
  } satisfies ToolRegistration
  const tool = { ...plain, configId: "acme.expert" }
  const write = (fields: string) =>
    fs.writeFileString(path.join(dir, "agents.toml"), `[agents."acme.expert"]\n${fields}`)
  const create = (registration: ToolRegistration = tool) => createInvocationRoot("ask", registration, workspace)
  return { create, write, workspace, plain, tool }
})

const rows = SqlClient.use((sql) => sql`SELECT id FROM threads`)

describe("registered tool root arguments", () => {
  it.effect("stores original settings and renders defaults and transforms from the original input", () => {
    const provider = new ScriptedProvider([{ text: "done" }])
    const seen: unknown[] = []
    const parses: string[] = []
    const schema = z.object({
      workspace: z.string(),
      config: z.object({
        format: z.enum(["brief", "explained"]).default("explained"),
        label: z.string().transform((value) => {
          parses.push(value)
          return `[${value}]`
        }),
      }),
    }) as unknown as ToolArgs
    const layer = makeLayer({
      provider,
      prompt: { requiredSchema: schema, prompt: [{ type: "env", property: "config" }] },
      agent: { hooks: ["capture"] },
      hooks: [
        defineHook({
          id: "capture",
          hook: "after_thread_created",
          execute: async (state) => {
            seen.push(state.arguments)
          },
        }),
      ],
    })
    return Effect.gen(function* () {
      const { create, write, workspace } = yield* fixture
      yield* write('label = "raw"')
      const thread = yield* create()
      const original = { workspace: workspace.root, config: { label: "raw" } }
      expect(thread.arguments).toStrictEqual(original)
      expect(seen).toStrictEqual([original])
      expect(parses).toStrictEqual(["raw"])
      yield* write('label = "changed"')
      yield* sendMessage(thread.id, "question")
      expect(provider.requests[0]?.messages[0]).toStrictEqual({
        role: "system",
        content: '{"format":"explained","label":"[raw]"}',
      })
      expect(parses).toStrictEqual(["raw", "raw"])
    }).pipe(Effect.scoped, Effect.provide([layer, PlatformLive]))
  })

  it.effect("rejects unknown, invalid and missing fields before creating a root or immediate child", () => {
    let hooks = 0
    const provider = new ScriptedProvider([])
    const requiredSchema = z.object({
      workspace: z.string(),
      config: z.object({ format: z.string().refine(async (value) => value === "brief", "private failure") }),
    })
    const layer = makeLayer({
      provider,
      prompt: { requiredSchema },
      side: { subagents: [{ agent: "child", immediate: true }] },
      agents: [
        defineAgent({ name: "child", sideA: { prompt: "worker" }, sideB: { human: true } }),
        defineAgent({
          name: "reviewer",
          hooks: ["count"],
          sideA: { prompt: "review", subagents: [{ agent: "child", immediate: true }] },
          sideB: { human: true },
        }),
      ],
      prompts: [
        definePrompt({ name: "worker", model: "scripted", toolDescription: "Worker", prompt: "Work" }),
        definePrompt({
          name: "review",
          model: "scripted",
          toolDescription: "Review",
          prompt: "Review",
          requiredSchema: z.object({ input: z.strictObject({ files: z.array(z.strictObject({ path: z.string() })) }) }),
        }),
      ],
      agent: { hooks: ["count"] },
      hooks: [
        defineHook({
          id: "count",
          hook: "after_thread_created",
          execute: async () => {
            hooks += 1
          },
        }),
      ],
    })
    return Effect.gen(function* () {
      const { create, write, plain, workspace } = yield* fixture
      const reviewer = { ...plain, agent: "reviewer", input: "structured" as const }
      const bad = yield* Effect.flip(
        createInvocationRoot("review", reviewer, workspace, {
          input: { files: [{ path: "main.ts", hidden: true }] },
        }),
      )
      expect(bad).toMatchObject({ callerInput: true, message: 'Invalid input field "files"' })
      for (const [fields, name] of [
        ['format = "brief"\nformt = "hidden"', "formt"],
        ['format = "hidden"', "format"],
        ["", "format"],
      ] as const) {
        yield* write(fields)
        const error = yield* Effect.flip(create())
        expect(error.message).toMatch(/ask.*acme.expert/u)
        expect(error.message).toContain(name)
        expect(error.message).not.toMatch(/hidden|private failure/u)
      }
      expect({ rows: yield* rows, hooks, requests: provider.requests }).toStrictEqual({
        rows: [],
        hooks: 0,
        requests: [],
      })
    }).pipe(Effect.scoped, Effect.provide([layer, PlatformLive]))
  })

  it.effect("passes empty settings for a missing file and skips malformed files for message-only tools", () =>
    Effect.gen(function* () {
      const { create, write, plain, workspace } = yield* fixture
      expect((yield* create()).arguments).toStrictEqual({ workspace: workspace.root, config: {} })
      yield* write("invalid toml")
      expect((yield* create(plain)).arguments).toStrictEqual({})
      expect((yield* Effect.flip(create())).message).toMatch(/ask.*agents.toml/u)
    }).pipe(
      Effect.scoped,
      Effect.provide([
        makeLayer({
          provider: new ScriptedProvider([]),
          prompt: {
            requiredSchema: z.object({
              workspace: z.string().optional(),
              config: z.strictObject({ style: z.string().optional() }).default({}),
            }),
          },
        }),
        PlatformLive,
      ]),
    ),
  )

  it.effect("does not leak arbitrary paths from refinements or change ordinary root diagnostics", () =>
    Effect.gen(function* () {
      const { create } = yield* fixture
      const error = yield* Effect.flip(create())
      expect(error.message).toMatch(/ask.*requiredSchema/u)
      expect(error.message).not.toContain("hidden")
      expect((yield* Effect.flip(createThread("assistant"))).message).toBe(
        "Arguments for prompt assistant do not match its requiredSchema",
      )
    }).pipe(
      Effect.scoped,
      Effect.provide([
        makeLayer({
          provider: new ScriptedProvider([]),
          prompt: {
            requiredSchema: z
              .object({
                workspace: z.string(),
                config: z.object({ style: z.string().optional() }),
              })
              .refine(() => false, { path: ["config", "hidden path"], message: "hidden message" }),
          },
        }),
        PlatformLive,
      ]),
    ),
  )

  it.effect.each([
    ["no schema", undefined],
    ["no workspace", z.object({ config: z.object({ format: z.string() }) })],
    ["non-string workspace", z.object({ workspace: z.unknown(), config: z.object({ format: z.string() }) })],
    ["no config", z.object({ workspace: z.string() })],
    ["record", z.object({ workspace: z.string(), config: z.record(z.string(), z.string()) })],
    ["empty config", z.object({ workspace: z.string(), config: z.object({}) })],
    [
      "catchall",
      z.object({ workspace: z.string(), config: z.object({ format: z.string().optional() }).catchall(z.string()) }),
    ],
    ["loose object", z.object({ workspace: z.string(), config: z.looseObject({ format: z.string().optional() }) })],
  ] as const)("refuses an opted-in registration with %s even without a settings file", ([, schema]) =>
    Effect.gen(function* () {
      const { create } = yield* fixture
      expect((yield* Effect.flip(create())).message).toMatch(/ask.*requiredSchema.*workspace.*config/u)
      expect(yield* rows).toHaveLength(0)
    }).pipe(
      Effect.scoped,
      Effect.provide([
        makeLayer({
          provider: new ScriptedProvider([]),
          prompt: schema ? { requiredSchema: schema as ToolArgs } : {},
        }),
        PlatformLive,
      ]),
    ),
  )

  it.effect(
    "uses only visible agents in the registered project and resolves a packed prompt in its own namespace",
    () => {
      const agent = (name: string) => defineAgent({ name, sideA: { prompt: "assistant" }, sideB: { human: true } })
      const layer = makeLayer({
        provider: new ScriptedProvider([]),
        agents: [
          defineAgent({ name: "reversed", sideA: { human: true }, sideB: { prompt: "assistant" } }),
          defineAgent({ name: "broken", sideA: { prompt: "missing" }, sideB: { human: true } }),
        ],
        packages: [
          {
            packageId: "pack",
            entryAgents: ["entry"],
            agents: [agent("entry"), agent("private")],
            prompts: [
              definePrompt({
                name: "assistant",
                prompt: "Packed",
                model: "scripted",
                toolDescription: "Packed",
                requiredSchema: z.object({ workspace: z.string(), config: z.object({ format: z.literal("brief") }) }),
              }),
            ],
          },
        ],
      })
      return Effect.gen(function* () {
        const { create, plain, tool, workspace, write } = yield* fixture
        yield* write('format = "brief"')
        for (const name of ["missing", "pack/private", "reversed", "broken"]) {
          expect((yield* Effect.flip(create({ ...plain, agent: name }))).message).toContain("Tool ask")
        }
        expect((yield* Effect.flip(create({ ...plain, project: workspace.root }))).message).toMatch(/project/u)
        expect(yield* rows).toHaveLength(0)
        const thread = yield* create({ ...tool, agent: "pack/entry" })
        expect(thread.arguments).toStrictEqual({ workspace: workspace.root, config: { format: "brief" } })
        expect((yield* create(plain)).arguments).toStrictEqual({})
      }).pipe(Effect.scoped, Effect.provide([layer, PlatformLive]))
    },
  )
})
