import { describe, expect, it } from "@effect/vitest"
import { defineModel, defineTool } from "@standardagents/spec"
import { Effect, FileSystem } from "effect"
import { vi } from "vitest"
import { z } from "zod"
import { ok, project } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { PlatformLive } from "#platform"
import { createThread, sendMessage } from "#runtime/execution/trigger.ts"
import { validate } from "#runtime/registry/validate.ts"
import { ModelCallStore } from "#runtime/store/ModelCallStore.ts"
import { setup, spindle } from "#runtime/test/cli/processes.ts"
import { makeLayer, registryOf } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const finish = {
  type: "finish",
  finishReason: "stop",
  usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
} as const
const result = {
  name: "search",
  id: "remote-id",
  status: "completed" as const,
  result: { output: "result with catalog-secret-123" },
}
const tool = (execute: () => Promise<ReturnType<typeof ok>>, executionProvider?: string) =>
  defineTool({
    description: "Search the catalog",
    args: z.object({ query: z.string() }),
    variables: [{ name: "CATALOG_TOKEN", required: true, type: "secret", description: "Catalog access" }],
    executionMode: "provider",
    ...(executionProvider && { executionProvider }),
    execute,
  })

describe("provider tool discovery", () => {
  it.effect("validates primary and transitive catalog declarations offline and still reports an unknown tool", () => {
    const provider = Object.assign(new ScriptedProvider([]), {
      getTools: vi.fn<() => Record<string, never>>(() => ({})),
    })
    const fixture = project({
      provider,
      model: { providerTools: ["direct"], fallbacks: ["middle"] },
      models: [
        defineModel({
          name: "middle",
          model: "middle-id",
          provider: provider.factory,
          fallbacks: ["scripted", "leaf"],
        }),
        defineModel({ name: "leaf", model: "leaf-id", provider: provider.factory, providerTools: ["deep"] }),
      ],
      prompt: { tools: ["direct", "deep", "unknown"] },
    })
    return Effect.gen(function* () {
      const { issues } = yield* validate
      expect(issues.filter((i) => i.code === "prompt_tool_undefined")).toMatchObject([
        { path: "tools[2]", severity: "error", message: expect.stringContaining("unknown") },
      ])
      expect(provider.configs).toEqual([])
      expect(provider.getTools).not.toHaveBeenCalled()
    }).pipe(Effect.provide(registryOf(fixture)))
  })

  it.live(
    "spindle validate accepts an offline fallback declaration and diagnoses an undeclared tool",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const fs = yield* FileSystem.FileSystem
        for (const dir of ["prompts", "models"]) {
          yield* fs.makeDirectory(files.at(`agents/${dir}`), { recursive: true })
        }
        for (const [name, config] of [
          ["primary", { fallbacks: ["middle"] }],
          ["middle", { fallbacks: ["leaf"] }],
          ["leaf", { providerTools: ["search"] }],
        ] as const) {
          const fields = JSON.stringify({ name, model: name, ...config })
          yield* fs.writeFileString(
            files.at(`agents/models/${name}.ts`),
            `export default { ...${fields}, provider: () => { throw new Error("validation constructed the provider") } }`,
          )
        }
        for (const name of ["search", "not_declared"]) {
          yield* fs.writeFileString(
            files.at("agents/prompts/assistant.ts"),
            `export default ${JSON.stringify({
              name: "assistant",
              prompt: "Answer",
              toolDescription: "Answer",
              model: "primary",
              tools: [name],
            })}`,
          )
          const cli = yield* spindle(files.gate, ["validate", files.gate])
          const status = yield* cli.exit
          const output = [...cli.out, ...cli.err].join("\n")
          expect(status, output).toBe(name === "search" ? 0 : 1)
          expect(output).toContain(name === "search" ? "0 errors" : "prompt_tool_undefined")
          expect(output).not.toContain("validation constructed the provider")
        }
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )

  for (const mode of ["model declaration", "nonlocal prompt declaration"] as const) {
    it.effect(`discovers a ${mode} by native model id, honors required and stores a redacted server result`, () => {
      const execute = vi.fn<() => Promise<ReturnType<typeof ok>>>(async () => ok("local handler was called"))
      const definition = tool(execute, mode === "model declaration" ? "catalog-service" : undefined)
      const getTools = vi.fn<(id: string) => Record<string, typeof definition>>((id) =>
        id === "catalog-id" ? { search: definition } : {},
      )
      const provider = Object.assign(
        new ScriptedProvider([{ chunks: [{ type: "provider-tool-done", tool: result }, finish] }]),
        { getTools },
      )
      const modelOnly = mode === "model declaration"
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(id, "search", { stepCap: 1, retries: 0 })
        expect(outcome).toMatchObject({ status: "idle", steps: 1 })
        expect(getTools.mock.calls.map(([name]) => name)).toEqual(
          modelOnly ? ["catalog-id"] : ["missing-id", "catalog-id"],
        )
        expect(provider.requests.map((r) => r.model)).toEqual(["catalog-id"])
        expect(provider.requests[0]?.tools).toMatchObject([
          {
            executionMode: "provider",
            executionProvider: modelOnly ? "catalog-service" : provider.name,
            function: {
              name: "search",
              parameters: { type: "object", required: ["query"], properties: { query: { type: "string" } } },
            },
          },
        ])
        expect(execute).not.toHaveBeenCalled()
        expect((yield* storedMessages(id)).messages.filter((m) => m.role === "tool")).toEqual([])
        const calls = yield* (yield* ModelCallStore).listByThread(id)
        expect(calls.find((row) => row.status === "succeeded")).toMatchObject({
          providerToolsCount: 1,
          providerTools: [{ ...result, result: { output: "result with [redacted]" } }],
        })
        expect(JSON.stringify(calls)).not.toContain("catalog-secret-123")
      }).pipe(
        Effect.provide(
          makeLayer(
            {
              provider,
              model: modelOnly
                ? { model: "catalog-id", providerTools: ["search"] }
                : { model: "missing-id", fallbacks: ["backup"] },
              models: modelOnly
                ? []
                : [
                    defineModel({
                      name: "backup",
                      model: "catalog-id",
                      provider: provider.factory,
                    }),
                  ],
              prompt: { tools: modelOnly ? [] : ["search"], toolChoice: "required" },
            },
            { instanceEnv: { CATALOG_TOKEN: "catalog-secret-123" } },
          ),
        ),
      )
    })
  }
  for (const declaration of ["variables", "tenvs"] as const) {
    it.effect(`refuses the candidate with a missing required ${declaration} value before dispatch`, () => {
      const execute = vi.fn<() => Promise<ReturnType<typeof ok>>>(async () => ok("local handler was called"))
      const needs =
        declaration === "variables"
          ? tool(execute)
          : defineTool({
              description: "legacy",
              executionMode: "provider",
              tenvs: z.object({ LEGACY_REQUIRED: z.string() }),
              execute,
            })
      const available = defineTool({ description: "available", executionMode: "provider", execute })
      const getTools = vi.fn<(id: string) => { search: typeof needs | typeof available }>((id) => ({
        search: id === "first" ? needs : available,
      }))
      const provider = Object.assign(
        new ScriptedProvider([{ chunks: [{ type: "provider-tool-done", tool: result }, finish] }]),
        { getTools },
      )
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(id, "go", { retries: 2, stepCap: 1 })
        expect(getTools.mock.calls).toEqual([["first"], ["second"]])
        expect(provider.requests.map((r) => r.model)).toEqual(["second"])
        expect(outcome?.steps).toBe(1)
        expect(execute).not.toHaveBeenCalled()
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            model: { model: "first", providerTools: ["search"], fallbacks: ["backup"] },
            models: [
              defineModel({ name: "backup", model: "second", provider: provider.factory, providerTools: ["search"] }),
            ],
            prompt: { toolChoice: "required" },
          }),
        ),
      )
    })
  }

  it.effect("redacts a secret that a provider tool's variable adds from the request it sends", () => {
    const definition = tool(async () => ok("local handler was called"))
    const provider = Object.assign(new ScriptedProvider([{ text: "done" }]), {
      getTools: () => ({ search: definition }),
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* sendMessage(id, "token catalog-secret-123", { retries: 0 })
      expect(JSON.stringify(provider.requests[0]?.messages)).toContain("token [redacted]")
    }).pipe(
      Effect.provide(
        makeLayer(
          { provider, model: { providerTools: ["search"] } },
          { instanceEnv: { CATALOG_TOKEN: "catalog-secret-123" } },
        ),
      ),
    )
  })

  it.effect("rejects a server-executed result when the prompt forbids tools", () => {
    const execute = vi.fn<() => Promise<ReturnType<typeof ok>>>(async () => ok("local handler was called"))
    const provider = Object.assign(
      new ScriptedProvider([{ chunks: [{ type: "provider-tool-done", tool: result }, finish] }]),
      {
        getTools: () => ({ search: defineTool({ description: "catalog", executionMode: "provider", execute }) }),
      },
    )
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(id, "go", { retries: 0 })
      expect(provider.requests[0]?.toolChoice).toBe("none")
      expect(outcome).toMatchObject({ status: "failed", steps: 0 })
      expect(yield* (yield* ModelCallStore).listByThread(id)).toMatchObject([
        { status: "rejected", rejected: expect.stringContaining("none"), providerToolsCount: 1 },
      ])
      expect(execute).not.toHaveBeenCalled()
    }).pipe(
      Effect.provide(makeLayer({ provider, model: { providerTools: ["search"] }, prompt: { toolChoice: "none" } })),
    )
  })

  it.effect("resolves prompt-entry env variables for provider tools and classifies secret values", () => {
    const secret = "prompt-entry-secret-9"
    const definition = tool(async () => ok("local handler was called"))
    const provider = Object.assign(new ScriptedProvider([{ text: "done" }]), {
      getTools: () => ({ search: definition }),
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(id, `find ${secret}`, { retries: 0, stepCap: 1 })
      expect(outcome).toMatchObject({ status: "idle", steps: 1 })
      expect(JSON.stringify(provider.requests[0]?.messages)).toContain("find [redacted]")
      expect(JSON.stringify(provider.requests[0]?.messages)).not.toContain(secret)
      expect(provider.requests[0]?.tools).toMatchObject([{ function: { name: "search" }, executionMode: "provider" }])
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          prompt: { tools: [{ name: "search", env: { CATALOG_TOKEN: secret } }] },
        }),
      ),
    )
  })

  it.effect("treats authoritative getTools discovery as binding over model.providerTools", () => {
    const execute = vi.fn<() => Promise<ReturnType<typeof ok>>>(async () => ok("local handler was called"))
    const definition = defineTool({ description: "search", executionMode: "provider", execute })
    const getTools = vi.fn<(id: string) => Record<string, typeof definition>>((id) =>
      id === "second" ? { search: definition } : {},
    )
    const provider = Object.assign(new ScriptedProvider([{ text: "found" }]), { getTools })
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(id, "go", { retries: 0 })
        expect(outcome).toMatchObject({ status: "idle", steps: 1 })
        expect(getTools.mock.calls).toEqual([["first"], ["second"]])
        expect(provider.requests.map((r) => r.model)).toEqual(["second"])
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            model: { model: "first", providerTools: ["search"], fallbacks: ["backup"] },
            models: [
              defineModel({ name: "backup", model: "second", provider: provider.factory, providerTools: ["search"] }),
            ],
          }),
        ),
      )

      const unoffered = Object.assign(new ScriptedProvider([]), { getTools: () => ({}) })
      yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(id, "go", { retries: 0 })
        expect(outcome).toMatchObject({ status: "failed", steps: 0 })
        expect(unoffered.requests).toHaveLength(0)
      }).pipe(Effect.provide(makeLayer({ provider: unoffered, model: { model: "first", providerTools: ["search"] } })))
    })
  })
})
