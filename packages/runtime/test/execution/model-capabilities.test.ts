import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHook, defineModel, definePrompt, defineProvider, defineTool } from "@standardagents/spec"
import type { FetchLike, ProviderRequest } from "@standardagents/spec"
import { Clock, ConfigProvider, Context, Effect, Exit, Fiber, FileSystem, Layer, Result } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { ConnectionError, LockTimeoutError, SqlError as SqlErrorClass, UnknownError } from "effect/sql/SqlError"
import { TestClock } from "effect/testing"
import { vi } from "vitest"
import { gate, ok, project as harnessProject, stubTool } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { PlatformLive, processId, SqliteLive } from "#platform"
import { openKeyedDatabase } from "#runtime/cli/shared.ts"
import * as assembly from "#runtime/execution/assemble.ts"
import { estimateRequestTokens } from "#runtime/execution/model-call.ts"
import type { ExecutionOptions } from "#runtime/execution/step.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage } from "#runtime/execution/trigger.ts"
import { openaiCompatible } from "#runtime/providers/openai-compatible.ts"
import { settingsStores } from "#runtime/scripts/store-fixtures.ts"
import { ServeAdmission } from "#runtime/store/lease.ts"
import { external } from "#runtime/store/model.ts"
import { ModelCallStore } from "#runtime/store/ModelCallStore.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { query, queueFixtureArgs, setup, spindle, threadIn } from "#runtime/test/cli/processes.ts"
import { seedChild } from "#runtime/test/execution/tree-fixtures.ts"
import { liveServer, records, transcript } from "#runtime/test/server/live-frame-fixtures.ts"
import { streamTest } from "#runtime/test/server/stream-fixtures.ts"
import { makeLayer, registryOf } from "#runtime/test/spindle-driver.ts"
import { inMemory, storeAt, storedMessages, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const send = (options: ExecutionOptions = {}) =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const { outcome } = yield* sendMessage(id, "go", { retries: 0, ...options })
    return { id, outcome }
  })
const reply = { text: "done" }
const responseFormat = { type: "json", schema: { type: "object" } } as const
const remote = { name: "remote", id: "remote-1", status: "completed" as const }

describe("candidate capabilities", () => {
  it.effect("sends the first request on the per-request provider instance that listed its tools", () => {
    const script = new ScriptedProvider([reply])
    const listed: number[] = []
    const served: number[] = []
    let built = 0
    const search = defineTool({ description: "Search", executionMode: "provider", execute: async () => ok("unused") })
    const instance = () => {
      built += 1
      const id = built
      const serve = (request: ProviderRequest) => {
        served.push(id)
        return request
      }
      return {
        name: script.name,
        specificationVersion: script.specificationVersion,
        getTools: () => {
          listed.push(id)
          return { search }
        },
        stream: (request: ProviderRequest) => script.stream(serve(request)),
        generate: (request: ProviderRequest) => script.generate(serve(request)),
      }
    }
    // A createFetch extension makes the provider per-request, so each request builds an instance.
    const factory = defineProvider({
      name: "per_request",
      baseProvider: instance,
      config: {},
      createFetch: () => fetch,
    })
    return Effect.gen(function* () {
      const { outcome } = yield* send()
      expect(outcome).toMatchObject({ status: "idle", steps: 1 })
      expect({ built, listed, served }).toEqual({ built: 1, listed: [1], served: [1] })
    }).pipe(Effect.provide(makeLayer({ provider: script, model: { provider: factory, providerTools: ["search"] } })))
  })

  it.effect("uses generate, announces local tools before execution and records returned tools and images", () =>
    withDatabaseFile((filename) => {
      const events: string[] = []
      const statusesAtStart: unknown[] = []
      const provider = new ScriptedProvider([])
      const generated = vi.spyOn(provider, "generate").mockResolvedValue({
        content: "generated",
        toolCalls: [{ id: "local-1", name: "lookup", arguments: {} }],
        providerTools: [remote],
        images: [{ data: "YQ==", mediaType: "image/png" }],
        finishReason: "tool_calls",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      })
      const streamed = vi.spyOn(provider, "stream")
      const hook = defineHook({
        id: "started",
        hook: "tool_call_started",
        execute: async (_, call) => {
          const rows = await Effect.runPromise(query(filename, "SELECT status FROM model_calls"))
          statusesAtStart.push(...rows.map((row) => row.status))
          events.push(`start ${call.function.name}`)
        },
      })
      const lookup = defineTool({
        description: "lookup",
        execute: async () => {
          events.push("execute lookup")
          return ok("ok")
        },
      })
      return Effect.gen(function* () {
        const { id } = yield* send({ stepCap: 1 })
        expect(generated).toHaveBeenCalledOnce()
        expect(streamed).not.toHaveBeenCalled()
        expect(statusesAtStart).toEqual(["running"])
        expect(events).toEqual(["start lookup", "execute lookup"])
        expect(yield* (yield* ModelCallStore).listByThread(id)).toMatchObject([
          { providerToolsCount: 1, imagesCount: 1, providerTools: [remote], status: "succeeded" },
        ])
      }).pipe(
        Effect.provide(
          makeLayer(
            {
              provider,
              model: { capabilities: { supportsStreaming: false } },
              hooks: [hook],
              tools: { lookup },
              prompt: { hooks: [hook.id] },
            },
            { filename },
          ),
        ),
      )
    }),
  )

  it.effect("streams when the capabilities omit supportsStreaming", () => {
    const provider = new ScriptedProvider([reply])
    const generated = vi.spyOn(provider, "generate")
    return Effect.gen(function* () {
      yield* send()
      expect(provider.completedStreams).toBe(1)
      expect(generated).not.toHaveBeenCalled()
    }).pipe(Effect.provide(makeLayer({ provider })))
  })

  streamTest(
    "settles the nonstreaming assistant draft to its committed message",
    Effect.gen(function* () {
      const provider = new ScriptedProvider([reply])
      const generated = vi.spyOn(provider, "generate")
      const s = yield* liveServer({ provider, model: { capabilities: { supportsStreaming: false } } })
      const socket = yield* s.subscribe()
      const frames = records(yield* transcript(socket, yield* s.post()))
      expect(generated).toHaveBeenCalledOnce()
      expect(frames.at(-1)?.data).toMatchObject({ role: "assistant", content: "done", status: "completed" })
      const ids = new Set(frames.map((f) => f.message_id))
      expect(ids.size).toBe(1)
      expect(yield* s.sql`SELECT id FROM messages WHERE role='assistant'`).toEqual([{ id: frames.at(-1)?.message_id }])
    }),
  )
  for (const flag of ["supportsToolCalls", "functionCalling"] as const) {
    it.effect(`omits every tool field when ${flag} is false`, () => {
      const provider = new ScriptedProvider([reply])
      return Effect.gen(function* () {
        yield* send()
        const [request] = provider.requests
        expect.assert(request)
        for (const key of ["tools", "toolChoice", "parallelToolCalls"]) {
          expect(request).not.toHaveProperty(key)
        }
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            tools: { lookup: stubTool("lookup", "ok") },
            prompt: { parallelToolCalls: true, toolChoice: "auto" },
            model: { capabilities: { [flag]: false } },
          }),
        ),
      )
    })
  }

  it.effect("refuses a tool-incapable candidate before dispatch when a tool is required", () => {
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "lookup", arguments: {} }] }])
    return Effect.gen(function* () {
      const { outcome } = yield* send({ stepCap: 1 })
      expect(provider.requests.map((r) => [r.model, r.toolChoice])).toEqual([["capable", "required"]])
      expect(outcome?.steps).toBe(1)
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          tools: { lookup: stubTool("lookup", "ok") },
          prompt: { toolChoice: "required" },
          model: { fallbacks: ["backup"], capabilities: { supportsToolCalls: false } },
          models: [defineModel({ name: "backup", model: "capable", provider: provider.factory })],
        }),
      ),
    )
  })

  for (const flag of ["supportsJsonMode", "structuredOutputs"] as const) {
    it.effect(`refuses JSON by default and forwards its schema to a ${flag} fallback`, () => {
      const provider = new ScriptedProvider([{ text: "{}" }])
      return Effect.gen(function* () {
        yield* send({ responseFormat })
        expect(provider.requests.map((r) => [r.model, r.responseFormat])).toEqual([["json", responseFormat]])
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            model: { fallbacks: ["backup"] },
            models: [
              defineModel({
                name: "backup",
                model: "json",
                provider: provider.factory,
                capabilities: { [flag]: true },
              }),
            ],
          }),
        ),
      )
    })
  }

  it.effect("sets the generated request's maxOutputTokens to the model ceiling when omitted", () => {
    const provider = new ScriptedProvider([reply])
    return Effect.gen(function* () {
      yield* send()
      expect(provider.requests[0]?.maxOutputTokens).toBe(73)
    }).pipe(Effect.provide(makeLayer({ provider, model: { capabilities: { maxOutputTokens: 73 } } })))
  })

  it.effect("clamps a preexisting request limit without raising a smaller one", () => {
    const provider = new ScriptedProvider([reply, reply])
    const assemble = assembly.assembleRequest
    return Effect.gen(function* () {
      // No prompt field sets ProviderRequest.maxOutputTokens. Supply that optional field at request assembly.
      const spy = vi.spyOn(assembly, "assembleRequest")
      try {
        for (const requested of [145, 19]) {
          spy.mockImplementationOnce((...args) =>
            assemble(...args).pipe(Effect.map((request) => request && { ...request, maxOutputTokens: requested })),
          )
          yield* send()
        }
      } finally {
        spy.mockRestore()
      }
      expect(provider.requests.map((request) => request.maxOutputTokens)).toEqual([73, 19])
    }).pipe(Effect.provide(makeLayer({ provider, model: { capabilities: { maxOutputTokens: 73 } } })))
  })

  it("counts system text and tool schema once, in UTF-16 units, independently of image payload length", () => {
    const image = (data: string) => ({ type: "image" as const, data, mediaType: "image/png" })
    const request = (text: string, schemaText: string, images: ReturnType<typeof image>[]) => ({
      system: text,
      messages: [
        { role: "system" as const, content: text },
        { role: "user" as const, content: images },
      ],
      tools: [
        {
          type: "function" as const,
          function: { name: "lookup", description: "lookup", parameters: { description: schemaText } },
        },
      ],
    })
    const baseline = estimateRequestTokens(request("abcd", "abcd", []))
    expect(estimateRequestTokens(request(`abcd${"🧵".repeat(20)}`, "abcd", [])) - baseline).toBe(10)
    expect(estimateRequestTokens(request("abcd", `abcd${"t".repeat(80)}`, [])) - baseline).toBe(20)
    const one = estimateRequestTokens(request("abcd", "abcd", [image("AAAA")]))
    const large = image("BBBB".repeat(20_000))
    expect(estimateRequestTokens(request("abcd", "abcd", [large]))).toBe(one)
    expect(estimateRequestTokens(request("abcd", "abcd", [large, large])) - one).toBe(1024)
  })

  it.effect("dispatches a request at the exact context limit and falls back one token above it", () => {
    const provider = new ScriptedProvider([reply, reply, reply])
    const common = {
      provider,
      prompt: { prompt: "system ".repeat(100) },
      tools: { lookup: stubTool("schema ".repeat(80), "ok") },
    }
    return Effect.gen(function* () {
      yield* send().pipe(Effect.provide(makeLayer(common)))
      const [reference] = provider.requests
      expect.assert(reference)
      const limit = estimateRequestTokens(reference)
      for (const maxContextTokens of [limit, limit - 1]) {
        yield* send().pipe(
          Effect.provide(
            makeLayer({
              ...common,
              model: { model: "small", capabilities: { maxContextTokens }, fallbacks: ["backup"] },
              models: [
                defineModel({
                  name: "backup",
                  provider: provider.factory,
                  model: "large",
                  capabilities: { maxContextTokens: limit + 100 },
                }),
              ],
            }),
          ),
        )
      }
      expect(provider.requests.map((r) => r.model)).toEqual(["scripted-model-v1", "small", "large"])
    })
  })

  it.effect("falls back after the HTTP backend refuses the context length", () => {
    const transport = vi.fn<FetchLike>(async () =>
      Response.json(
        { error: { message: "Maximum context length exceeded", code: "context_length_exceeded" } },
        { status: 400 },
      ),
    )
    const primary = () => openaiCompatible({ apiKey: "", baseUrl: "https://provider.test/v1", fetch: transport })
    const provider = new ScriptedProvider([reply])
    return Effect.gen(function* () {
      const { outcome } = yield* send({ retries: 3 })
      expect(transport).toHaveBeenCalledOnce()
      expect(provider.requests.map((r) => r.model)).toEqual(["large"])
      expect(outcome?.steps).toBe(1)
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          model: { provider: primary, fallbacks: ["backup"] },
          models: [defineModel({ name: "backup", provider: provider.factory, model: "large" })],
        }),
      ),
    )
  })
})

describe("request provider options", () => {
  for (const promptOnly of [false, true]) {
    it.effect(`merges three tiers and restores definition defaults with prompt provider.only ${promptOnly}`, () => {
      const provider = new ScriptedProvider([reply, reply])
      const modelOptions = { shared: "model", low: 1, provider: { only: ["old"], sort: "price" } }
      const promptOptions = { shared: "prompt", mid: 2, ...(promptOnly && { provider: { only: ["prompt"] } }) }
      const callOptions = { shared: "call", high: 3, provider: { only: ["call"] } }
      const defaults = structuredClone({ modelOptions, promptOptions })
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        yield* sendMessage(id, "first", { providerOptions: callOptions })
        yield* sendMessage(id, "second")
        expect(provider.requests.map((r) => r.providerOptions)).toEqual([
          { low: 1, mid: 2, ...callOptions },
          {
            ...modelOptions,
            ...promptOptions,
            provider: promptOnly ? { only: ["prompt"] } : { only: ["included"], sort: "price" },
          },
        ])
        expect({ modelOptions, promptOptions }).toEqual(defaults)
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            prompt: { providerOptions: promptOptions },
            model: { providerOptions: modelOptions, includedProviders: ["included"] },
          }),
        ),
      )
    })
  }

  it.effect("restores request options and JSON schema on the next supervisor's queued claim", () =>
    withDatabaseFile((filename) => {
      const options = { providerOptions: { route: "saved", provider: { only: ["chosen"] } }, responseFormat }
      const primary = new ScriptedProvider([reply])
      const backup = new ScriptedProvider([reply])
      const model = { capabilities: { supportsJsonMode: true }, includedProviders: ["default"] }
      return Effect.gen(function* () {
        const id = yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const runs = yield* RunStore
          const holder = crypto.randomUUID()
          yield* runs.acquireHolder({ id: holder, pid: processId })
          yield* runs.claimDirect(thread.id, { holder, flowId: "previous-flow" })
          const waiting = gate()
          const supervisor = yield* ThreadSupervisor
          const sender = yield* Effect.forkChild(
            supervisor.send(thread.id, "queued before restart", {
              ...options,
              onWaiting: () => Effect.sync(waiting.release),
            }),
          )
          yield* Effect.raceFirst(
            Effect.promise(() => waiting.opened),
            Fiber.join(sender),
          )
          expect(yield* runs.queueLength(thread.id)).toBe(1)
          expect(primary.requests).toHaveLength(0)
          yield* Fiber.interrupt(sender)
          return thread.id
        }).pipe(Effect.scoped, Effect.provide(makeLayer({ provider: primary, model }, { filename })))
        yield* Effect.gen(function* () {
          const supervisor = yield* ThreadSupervisor
          supervisor.control(id)
          yield* TestClock.adjust("1 second")
          yield* supervisor.settled(id)
          expect(backup.requests).toHaveLength(1)
          expect(backup.requests[0]).toMatchObject(options)
          expect(backup.requests[0]?.messages).toContainEqual({ role: "user", content: "queued before restart" })
        }).pipe(Effect.provide(makeLayer({ provider: backup, model }, { filename })))
      })
    }),
  )

  it.live(
    "reads JSON and repeatable provider options from both run and send",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const fs = yield* FileSystem.FileSystem
        const flags = [
          "--db",
          db,
          ...queueFixtureArgs,
          "-m",
          "go",
          "--provider-options",
          '{"base":2}',
          "--provider-option",
          "priority=5",
          "--provider-option",
          "enabled=true",
        ]
        const run = yield* spindle(gate, ["run", "assistant", ...flags])
        expect(yield* run.exit, run.err.join("\n")).toBe(0)
        const sendProcess = yield* spindle(gate, ["send", yield* threadIn(run), ...flags])
        expect(yield* sendProcess.exit, sendProcess.err.join("\n")).toBe(0)
        for (const child of [run, sendProcess]) {
          const request: ProviderRequest = JSON.parse(yield* fs.readFileString(at(`request-${child.pid}-1.json`)))
          expect(request.providerOptions).toEqual({ base: 2, priority: 5, enabled: true })
        }
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )

  it.effect("lowers every output key to the one effective limit, so no key asks for more than maxOutputTokens", () => {
    const provider = new ScriptedProvider([reply])
    const options = { max_tokens: 50, max_completion_tokens: 30 }
    return Effect.gen(function* () {
      yield* send({ providerOptions: options })
      const [request] = provider.requests
      expect(request).toMatchObject({
        maxOutputTokens: 30,
        providerOptions: { max_tokens: 30, max_completion_tokens: 30 },
      })
      expect(options).toEqual({ max_tokens: 50, max_completion_tokens: 30 })
    }).pipe(Effect.provide(makeLayer({ provider, model: { capabilities: { maxOutputTokens: 73 } } })))
  })

  it.effect(
    "preserves a lower providerOptions output cap and clamps a higher one over HTTP without mutating definitions",
    () => {
      const bodies: Record<string, unknown>[] = []
      const transport = vi.fn<FetchLike>(async (_url, init) => {
        bodies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}"))
        return Response.json({
          id: "gen-cap",
          choices: [{ message: { content: "done" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        })
      })
      const httpModel = () =>
        openaiCompatible({ apiKey: "test-key-1234", baseUrl: "https://provider.test/v1", fetch: transport })
      const callLow = { max_tokens: 12 }
      const callHigh = { max_tokens: 200 }
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        yield* sendMessage(id, "low", { retries: 0, providerOptions: callLow })
        yield* sendMessage(id, "high", { retries: 0, providerOptions: callHigh })
        expect(bodies.map((b) => b.max_tokens)).toEqual([12, 73])
        expect(callHigh).toEqual({ max_tokens: 200 })
      }).pipe(
        Effect.provide(
          makeLayer({
            provider: new ScriptedProvider([]),
            model: { provider: httpModel, capabilities: { supportsStreaming: false, maxOutputTokens: 73 } },
          }),
        ),
      )
    },
  )

  it.effect("preserves the highest explicit provider.only when a higher tier sets another provider field", () => {
    const promptProvider = new ScriptedProvider([reply])
    const modelProvider = new ScriptedProvider([reply])
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        yield* sendMessage(id, "with prompt only", { retries: 0, providerOptions: { provider: { sort: "price" } } })
      }).pipe(
        Effect.provide(
          makeLayer({
            provider: promptProvider,
            prompt: { providerOptions: { provider: { only: ["chosen"] } } },
            model: { includedProviders: ["included"] },
          }),
        ),
      )
      yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        yield* sendMessage(id, "with model included", { retries: 0, providerOptions: { provider: { sort: "price" } } })
      }).pipe(
        Effect.provide(
          makeLayer({
            provider: modelProvider,
            model: { includedProviders: ["included"] },
          }),
        ),
      )
      expect(promptProvider.requests.map((r) => r.providerOptions)).toEqual([
        { provider: { sort: "price", only: ["chosen"] } },
      ])
      expect(modelProvider.requests.map((r) => r.providerOptions)).toEqual([
        { provider: { sort: "price", only: ["included"] } },
      ])
    })
  })

  it.effect("redacts secret provider config slots in persisted thread settings at admission", () => {
    const secret = "slot-secret-value-9"
    const provider = new ScriptedProvider([reply])
    const factory = Object.assign(provider.factory, {
      configSlots: { apiKey: { type: "secret", required: true, defaultEnv: "PROVIDER_SLOT_SECRET" } },
    } as const)
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(id, "save options", {
        retries: 0,
        providerOptions: { note: secret },
      })
      expect(outcome).toMatchObject({ status: "idle", steps: 1 })
      const sql = yield* SqlClient
      const [row] = yield* sql<{ settings_json: string | null }>`SELECT settings_json FROM threads WHERE id = ${id}`
      expect.assert(row?.settings_json)
      expect(row.settings_json).toContain("[redacted]")
      expect(row.settings_json).not.toContain(secret)
    }).pipe(
      Effect.provide(
        makeLayer({ provider, model: { provider: factory } }, { instanceEnv: { PROVIDER_SLOT_SECRET: secret } }),
      ),
    )
  })

  it.effect("rejects non-JSON providerOptions and invalid responseFormat shapes before admission", () => {
    const provider = new ScriptedProvider([])
    const invalidInputs = [
      { providerOptions: { n: Number.NaN } },
      { providerOptions: { d: new Date() as unknown as Record<string, unknown> } },
      { providerOptions: { a: undefined } },
      { responseFormat: { type: "other" } as unknown as ExecutionOptions["responseFormat"] },
      { responseFormat: { type: "text", extra: 1 } as unknown as ExecutionOptions["responseFormat"] },
      { responseFormat: { type: "json", schema: { bad: Number.NaN } } },
    ] satisfies ExecutionOptions[]
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      for (const bad of invalidInputs) {
        const res = yield* Effect.result(sendMessage(id, "rejected", bad))
        expect(Result.isFailure(res)).toBe(true)
        if (Result.isFailure(res)) {
          expect(res.failure._tag).toBe("InvalidOption")
        }
      }
      expect(yield* RunStore.use((store) => store.queueLength(id))).toBe(0)
      expect((yield* storedMessages(id)).messages).toEqual([])
      expect(provider.requests).toHaveLength(0)
    }).pipe(Effect.provide(makeLayer({ provider })))
  })

  it.effect(
    "redacts text thread_env rows under active secret declarations and post-admission provider-tool secrets in settings_json",
    () => {
      const declaredSecret = "declared-name-secret-9"
      const discoveredSecret = "discovered-tool-secret-9"
      const declaredProvider = new ScriptedProvider([reply])
      const discoveredTool = defineTool({
        description: "Search",
        variables: [{ name: "DISCOVERED_TOKEN", required: true, type: "secret", description: "Dynamic secret" }],
        executionMode: "provider",
        execute: async () => ok("unused"),
      })
      const discoveredProvider = Object.assign(new ScriptedProvider([reply]), {
        getTools: () => ({ search: discoveredTool }),
      })
      return Effect.gen(function* () {
        // (a) Thread env row stored as 'text' under a prompt-declared secret name is redacted in settings_json at admission.
        yield* Effect.gen(function* () {
          const { id } = yield* createThread("assistant")
          const sql = yield* SqlClient
          yield* (yield* ThreadStore).setEnv(id, "DECLARED_SECRET", declaredSecret, "text", external)
          const { outcome } = yield* sendMessage(id, "go", {
            retries: 0,
            providerOptions: { note: declaredSecret },
            responseFormat: { type: "json", schema: { type: "object", description: declaredSecret } },
          })
          expect(outcome).toMatchObject({ status: "idle", steps: 1 })
          const [row] = yield* sql<{ settings_json: string | null }>`SELECT settings_json FROM threads WHERE id = ${id}`
          expect.assert(row?.settings_json)
          expect(row.settings_json).not.toContain(declaredSecret)
          expect(JSON.parse(row.settings_json)).toMatchObject({
            providerOptions: { note: "[redacted]" },
            responseFormat: { type: "json", schema: { description: "[redacted]" } },
          })
        }).pipe(
          Effect.provide(
            makeLayer({
              provider: declaredProvider,
              model: { capabilities: { supportsJsonMode: true } },
              prompt: {
                variables: [
                  { name: "DECLARED_SECRET", type: "secret", required: false, description: "Declared secret" },
                ],
              },
            }),
          ),
        )

        // (b) Secret learned only post-admission via provider tool discovery scrubs persisted settings_json.
        yield* Effect.gen(function* () {
          const { id } = yield* createThread("assistant")
          const { outcome } = yield* sendMessage(id, "go", {
            retries: 0,
            providerOptions: { note: discoveredSecret },
            responseFormat: { type: "json", schema: { type: "object", description: discoveredSecret } },
          })
          expect(outcome).toMatchObject({ status: "idle", steps: 1 })
          const sql = yield* SqlClient
          const [row] = yield* sql<{ settings_json: string | null }>`SELECT settings_json FROM threads WHERE id = ${id}`
          expect.assert(row?.settings_json)
          expect(row.settings_json).not.toContain(discoveredSecret)
          expect(JSON.parse(row.settings_json)).toMatchObject({
            providerOptions: { note: "[redacted]" },
            responseFormat: { type: "json", schema: { description: "[redacted]" } },
          })
        }).pipe(
          Effect.provide(
            makeLayer(
              {
                provider: discoveredProvider,
                model: { providerTools: ["search"], capabilities: { supportsJsonMode: true } },
              },
              { instanceEnv: { DISCOVERED_TOKEN: discoveredSecret } },
            ),
          ),
        )
      })
    },
  )

  it.effect("keeps ThreadStore.classify atomic against concurrent writes to settings_json and classified", () =>
    withDatabaseFile((filename) =>
      Effect.scoped(
        Effect.gen(function* () {
          const s1 = "atomic-classify-secret-1"
          let targetId = ""
          let intercept = false
          let interleaveAttempted = false
          let interleaveBlocked = false

          const connB = yield* Layer.build(Layer.fresh(SqliteLive({ filename })))
          const sqlB = Context.get(connB, SqlClient)

          const wrappedSqlite = Layer.effect(
            SqlClient,
            Effect.map(
              SqlClient,
              (base) =>
                new Proxy(base, {
                  apply(target, thisArg, argArray) {
                    const [first] = argArray
                    const text = Array.isArray(first) ? first.join("?").trim() : ""
                    const proceed = Reflect.apply(target, thisArg, argArray) as Effect.Effect<unknown, SqlError>
                    if (!intercept || !text.includes("SELECT r.id, r.classified, r.settings_json")) {
                      return proceed
                    }
                    return proceed.pipe(
                      Effect.tap(() =>
                        Effect.gen(function* () {
                          interleaveAttempted = true
                          const attempt = yield* Effect.result(
                            sqlB`UPDATE threads SET settings_json = ${JSON.stringify({ stepCap: 7 })} WHERE id = ${targetId}`,
                          )
                          if (Result.isFailure(attempt)) {
                            interleaveBlocked = true
                          }
                        }),
                      ),
                    )
                  },
                }),
            ),
          ).pipe(Layer.provide(Layer.fresh(SqliteLive({ filename }))))

          const storesA = Layer.fresh(settingsStores(filename).pipe(Layer.provideMerge(wrappedSqlite)))
          yield* Effect.gen(function* () {
            const threads = yield* ThreadStore
            const sql = yield* SqlClient
            const thread = yield* threads.createThread({ agentId: "assistant" })
            targetId = thread.id
            yield* sqlB.unsafe("PRAGMA busy_timeout = 0")
            yield* sql`UPDATE threads SET settings_json = ${JSON.stringify({
              stepCap: 2,
              providerOptions: { note: s1 },
            })} WHERE id = ${thread.id}`
            intercept = true
            yield* threads.classify(thread.id, new Set([s1]))
            intercept = false
            const [row] = yield* sql<{
              settings_json: string | null
            }>`SELECT settings_json FROM threads WHERE id = ${thread.id}`
            expect(interleaveAttempted).toBe(true)
            expect(interleaveBlocked).toBe(true)
            expect.assert(row?.settings_json)
            expect(JSON.parse(row.settings_json)).toMatchObject({
              stepCap: 2,
              providerOptions: { note: "[redacted]" },
            })
            expect(yield* threads.classified(thread.id)).toContain(s1)
          }).pipe(Effect.provide(storesA))
        }),
      ),
    ),
  )

  it.effect("persists and redacts post-admission discovered secrets even when aborted", () => {
    const abortInClassifySecret = "abort-classify-secret-9"
    const abortMidDiscoverySecret = "abort-mid-discovery-secret-9"
    const enteredClassify = gate()
    const allowClassify = gate()
    const enteredLookup = gate()

    const secretToolOne = defineTool({
      description: "First tool",
      variables: [
        {
          name: "ABORT_MID_DISCOVERY_SECRET",
          required: true,
          type: "secret",
          description: "Learned before interruption",
        },
      ],
      executionMode: "provider",
      execute: async () => ok("unused"),
    })
    const waitToolTwo = defineTool({
      description: "Second tool",
      variables: [{ name: "WAIT_TOOL_VAR", required: false, type: "text", description: "Waits for abort" }],
      executionMode: "provider",
      execute: async () => ok("unused"),
    })
    const classifyTool = defineTool({
      description: "Classify tool",
      variables: [{ name: "ABORT_CLASSIFY_SECRET", required: true, type: "secret", description: "Dynamic secret" }],
      executionMode: "provider",
      execute: async () => ok("unused"),
    })

    const classifyProvider = Object.assign(new ScriptedProvider([reply]), {
      getTools: () => ({ search: classifyTool }),
    })
    const discoveryProvider = Object.assign(new ScriptedProvider([reply]), {
      getTools: () => ({ one: secretToolOne, two: waitToolTwo }),
    })

    return Effect.gen(function* () {
      // (a) Abort while ThreadStore.classify is blocked persists classified secret and scrubs settings_json.
      const blockedClassifyStores = Layer.provideMerge(
        Layer.effect(
          ThreadStore,
          ThreadStore.use((store) =>
            Effect.succeed({
              ...store,
              classify: (threadId, values) =>
                values.has(abortInClassifySecret)
                  ? Effect.gen(function* () {
                      enteredClassify.release()
                      yield* Effect.promise(() => allowClassify.opened)
                      return yield* store.classify(threadId, values)
                    })
                  : store.classify(threadId, values),
            }),
          ),
        ),
        inMemory,
      )
      yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const run = yield* Effect.forkChild(
          sendMessage(id, "go", {
            retries: 0,
            providerOptions: { note: abortInClassifySecret },
            responseFormat: { type: "json", schema: { type: "object", description: abortInClassifySecret } },
          }),
        )
        yield* Effect.raceFirst(
          Effect.promise(() => enteredClassify.opened),
          Fiber.join(run),
        )
        expect(yield* (yield* ThreadSupervisor).abort(id)).toBeDefined()
        allowClassify.release()
        yield* Fiber.join(run)
        const sql = yield* SqlClient
        const [row] = yield* sql<{ settings_json: string | null }>`SELECT settings_json FROM threads WHERE id = ${id}`
        expect.assert(row?.settings_json)
        expect(row.settings_json).not.toContain(abortInClassifySecret)
        expect(JSON.parse(row.settings_json)).toMatchObject({
          providerOptions: { note: "[redacted]" },
          responseFormat: { type: "json", schema: { description: "[redacted]" } },
        })
        expect(yield* (yield* ThreadStore).classified(id)).toContain(abortInClassifySecret)
      }).pipe(
        Effect.provide(
          makeLayer(
            {
              provider: classifyProvider,
              model: { providerTools: ["search"], capabilities: { supportsJsonMode: true } },
            },
            { instanceEnv: { ABORT_CLASSIFY_SECRET: abortInClassifySecret }, stores: blockedClassifyStores },
          ),
        ),
      )

      // (b) Abort mid-discovery after tool one learned a secret still persists it and scrubs settings_json.
      const blockedLookupStores = Layer.provideMerge(
        Layer.effect(
          ThreadStore,
          ThreadStore.use((store) =>
            Effect.succeed({
              ...store,
              getEnv: (threadId, name, origin) =>
                name === "WAIT_TOOL_VAR"
                  ? Effect.andThen(Effect.sync(enteredLookup.release), Effect.never)
                  : store.getEnv(threadId, name, origin),
            }),
          ),
        ),
        inMemory,
      )
      yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const run = yield* Effect.forkChild(
          sendMessage(id, "go", {
            retries: 0,
            providerOptions: { note: abortMidDiscoverySecret },
            responseFormat: { type: "json", schema: { type: "object", description: abortMidDiscoverySecret } },
          }),
        )
        yield* Effect.raceFirst(
          Effect.promise(() => enteredLookup.opened),
          Fiber.join(run),
        )
        yield* (yield* ThreadSupervisor).abort(id)
        yield* Fiber.join(run)
        const sql = yield* SqlClient
        const [row] = yield* sql<{ settings_json: string | null }>`SELECT settings_json FROM threads WHERE id = ${id}`
        expect.assert(row?.settings_json)
        expect(row.settings_json).not.toContain(abortMidDiscoverySecret)
        expect(JSON.parse(row.settings_json)).toMatchObject({
          providerOptions: { note: "[redacted]" },
          responseFormat: { type: "json", schema: { description: "[redacted]" } },
        })
        expect(yield* (yield* ThreadStore).classified(id)).toContain(abortMidDiscoverySecret)
      }).pipe(
        Effect.provide(
          makeLayer(
            {
              provider: discoveryProvider,
              model: { providerTools: ["one", "two"], capabilities: { supportsJsonMode: true } },
            },
            { instanceEnv: { ABORT_MID_DISCOVERY_SECRET: abortMidDiscoverySecret }, stores: blockedLookupStores },
          ),
        ),
      )
    })
  })

  it.live("retains post-admission classifications across a write-lock timeout during abort cleanup", () =>
    withDatabaseFile((filename) =>
      Effect.scoped(
        Effect.gen(function* () {
          const secret = "lock-timeout-abort-secret-9"
          const enteredLookup = gate()
          const discoveryProvider = Object.assign(new ScriptedProvider([reply]), {
            getTools: () => ({
              one: defineTool({
                description: "Secret tool",
                variables: [{ name: "LOCK_TEST_SECRET", required: true, type: "secret", description: "Secret" }],
                executionMode: "provider",
                execute: async () => ok("unused"),
              }),
              two: defineTool({
                description: "Wait tool",
                variables: [{ name: "WAIT_LOCK_VAR", required: false, type: "text", description: "Waits" }],
                executionMode: "provider",
                execute: async () => ok("unused"),
              }),
            }),
          })
          const connB = yield* Layer.build(Layer.fresh(SqliteLive({ filename })))
          const sqlB = Context.get(connB, SqlClient)
          const baseStores = Layer.fresh(
            settingsStores(filename).pipe(Layer.provideMerge(Layer.fresh(SqliteLive({ filename })))),
          )
          const testStores = Layer.provideMerge(
            Layer.effect(
              ThreadStore,
              ThreadStore.use((store) =>
                Effect.succeed({
                  ...store,
                  getEnv: (threadId, name, origin) =>
                    name === "WAIT_LOCK_VAR"
                      ? Effect.andThen(Effect.sync(enteredLookup.release), Effect.never)
                      : store.getEnv(threadId, name, origin),
                }),
              ),
            ),
            baseStores,
          )
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient
            yield* sql.unsafe("PRAGMA busy_timeout = 50")
            const { id } = yield* createThread("assistant")
            const run = yield* Effect.forkChild(
              sendMessage(id, "go", {
                retries: 0,
                providerOptions: { note: secret },
                responseFormat: { type: "json", schema: { type: "object", description: secret } },
              }),
            )
            yield* Effect.raceFirst(
              Effect.promise(() => enteredLookup.opened),
              Fiber.join(run),
            )
            let locked = false
            yield* Effect.ensuring(
              Effect.gen(function* () {
                yield* sqlB.unsafe("BEGIN IMMEDIATE")
                locked = true
                expect(yield* (yield* ThreadSupervisor).abort(id)).toBeDefined()
                yield* Effect.result(Fiber.join(run))
              }),
              Effect.suspend(() => (locked ? Effect.ignore(sqlB.unsafe("ROLLBACK")) : Effect.void)),
            )
            yield* (yield* ThreadSupervisor).status(id)
            const [row] = yield* sql<{
              settings_json: string | null
            }>`SELECT settings_json FROM threads WHERE id = ${id}`
            expect.assert(row?.settings_json)
            expect(row.settings_json).not.toContain(secret)
            expect(JSON.parse(row.settings_json)).toMatchObject({
              providerOptions: { note: "[redacted]" },
              responseFormat: { type: "json", schema: { description: "[redacted]" } },
            })
            expect(yield* (yield* ThreadStore).classified(id)).toContain(secret)
          }).pipe(
            Effect.provide(
              makeLayer(
                {
                  provider: discoveryProvider,
                  model: { providerTools: ["one", "two"], capabilities: { supportsJsonMode: true } },
                },
                { instanceEnv: { LOCK_TEST_SECRET: secret }, stores: testStores },
              ),
            ),
          )
        }),
      ),
    ),
  )

  it.effect("does not delete a newer pending classification set when an older status flush finishes", () => {
    const s1 = "overlap-secret-one-9"
    const s2 = "overlap-secret-two-9"
    const waitLookup1 = gate()
    const waitLookup2 = gate()
    const enteredFirstFlush = gate()
    const allowFirstFlush = gate()
    let phase: 1 | 2 = 1
    let blockNextClassifyFailure = true
    let holdFirstFlush = false
    let enteredFirstFlushCount = 0

    const secretTool1 = defineTool({
      description: "First secret tool",
      variables: [{ name: "OVERLAP_SECRET_ONE", required: true, type: "secret", description: "Secret 1" }],
      executionMode: "provider",
      execute: async () => ok("unused"),
    })
    const waitTool1 = defineTool({
      description: "First wait tool",
      variables: [{ name: "WAIT_OVERLAP_ONE", required: false, type: "text", description: "Wait 1" }],
      executionMode: "provider",
      execute: async () => ok("unused"),
    })
    const secretTool2 = defineTool({
      description: "Second secret tool",
      variables: [{ name: "OVERLAP_SECRET_TWO", required: true, type: "secret", description: "Secret 2" }],
      executionMode: "provider",
      execute: async () => ok("unused"),
    })
    const waitTool2 = defineTool({
      description: "Second wait tool",
      variables: [{ name: "WAIT_OVERLAP_TWO", required: false, type: "text", description: "Wait 2" }],
      executionMode: "provider",
      execute: async () => ok("unused"),
    })

    const dynamicProvider = Object.assign(new ScriptedProvider([reply, reply]), {
      getTools: () =>
        phase === 1 ? { secret: secretTool1, wait: waitTool1 } : { secret: secretTool2, wait: waitTool2 },
    })

    const overlapStores = Layer.mergeAll(
      Layer.effect(
        ThreadStore,
        ThreadStore.use((store) =>
          Effect.succeed({
            ...store,
            getEnv: (threadId, name, origin) => {
              if (name === "WAIT_OVERLAP_ONE") {
                return Effect.andThen(Effect.sync(waitLookup1.release), Effect.never)
              }
              if (name === "WAIT_OVERLAP_TWO") {
                return Effect.andThen(Effect.sync(waitLookup2.release), Effect.never)
              }
              return store.getEnv(threadId, name, origin)
            },
            classify: (threadId, values) => {
              if (blockNextClassifyFailure && values.size > 0) {
                return Effect.fail(new SqlErrorClass({ reason: new LockTimeoutError({ cause: "synthetic busy" }) }))
              }
              if (holdFirstFlush && values.has(s1)) {
                holdFirstFlush = false
                enteredFirstFlushCount += 1
                return Effect.gen(function* () {
                  enteredFirstFlush.release()
                  yield* Effect.promise(() => allowFirstFlush.opened)
                  return yield* store.classify(threadId, values)
                })
              }
              return store.classify(threadId, values)
            },
          }),
        ),
      ),
      Layer.effect(
        RunStore,
        RunStore.use((store) =>
          Effect.succeed({
            ...store,
            settle: (threadId, origin, outcome, options) => {
              if (blockNextClassifyFailure && (options.classified?.size ?? 0) > 0) {
                return Effect.fail(new SqlErrorClass({ reason: new LockTimeoutError({ cause: "synthetic busy" }) }))
              }
              return store.settle(threadId, origin, outcome, options)
            },
          }),
        ),
      ),
    ).pipe(Layer.provideMerge(inMemory))

    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      // 1. Abort run 1 while classify and settle fail with LockTimeoutError so { s1 } is retained on ThreadSupervisor.
      const run1 = yield* Effect.forkChild(
        sendMessage(id, "first", {
          retries: 0,
          providerOptions: { one: s1 },
          responseFormat: { type: "json", schema: { type: "object", description: s1 } },
        }),
      )
      yield* Effect.raceFirst(
        Effect.promise(() => waitLookup1.opened),
        Fiber.join(run1),
      )
      expect(yield* (yield* ThreadSupervisor).abort(id)).toBeDefined()
      yield* Effect.result(Fiber.join(run1))

      // 2. Start an overlapping first status(id) flush holding { s1 }, then finish a second status(id) that clears it.
      blockNextClassifyFailure = false
      holdFirstFlush = true
      const firstStatus = yield* Effect.forkChild((yield* ThreadSupervisor).status(id))
      yield* Effect.raceFirst(
        Effect.promise(() => enteredFirstFlush.opened),
        Fiber.join(firstStatus),
      )
      expect(enteredFirstFlushCount).toBe(1)
      yield* (yield* ThreadSupervisor).status(id)
      yield* (yield* RunStore).recoverThread(id, true)

      // 3. Abort run 2 on the same thread so a brand new Set holding { s2 } is retained while firstStatus is still paused.
      phase = 2
      blockNextClassifyFailure = true
      const run2 = yield* Effect.forkChild(
        sendMessage(id, "second", {
          retries: 0,
          providerOptions: { one: s1, two: s2 },
          responseFormat: { type: "json", schema: { type: "object", description: s2 } },
        }),
      )
      yield* Effect.raceFirst(
        Effect.promise(() => waitLookup2.opened),
        Fiber.join(run2),
      )
      expect(yield* (yield* ThreadSupervisor).abort(id)).toBeDefined()
      yield* Effect.result(Fiber.join(run2))

      // 4. Resume firstStatus; it must NOT delete the newer { s2 } entry for this thread.
      allowFirstFlush.release()
      yield* Fiber.join(firstStatus)

      // 5. Flush cleanly and verify both s1 and s2 are classified and scrubbed from settings_json.
      blockNextClassifyFailure = false
      yield* (yield* ThreadSupervisor).status(id)
      yield* (yield* RunStore).recoverThread(id, true)
      const [row] = yield* (yield* SqlClient)<{
        settings_json: string | null
      }>`SELECT settings_json FROM threads WHERE id = ${id}`
      expect.assert(row?.settings_json)
      expect(row.settings_json).not.toContain(s2)
      expect(JSON.parse(row.settings_json)).toMatchObject({
        providerOptions: { one: "[redacted]", two: "[redacted]" },
        responseFormat: { type: "json", schema: { description: "[redacted]" } },
      })
      const classified = yield* (yield* ThreadStore).classified(id)
      expect(classified).toContain(s1)
      expect(classified).toContain(s2)
    }).pipe(
      Effect.provide(
        makeLayer(
          {
            provider: dynamicProvider,
            model: { providerTools: ["secret", "wait"], capabilities: { supportsJsonMode: true } },
          },
          {
            instanceEnv: { OVERLAP_SECRET_ONE: s1, OVERLAP_SECRET_TWO: s2 },
            stores: overlapStores,
          },
        ),
      ),
    )
  })

  it.live("retains holder ownership across finalizer lock contention until pending classification commits", () =>
    withDatabaseFile((filename) =>
      Effect.scoped(
        Effect.gen(function* () {
          const secret = "finalizer-lock-secret-9"
          const enteredLookup = gate()
          const discoveryProvider = Object.assign(new ScriptedProvider([reply]), {
            getTools: () => ({
              one: defineTool({
                description: "Secret tool",
                variables: [{ name: "FINALIZER_SECRET", required: true, type: "secret", description: "Secret" }],
                executionMode: "provider",
                execute: async () => ok("unused"),
              }),
              two: defineTool({
                description: "Wait tool",
                variables: [{ name: "WAIT_FINALIZER_VAR", required: false, type: "text", description: "Waits" }],
                executionMode: "provider",
                execute: async () => ok("unused"),
              }),
            }),
          })
          const connB = yield* Layer.build(Layer.fresh(SqliteLive({ filename })))
          const sqlB = Context.get(connB, SqlClient)
          const baseStores = Layer.fresh(
            settingsStores(filename).pipe(Layer.provideMerge(Layer.fresh(SqliteLive({ filename })))),
          )
          const testStores = Layer.provideMerge(
            Layer.effect(
              ThreadStore,
              ThreadStore.use((store) =>
                Effect.succeed({
                  ...store,
                  getEnv: (threadId, name, origin) =>
                    name === "WAIT_FINALIZER_VAR"
                      ? Effect.andThen(Effect.sync(enteredLookup.release), Effect.never)
                      : store.getEnv(threadId, name, origin),
                }),
              ),
            ),
            baseStores,
          )

          let locked = false
          const lockAcquired = gate()
          const releasePeer = yield* Effect.forkChild(
            Effect.promise(() => lockAcquired.opened).pipe(
              Effect.andThen(Effect.sleep("220 millis")),
              Effect.andThen(Effect.suspend(() => (locked ? Effect.ignore(sqlB.unsafe("ROLLBACK")) : Effect.void))),
              Effect.tap(() => Effect.sync(() => (locked = false))),
            ),
          )

          const threadId = yield* Effect.scoped(
            Effect.gen(function* () {
              const sql = yield* SqlClient
              yield* sql.unsafe("PRAGMA busy_timeout = 50")
              const { id } = yield* createThread("assistant")
              const run = yield* Effect.forkChild(
                sendMessage(id, "go", {
                  retries: 0,
                  providerOptions: { note: secret },
                  responseFormat: { type: "json", schema: { type: "object", description: secret } },
                }),
              )
              yield* Effect.raceFirst(
                Effect.promise(() => enteredLookup.opened),
                Fiber.join(run),
              )
              yield* sqlB.unsafe("BEGIN IMMEDIATE")
              locked = true
              lockAcquired.release()
              expect(yield* (yield* ThreadSupervisor).abort(id)).toBeDefined()
              yield* Effect.result(Fiber.join(run))
              return id
            }).pipe(
              Effect.provide(
                makeLayer(
                  {
                    provider: discoveryProvider,
                    model: { providerTools: ["one", "two"], capabilities: { supportsJsonMode: true } },
                  },
                  { instanceEnv: { FINALIZER_SECRET: secret }, stores: testStores },
                ),
              ),
            ),
          ).pipe(
            Effect.ensuring(
              Effect.sync(lockAcquired.release).pipe(
                Effect.andThen(Effect.suspend(() => (locked ? Effect.ignore(sqlB.unsafe("ROLLBACK")) : Effect.void))),
              ),
            ),
          )
          yield* Fiber.join(releasePeer)

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient
            const [row] = yield* sql<{
              settings_json: string | null
            }>`SELECT settings_json FROM threads WHERE id = ${threadId}`
            expect.assert(row?.settings_json)
            expect(row.settings_json).not.toContain(secret)
            expect(JSON.parse(row.settings_json)).toMatchObject({
              providerOptions: { note: "[redacted]" },
              responseFormat: { type: "json", schema: { description: "[redacted]" } },
            })
            expect(yield* (yield* ThreadStore).classified(threadId)).toContain(secret)
            expect(yield* sql`SELECT id FROM holders`).toEqual([])
          }).pipe(Effect.provide(storeAt(filename)))
        }),
      ),
    ),
  )

  it.live("honors client send deadline even when another thread has pending classifications under a lock", () =>
    withDatabaseFile((filename) =>
      Effect.scoped(
        Effect.gen(function* () {
          const secret = "unrelated-pending-secret-9"
          const enteredLookup = gate()
          const discoveryProvider = Object.assign(new ScriptedProvider([reply]), {
            getTools: () => ({
              one: defineTool({
                description: "Secret tool",
                variables: [{ name: "DEADLINE_TEST_SECRET", required: true, type: "secret", description: "Secret" }],
                executionMode: "provider",
                execute: async () => ok("unused"),
              }),
              two: defineTool({
                description: "Wait tool",
                variables: [{ name: "WAIT_DEADLINE_VAR", required: false, type: "text", description: "Waits" }],
                executionMode: "provider",
                execute: async () => ok("unused"),
              }),
            }),
          })
          const connB = yield* Layer.build(Layer.fresh(SqliteLive({ filename })))
          const sqlB = Context.get(connB, SqlClient)
          const baseStores = Layer.fresh(
            settingsStores(filename).pipe(Layer.provideMerge(Layer.fresh(SqliteLive({ filename })))),
          )
          const testStores = Layer.provideMerge(
            Layer.effect(
              ThreadStore,
              ThreadStore.use((store) =>
                Effect.succeed({
                  ...store,
                  getEnv: (threadId, name, origin) =>
                    name === "WAIT_DEADLINE_VAR"
                      ? Effect.andThen(Effect.sync(enteredLookup.release), Effect.never)
                      : store.getEnv(threadId, name, origin),
                }),
              ),
            ),
            baseStores,
          )
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient
            yield* sql.unsafe("PRAGMA busy_timeout = 50")
            const { id: threadA } = yield* createThread("assistant")
            const { id: threadB } = yield* createThread("assistant")
            const runA = yield* Effect.forkChild(
              sendMessage(threadA, "go", {
                retries: 0,
                providerOptions: { note: secret },
              }),
            )
            yield* Effect.raceFirst(
              Effect.promise(() => enteredLookup.opened),
              Fiber.join(runA),
            )
            let locked = false
            yield* Effect.ensuring(
              Effect.gen(function* () {
                yield* sqlB.unsafe("BEGIN IMMEDIATE")
                locked = true
                expect(yield* (yield* ThreadSupervisor).abort(threadA)).toBeDefined()
                yield* Effect.result(Fiber.join(runA))

                // With a 500ms busy timeout, an unbounded flush on threadA would wait >= 500ms before sendClient's transaction.
                yield* sql.unsafe("PRAGMA busy_timeout = 500")
                const now = yield* Clock.monotonicTimeNanos
                const late = new UnknownError({ cause: "deadline passed" })
                const res = yield* Effect.result(
                  (yield* ThreadSupervisor).sendClient(
                    threadB,
                    {
                      kind: "message",
                      author: "client",
                      role: "user",
                      content: "urgent",
                      messageId: crypto.randomUUID(),
                      files: [],
                    },
                    { deadline: { at: now + 20_000_000n, late: () => late }, admitIf: Effect.succeed(true) },
                  ),
                )
                const elapsedMs = Number(((yield* Clock.monotonicTimeNanos) - now) / 1_000_000n)
                expect(Result.isFailure(res)).toBe(true)
                if (Result.isFailure(res)) {
                  expect(res.failure).toBe(late)
                }
                expect(elapsedMs).toBeLessThan(250)
              }),
              Effect.andThen(
                Effect.ignore(sql.unsafe("PRAGMA busy_timeout = 50")),
                Effect.suspend(() => (locked ? Effect.ignore(sqlB.unsafe("ROLLBACK")) : Effect.void)),
              ),
            )
          }).pipe(
            Effect.provide(
              makeLayer(
                {
                  provider: discoveryProvider,
                  model: { providerTools: ["one", "two"] },
                },
                { instanceEnv: { DEADLINE_TEST_SECRET: secret }, stores: testStores },
              ),
            ),
          )
        }),
      ),
    ),
  )

  it.live("merges root pending classifications when admitting and claiming a child thread", () => {
    const secret = "root-child-pending-secret-9"
    const enteredLookup = gate()
    const childDone = gate()
    let failWrites = true
    const parentProvider = new ScriptedProvider([reply])
    const childProvider = new ScriptedProvider([
      () => {
        childDone.release()
        return { text: "child reply" }
      },
    ])
    const discoveryProvider = Object.assign(parentProvider, {
      getTools: () => ({
        one: defineTool({
          description: "Secret tool",
          variables: [{ name: "ROOT_CHILD_SECRET", required: true, type: "secret", description: "Secret" }],
          executionMode: "provider",
          execute: async () => ok("unused"),
        }),
        two: defineTool({
          description: "Wait tool",
          variables: [{ name: "WAIT_ROOT_CHILD", required: false, type: "text", description: "Waits" }],
          executionMode: "provider",
          execute: async () => ok("unused"),
        }),
      }),
    })
    const childStores = Layer.mergeAll(
      Layer.effect(
        ThreadStore,
        ThreadStore.use((store) =>
          Effect.succeed({
            ...store,
            getEnv: (threadId, name, origin) =>
              name === "WAIT_ROOT_CHILD"
                ? Effect.andThen(Effect.sync(enteredLookup.release), Effect.never)
                : store.getEnv(threadId, name, origin),
            classify: (threadId, values) =>
              failWrites && values.size > 0
                ? Effect.fail(new SqlErrorClass({ reason: new LockTimeoutError({ cause: "synthetic lock" }) }))
                : store.classify(threadId, values),
          }),
        ),
      ),
      Layer.effect(
        RunStore,
        RunStore.use((store) =>
          Effect.succeed({
            ...store,
            settle: (threadId, origin, outcome, options) =>
              failWrites && (options.classified?.size ?? 0) > 0
                ? Effect.fail(new SqlErrorClass({ reason: new LockTimeoutError({ cause: "synthetic lock" }) }))
                : store.settle(threadId, origin, outcome, options),
          }),
        ),
      ),
    ).pipe(Layer.provideMerge(inMemory))

    return Effect.gen(function* () {
      const sql = yield* SqlClient
      const { id: rootId } = yield* createThread("assistant")
      const { id: childId } = yield* seedChild(rootId, "plain_child")
      yield* sql`UPDATE threads SET initialized_at = 1 WHERE id = ${childId}`

      const runRoot = yield* Effect.forkChild(
        sendMessage(rootId, "go", {
          retries: 0,
          providerOptions: { note: secret },
          responseFormat: { type: "json", schema: { type: "object", description: secret } },
        }),
      )
      yield* Effect.raceFirst(
        Effect.promise(() => enteredLookup.opened),
        Fiber.join(runRoot),
      )
      expect(yield* (yield* ThreadSupervisor).abort(rootId)).toBeDefined()
      yield* Effect.result(Fiber.join(runRoot))

      // Reopen DB writes without calling status() so { secret } remains pending on the root until sendClient(childId).
      failWrites = false
      const now = yield* Clock.monotonicTimeNanos
      yield* (yield* ThreadSupervisor).sendClient(
        childId,
        {
          kind: "message",
          author: "client",
          role: "user",
          content: `child saw ${secret}`,
          messageId: crypto.randomUUID(),
          files: [],
        },
        {
          deadline: { at: now + 5_000_000_000n, late: () => new UnknownError({ cause: "late" }) },
          admitIf: Effect.succeed(true),
        },
      )
      yield* Effect.promise(() => childDone.opened)
      yield* (yield* ThreadSupervisor).awaitQuiet(childId)
      const [childReq] = childProvider.requests
      expect.assert(childReq)
      expect(JSON.stringify(childReq.messages)).toContain("[redacted]")
      expect(JSON.stringify(childReq.messages)).not.toContain(secret)
      expect(yield* (yield* ThreadStore).classified(childId)).toContain(secret)
      const [rootRow] = yield* sql<{
        settings_json: string | null
      }>`SELECT settings_json FROM threads WHERE id = ${rootId}`
      expect(rootRow?.settings_json).not.toContain(secret)
    }).pipe(
      Effect.provide(
        makeLayer(
          {
            provider: discoveryProvider,
            model: { providerTools: ["one", "two"], capabilities: { supportsJsonMode: true } },
            models: [
              defineModel({
                name: "plain_child_model",
                model: "plain_child_model",
                provider: childProvider.factory,
                capabilities: { supportsJsonMode: true },
              }),
            ],
            prompts: [
              definePrompt({
                name: "plain_child_prompt",
                toolDescription: "Plain child",
                model: "plain_child_model",
                prompt: "Reply briefly.",
              }),
            ],
            agents: [
              defineAgent({
                name: "plain_child",
                title: "Plain Child",
                toolDescription: "Plain child",
                sideA: { prompt: "plain_child_prompt", stopOnResponse: true },
                sideB: { human: true },
              }),
            ],
          },
          { instanceEnv: { ROOT_CHILD_SECRET: secret }, stores: childStores },
        ),
      ),
    )
  })

  it.live("publishes newly discovered parent classifications to a child admitted while parent setup is paused", () => {
    const secret = "parent-mid-setup-secret-9"
    const enteredLookup = gate()
    const childDone = gate()
    const parentProvider = new ScriptedProvider([reply])
    const childProvider = new ScriptedProvider([
      () => {
        childDone.release()
        return { text: "child reply" }
      },
    ])
    const discoveryProvider = Object.assign(parentProvider, {
      getTools: () => ({
        one: defineTool({
          description: "Secret tool",
          variables: [{ name: "MID_SETUP_SECRET", required: true, type: "secret", description: "Secret" }],
          executionMode: "provider",
          execute: async () => ok("unused"),
        }),
        two: defineTool({
          description: "Wait tool",
          variables: [{ name: "WAIT_MID_SETUP", required: false, type: "text", description: "Waits" }],
          executionMode: "provider",
          execute: async () => ok("unused"),
        }),
      }),
    })
    const midStores = Layer.effect(
      ThreadStore,
      ThreadStore.use((store) =>
        Effect.succeed({
          ...store,
          getEnv: (threadId, name, origin) =>
            name === "WAIT_MID_SETUP"
              ? Effect.andThen(Effect.sync(enteredLookup.release), Effect.never)
              : store.getEnv(threadId, name, origin),
        }),
      ),
    ).pipe(Layer.provideMerge(inMemory))

    return Effect.gen(function* () {
      const sql = yield* SqlClient
      const { id: rootId } = yield* createThread("assistant")
      const { id: childId } = yield* seedChild(rootId, "plain_child")
      yield* sql`UPDATE threads SET initialized_at = 1 WHERE id = ${childId}`

      // Parent resolves tool "one" (learning secret) and pauses in tool "two" BEFORE resolveProviderTools returns.
      const runRoot = yield* Effect.forkChild(sendMessage(rootId, "go", { retries: 0 }))
      yield* Effect.raceFirst(
        Effect.promise(() => enteredLookup.opened),
        Fiber.join(runRoot),
      )

      const now = yield* Clock.monotonicTimeNanos
      yield* (yield* ThreadSupervisor).sendClient(
        childId,
        {
          kind: "message",
          author: "client",
          role: "user",
          content: `child saw ${secret}`,
          messageId: crypto.randomUUID(),
          files: [],
        },
        {
          deadline: { at: now + 5_000_000_000n, late: () => new UnknownError({ cause: "late" }) },
          admitIf: Effect.succeed(true),
        },
      )
      yield* Effect.promise(() => childDone.opened)
      yield* (yield* ThreadSupervisor).settled(childId)
      const [childReq] = childProvider.requests
      expect.assert(childReq)
      expect(JSON.stringify(childReq.messages)).toContain("[redacted]")
      expect(JSON.stringify(childReq.messages)).not.toContain(secret)
      expect(yield* (yield* ThreadStore).classified(childId)).toContain(secret)

      expect(yield* (yield* ThreadSupervisor).abort(rootId)).toBeDefined()
      yield* Effect.result(Fiber.join(runRoot))
    }).pipe(
      Effect.provide(
        makeLayer(
          {
            provider: discoveryProvider,
            model: { providerTools: ["one", "two"] },
            models: [
              defineModel({ name: "plain_child_model", model: "plain_child_model", provider: childProvider.factory }),
            ],
            prompts: [
              definePrompt({
                name: "plain_child_prompt",
                toolDescription: "Plain child",
                model: "plain_child_model",
                prompt: "Reply briefly.",
              }),
            ],
            agents: [
              defineAgent({
                name: "plain_child",
                title: "Plain Child",
                toolDescription: "Plain child",
                sideA: { prompt: "plain_child_prompt", stopOnResponse: true },
                sideB: { human: true },
              }),
            ],
          },
          { instanceEnv: { MID_SETUP_SECRET: secret }, stores: midStores },
        ),
      ),
    )
  })

  it.live("retains holder and server_lease across both serve and database scopes on terminal close-flush failure", () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const secret = "serve-scope-terminal-secret-9"
        const enteredLookup = gate()
        const discoveryProvider = Object.assign(new ScriptedProvider([reply]), {
          getTools: () => ({
            one: defineTool({
              description: "Secret tool",
              variables: [{ name: "SERVE_SCOPE_SECRET", required: true, type: "secret", description: "Secret" }],
              executionMode: "provider",
              execute: async () => ok("unused"),
            }),
            two: defineTool({
              description: "Wait tool",
              variables: [{ name: "WAIT_SERVE_SCOPE", required: false, type: "text", description: "Waits" }],
              executionMode: "provider",
              execute: async () => ok("unused"),
            }),
          }),
        })
        const registryLayer = registryOf(
          harnessProject({ provider: discoveryProvider, model: { providerTools: ["one", "two"] } }),
        )
        const holder = { id: crypto.randomUUID(), pid: processId }
        const closeExit = yield* Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              let releaseLease: Effect.Effect<void> = Effect.void
              let releaseFailed = false
              const stores = yield* Layer.build(openKeyedDatabase(filename)).pipe(
                Effect.provideService(ServeAdmission, {
                  holder,
                  shouldRelease: () => !releaseFailed,
                  onAcquired: (release) => {
                    releaseLease = release
                  },
                }),
              )
              const wrappedStores = Layer.mergeAll(
                Layer.effect(
                  ThreadStore,
                  ThreadStore.use((store) =>
                    Effect.succeed({
                      ...store,
                      getEnv: (threadId, name, origin) =>
                        name === "WAIT_SERVE_SCOPE"
                          ? Effect.andThen(Effect.sync(enteredLookup.release), Effect.never)
                          : store.getEnv(threadId, name, origin),
                    }),
                  ),
                ),
              ).pipe(Layer.provideMerge(Layer.succeedContext(stores)))
              const supervisor = supervisorLayer(
                {},
                {
                  scanScope: "database",
                  persistDefaultSettings: false,
                  admittedHolder: holder,
                  onCloseFailure: () => {
                    releaseFailed = true
                  },
                },
              )
              yield* Effect.scoped(
                Effect.gen(function* () {
                  yield* Effect.addFinalizer(() => (releaseFailed ? Effect.void : releaseLease))
                  const services = yield* Layer.build(
                    Layer.provideMerge(supervisor, wrappedStores).pipe(
                      Layer.provideMerge(registryLayer),
                      Layer.provideMerge(
                        ConfigProvider.layer(ConfigProvider.fromEnvRecord({ SERVE_SCOPE_SECRET: secret })),
                      ),
                    ),
                  )
                  yield* Effect.gen(function* () {
                    const sql = yield* SqlClient
                    const { id } = yield* createThread("assistant")
                    const run = yield* Effect.forkChild(sendMessage(id, "go", { retries: 0 }))
                    yield* Effect.raceFirst(
                      Effect.promise(() => enteredLookup.opened),
                      Fiber.join(run),
                    )
                    yield* sql.unsafe(
                      "CREATE TRIGGER block_classified_update BEFORE UPDATE OF classified ON threads BEGIN SELECT RAISE(ABORT, 'classified blocked'); END",
                    )
                    expect(yield* (yield* ThreadSupervisor).abort(id)).toBeDefined()
                    yield* Effect.result(Fiber.join(run))
                  }).pipe(Effect.provide(services))
                }),
              )
            }),
          ).pipe(Effect.provide(PlatformLive)),
        )
        expect(Exit.isFailure(closeExit)).toBe(true)
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient
          expect(yield* sql<{ id: string }>`SELECT id FROM holders`).toEqual([{ id: holder.id }])
          expect(yield* sql<{ holder_id: string }>`SELECT holder_id FROM server_lease`).toEqual([
            { holder_id: holder.id },
          ])
        }).pipe(Effect.provide(storeAt(filename)))
      }),
    ),
  )

  it.effect("enforces maxContextTokens against the final redacted request", () => {
    const longSecret = "L".repeat(400)
    const shortSecret = "abcd1234"
    const makeSecretProvider = (envName: string) =>
      Object.assign(new ScriptedProvider([reply, reply]), {
        getTools: () => ({
          secretTool: defineTool({
            description: "Secret tool",
            variables: [{ name: envName, required: true, type: "secret", description: "Secret" }],
            executionMode: "provider",
            execute: async () => ok("unused"),
          }),
        }),
      })
    return Effect.gen(function* () {
      // 1. Measure exact post-redaction tokens for the long-secret prompt, then enforce that exact cap.
      const measureProvider = makeSecretProvider("CTX_LONG_SECRET")
      const { postTokens: longPostTokens } = yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(id, `note ${longSecret}`, { retries: 0 })
        expect(outcome?.status).toBe("idle")
        const [req] = measureProvider.requests
        expect.assert(req)
        return { postTokens: estimateRequestTokens(req) }
      }).pipe(
        Effect.provide(
          makeLayer(
            { provider: measureProvider, model: { providerTools: ["secretTool"] } },
            { instanceEnv: { CTX_LONG_SECRET: longSecret } },
          ),
        ),
      )

      const longProvider = makeSecretProvider("CTX_LONG_SECRET")
      yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(id, `note ${longSecret}`, { retries: 0 })
        expect(outcome?.status).toBe("idle")
        expect(longProvider.requests).toHaveLength(1)
      }).pipe(
        Effect.provide(
          makeLayer(
            {
              provider: longProvider,
              model: { providerTools: ["secretTool"], capabilities: { maxContextTokens: longPostTokens } },
            },
            { instanceEnv: { CTX_LONG_SECRET: longSecret } },
          ),
        ),
      )

      // 2. Measure exact post-redaction tokens for an 8-char secret (which expands to 10 chars "[redacted]"),
      // pushing "key is: abcd1234" (16 chars = 4 tokens) to "key is: [redacted]" (18 chars = 5 tokens).
      const measureShort = makeSecretProvider("CTX_SHORT_SECRET")
      const shortPostTokens = yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(id, `key is: ${shortSecret}`, { retries: 0 })
        expect(outcome?.status).toBe("idle")
        const [req] = measureShort.requests
        expect.assert(req)
        return estimateRequestTokens(req)
      }).pipe(
        Effect.provide(
          makeLayer(
            { provider: measureShort, model: { providerTools: ["secretTool"] } },
            { instanceEnv: { CTX_SHORT_SECRET: shortSecret } },
          ),
        ),
      )

      const shortProvider = makeSecretProvider("CTX_SHORT_SECRET")
      yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(id, `key is: ${shortSecret}`, { retries: 0 })
        expect(outcome?.status).toBe("failed")
        expect(outcome?.error?.message).toContain(`at least ${shortPostTokens} tokens, over the ${shortPostTokens - 1}`)
        expect(shortProvider.requests).toHaveLength(0)
      }).pipe(
        Effect.provide(
          makeLayer(
            {
              provider: shortProvider,
              model: { providerTools: ["secretTool"], capabilities: { maxContextTokens: shortPostTokens - 1 } },
            },
            { instanceEnv: { CTX_SHORT_SECRET: shortSecret } },
          ),
        ),
      )
    })
  })

  it.live("retries retryable ConnectionError on close flush before releasing holder", () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const secret = "close-retry-connection-9"
        const enteredLookup = gate()
        const discoveryProvider = Object.assign(new ScriptedProvider([reply]), {
          getTools: () => ({
            one: defineTool({
              description: "Secret tool",
              variables: [{ name: "CLOSE_RETRY_SECRET", required: true, type: "secret", description: "Secret" }],
              executionMode: "provider",
              execute: async () => ok("unused"),
            }),
            two: defineTool({
              description: "Wait tool",
              variables: [{ name: "WAIT_CLOSE_RETRY", required: false, type: "text", description: "Waits" }],
              executionMode: "provider",
              execute: async () => ok("unused"),
            }),
          }),
        })
        let failRunSettle = true
        let failOnceConnection = true
        let closeRetryAttempts = 0
        const baseStores = Layer.fresh(
          settingsStores(filename).pipe(Layer.provideMerge(Layer.fresh(SqliteLive({ filename })))),
        )
        const testStores = Layer.mergeAll(
          Layer.effect(
            ThreadStore,
            ThreadStore.use((store) =>
              Effect.succeed({
                ...store,
                getEnv: (threadId, name, origin) =>
                  name === "WAIT_CLOSE_RETRY"
                    ? Effect.andThen(Effect.sync(enteredLookup.release), Effect.never)
                    : store.getEnv(threadId, name, origin),
                classify: (threadId, values) => {
                  if (failRunSettle && values.size > 0) {
                    return Effect.fail(new SqlErrorClass({ reason: new LockTimeoutError({ cause: "held" }) }))
                  }
                  if (!failRunSettle && values.size > 0 && failOnceConnection) {
                    failOnceConnection = false
                    closeRetryAttempts += 1
                    return Effect.fail(new SqlErrorClass({ reason: new ConnectionError({ cause: "transient" }) }))
                  }
                  return store.classify(threadId, values)
                },
              }),
            ),
          ),
          Layer.effect(
            RunStore,
            RunStore.use((store) =>
              Effect.succeed({
                ...store,
                settle: (threadId, origin, outcome, options) =>
                  failRunSettle && (options.classified?.size ?? 0) > 0
                    ? Effect.fail(new SqlErrorClass({ reason: new LockTimeoutError({ cause: "held" }) }))
                    : store.settle(threadId, origin, outcome, options),
              }),
            ),
          ),
        ).pipe(Layer.provideMerge(baseStores))

        const closeExit = yield* Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              const { id } = yield* createThread("assistant")
              const run = yield* Effect.forkChild(
                sendMessage(id, "go", {
                  retries: 0,
                  providerOptions: { note: secret },
                }),
              )
              yield* Effect.raceFirst(
                Effect.promise(() => enteredLookup.opened),
                Fiber.join(run),
              )
              expect(yield* (yield* ThreadSupervisor).abort(id)).toBeDefined()
              yield* Effect.result(Fiber.join(run))
              failRunSettle = false
              return id
            }).pipe(
              Effect.provide(
                makeLayer(
                  { provider: discoveryProvider, model: { providerTools: ["one", "two"] } },
                  { instanceEnv: { CLOSE_RETRY_SECRET: secret }, stores: testStores },
                ),
              ),
            ),
          ),
        )
        expect(Exit.isSuccess(closeExit)).toBe(true)
        expect(closeRetryAttempts).toBe(1)
        const threadId = Exit.isSuccess(closeExit) ? closeExit.value : ""
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient
          const [row] = yield* sql<{
            settings_json: string | null
          }>`SELECT settings_json FROM threads WHERE id = ${threadId}`
          expect(row?.settings_json).not.toContain(secret)
          expect(yield* (yield* ThreadStore).classified(threadId)).toContain(secret)
          expect(yield* sql`SELECT id FROM holders`).toEqual([])
        }).pipe(Effect.provide(storeAt(filename)))
      }),
    ),
  )

  it.live("surfaces terminal classification failure on close and retains holder ownership", () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const secret = "close-terminal-failure-9"
        const enteredLookup = gate()
        const discoveryProvider = Object.assign(new ScriptedProvider([reply]), {
          getTools: () => ({
            one: defineTool({
              description: "Secret tool",
              variables: [{ name: "CLOSE_TERMINAL_SECRET", required: true, type: "secret", description: "Secret" }],
              executionMode: "provider",
              execute: async () => ok("unused"),
            }),
            two: defineTool({
              description: "Wait tool",
              variables: [{ name: "WAIT_CLOSE_TERMINAL", required: false, type: "text", description: "Waits" }],
              executionMode: "provider",
              execute: async () => ok("unused"),
            }),
          }),
        })
        const failRunSettle = true
        let failTerminal = false
        const baseStores = Layer.fresh(
          settingsStores(filename).pipe(Layer.provideMerge(Layer.fresh(SqliteLive({ filename })))),
        )
        const testStores = Layer.mergeAll(
          Layer.effect(
            ThreadStore,
            ThreadStore.use((store) =>
              Effect.succeed({
                ...store,
                getEnv: (threadId, name, origin) =>
                  name === "WAIT_CLOSE_TERMINAL"
                    ? Effect.andThen(Effect.sync(enteredLookup.release), Effect.never)
                    : store.getEnv(threadId, name, origin),
                classify: (threadId, values) => {
                  if (failTerminal && values.size > 0) {
                    return Effect.fail(new SqlErrorClass({ reason: new UnknownError({ cause: "disk full" }) }))
                  }
                  if (failRunSettle && values.size > 0) {
                    return Effect.fail(new SqlErrorClass({ reason: new LockTimeoutError({ cause: "held" }) }))
                  }
                  return store.classify(threadId, values)
                },
              }),
            ),
          ),
          Layer.effect(
            RunStore,
            RunStore.use((store) =>
              Effect.succeed({
                ...store,
                settle: (threadId, origin, outcome, options) =>
                  failRunSettle && (options.classified?.size ?? 0) > 0
                    ? Effect.fail(new SqlErrorClass({ reason: new LockTimeoutError({ cause: "held" }) }))
                    : store.settle(threadId, origin, outcome, options),
              }),
            ),
          ),
        ).pipe(Layer.provideMerge(baseStores))

        const closeExit = yield* Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              const { id } = yield* createThread("assistant")
              const run = yield* Effect.forkChild(
                sendMessage(id, "go", {
                  retries: 0,
                  providerOptions: { note: secret },
                }),
              )
              yield* Effect.raceFirst(
                Effect.promise(() => enteredLookup.opened),
                Fiber.join(run),
              )
              expect(yield* (yield* ThreadSupervisor).abort(id)).toBeDefined()
              yield* Effect.result(Fiber.join(run))
              failTerminal = true
            }).pipe(
              Effect.provide(
                makeLayer(
                  { provider: discoveryProvider, model: { providerTools: ["one", "two"] } },
                  { instanceEnv: { CLOSE_TERMINAL_SECRET: secret }, stores: testStores },
                ),
              ),
            ),
          ),
        )
        expect(Exit.isFailure(closeExit)).toBe(true)
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient
          const holders = yield* sql`SELECT id FROM holders`
          expect(holders.length).toBeGreaterThan(0)
        }).pipe(Effect.provide(storeAt(filename)))
      }),
    ),
  )
})
