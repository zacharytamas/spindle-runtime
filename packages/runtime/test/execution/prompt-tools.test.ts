import { describe, expect, it } from "@effect/vitest"
import {
  type AttachmentRef,
  defineAgent,
  defineHook,
  defineModel,
  definePrompt,
  defineTool,
  type SubpromptConfig,
  type ThreadState,
  type ToolArgs,
  type ToolResult,
} from "@standardagents/spec"
import { ConfigProvider, Effect, Layer, Logger } from "effect"
import { z } from "zod"
import type { Project } from "../../../conformance/src/RuntimeDriver.ts"
import { ScriptedProvider } from "../../../conformance/src/ScriptedProvider.ts"
import { attempt, history, ok, project, type Setup } from "../../../conformance/src/scenarios/harness.ts"
import { appendMessages } from "../../scripts/store-fixtures.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "../../src/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "../../src/execution/trigger.ts"
import { MessageStore } from "../../src/store/MessageStore.ts"
import { registryOf } from "../spindle-driver.ts"
import { inMemory } from "../store/contract-fixtures.ts"

const makeLayer = (
  setup: Setup & {
    readonly packages?: ReadonlyArray<{
      readonly packageId: string
      readonly entryAgents?: ReadonlyArray<string>
      readonly agents?: Project["agents"]
      readonly prompts?: Project["prompts"]
      readonly models?: Project["models"]
      readonly tools?: Project["tools"]
      readonly hooks?: Project["hooks"]
    }>
  },
  options: {
    readonly instanceEnv?: Readonly<Record<string, string>>
    readonly logs?: Array<string>
  } = {},
) => {
  const { packages, ...rest } = setup
  const proj = project(rest)
  return Layer.mergeAll(
    registryOf((packages ? { ...proj, packages } : proj) as Project),
    Layer.provideMerge(supervisorLayer(), inMemory),
    ConfigProvider.layer(ConfigProvider.fromEnvRecord(options.instanceEnv ?? {})),
    options.logs
      ? Logger.layer([Logger.make((entry) => options.logs?.push(Logger.formatSimple.log(entry)))])
      : Layer.empty,
  )
}

const storedMessages = (threadId: string) =>
  MessageStore.use((store) => store.getMessages(threadId, { order: "asc", includeSilent: true }))

describe("Prompt tools and requiredSchema (M2b-3)", () => {
  it.effect(
    "prompt.tools exposes prompt definitions with toolDescription, requiredSchema JSON Schema + .describe(), empty schema when omitted, and rejects duplicate offered names",
    () => {
      const analyzerProvider = new ScriptedProvider([{ text: "analysis complete" }])
      const plainProvider = new ScriptedProvider([{ text: "plain sub reply" }])
      const outerProvider = new ScriptedProvider([
        {
          toolCalls: [
            { id: "c_analyzer", name: "analyzer", arguments: { topic: "latency", limit: 2 } },
            { id: "c_plain", name: "plain_sub", arguments: {} },
          ],
        },
        { text: "outer complete" },
      ])

      const analyzerSchema = z.object({
        topic: z.string().describe("Subject to analyze"),
        limit: z.number().int().optional().describe("Maximum findings"),
      })

      const live = makeLayer({
        provider: outerProvider,
        models: [
          defineModel({ name: "analyzer_model", provider: analyzerProvider.factory, model: "analyzer-v1" }),
          defineModel({ name: "plain_model", provider: plainProvider.factory, model: "plain-v1" }),
        ],
        tools: {
          echo: defineTool({ description: "Echoes a string", execute: async () => ok("echoed") }),
        },
        prompt: {
          tools: ["analyzer", { name: "plain_sub", includeToolCalls: true }, "echo"],
        },
        prompts: [
          definePrompt({
            name: "analyzer",
            toolDescription: "Analyzes a topic in depth",
            model: "analyzer_model",
            prompt: "You analyze topics.",
            requiredSchema: analyzerSchema,
          }),
          definePrompt({
            name: "plain_sub",
            toolDescription: "Runs without an input schema",
            model: "plain_model",
            prompt: "You reply plainly.",
          }),
          definePrompt({
            name: "dup_outer",
            toolDescription: "Duplicate offered prompt tool",
            model: "scripted",
            prompt: "Duplicate.",
            tools: ["plain_sub", { name: "plain_sub" }],
          }),
        ],
        agents: [
          defineAgent({
            name: "dup_agent",
            sideA: { prompt: "dup_outer" },
            sideB: { human: true },
          }),
        ],
      })

      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const delivery = yield* sendMessage(thread.id, "start")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })

        const offered = outerProvider.requests[0]?.tools ?? []
        const analyzerTool = offered.find((t) => t.function.name === "analyzer")
        expect(analyzerTool).toBeDefined()
        expect(analyzerTool?.function.description).toBe("Analyzes a topic in depth")
        const analyzerParams = analyzerTool?.function.parameters as {
          type?: string
          $schema?: string
          required?: ReadonlyArray<string>
          properties?: Record<string, { type?: string; description?: string }>
        }
        expect(analyzerParams.$schema).toBeUndefined()
        expect(analyzerParams.type).toBe("object")
        expect(analyzerParams.required).toEqual(["topic"])
        expect(analyzerParams.properties?.topic).toMatchObject({ type: "string", description: "Subject to analyze" })
        expect(analyzerParams.properties?.limit).toMatchObject({ type: "integer", description: "Maximum findings" })

        const plainTool = offered.find((t) => t.function.name === "plain_sub")
        expect(plainTool).toEqual({
          type: "function",
          function: {
            name: "plain_sub",
            description: "Runs without an input schema",
            parameters: { type: "object", properties: {} },
          },
        })

        expect(analyzerProvider.requests).toHaveLength(1)
        expect(plainProvider.requests).toHaveLength(1)

        const stored = (yield* storedMessages(thread.id)).messages
        const analyzerResult = stored.find((m) => m.role === "tool" && m.tool_call_id === "c_analyzer")
        const plainResult = stored.find((m) => m.role === "tool" && m.tool_call_id === "c_plain")
        expect(analyzerResult).toMatchObject({
          tool_status: "success",
          depth: 0,
          parent_id: null,
          content: expect.stringContaining("analysis complete"),
        })
        expect(plainResult).toMatchObject({
          tool_status: "success",
          depth: 0,
          parent_id: null,
          content: expect.stringContaining("plain sub reply"),
        })

        const dupThread = yield* createThread("dup_agent")
        const dupDelivery = yield* sendMessage(dupThread.id, "go")
        expect(dupDelivery.outcome).toMatchObject({ status: "failed", reason: "fatal_error" })
        expect(dupDelivery.outcome?.error?.message).toContain("plain_sub")
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "requiredSchema validates inputs across model calls, invokeTool, and queueTool drain without calling the inner provider",
    () => {
      const subProvider = new ScriptedProvider([])
      const invokeResults: Array<ToolResult> = []
      const outerProvider = new ScriptedProvider([
        {
          chunks: [
            { type: "tool-call-start", id: "c_missing", name: "strict_sub" },
            { type: "tool-call-done", id: "c_missing", arguments: { query: "valid" } },
            { type: "tool-call-start", id: "c_type", name: "strict_sub" },
            { type: "tool-call-done", id: "c_type", arguments: { query: 123, count: 1 } },
            { type: "tool-call-start", id: "c_constraint", name: "strict_sub" },
            { type: "tool-call-done", id: "c_constraint", arguments: { query: "no", count: 1 } },
            { type: "tool-call-start", id: "c_bad_json", name: "strict_sub" },
            { type: "tool-call-delta", id: "c_bad_json", argumentsDelta: "[1, 2]" },
            { type: "tool-call-start", id: "c_driver", name: "driver" },
            { type: "tool-call-done", id: "c_driver", arguments: {} },
            {
              type: "finish",
              finishReason: "tool_calls",
              usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
            },
          ],
        },
        { text: "all invalid calls handled" },
      ])

      const tools = {
        driver: defineTool({
          description: "Invokes and queues strict_sub with invalid inputs",
          execute: async (state: ThreadState) => {
            invokeResults.push(await state.invokeTool("strict_sub", { query: "x", count: 0 }))
            state.queueTool("strict_sub", { query: "bad", count: -1 })
            return ok("driver done")
          },
        }),
      }

      const live = makeLayer({
        provider: outerProvider,
        models: [defineModel({ name: "strict_model", provider: subProvider.factory, model: "strict-v1" })],
        tools,
        prompt: { tools: ["strict_sub", "driver"] },
        prompts: [
          definePrompt({
            name: "strict_sub",
            toolDescription: "Requires valid query and positive count",
            model: "strict_model",
            prompt: "Strict prompt.",
            requiredSchema: z.object({
              query: z.string().min(3),
              count: z.number().int().positive(),
            }),
          }),
        ],
      })

      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const delivery = yield* sendMessage(thread.id, "validate")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect(subProvider.requests).toHaveLength(0)

        expect(invokeResults).toHaveLength(1)
        expect(invokeResults[0]).toMatchObject({ status: "error" })

        const stored = (yield* storedMessages(thread.id)).messages
        expect(stored.filter((m) => (m.depth ?? 0) > 0)).toHaveLength(0)

        for (const id of ["c_missing", "c_type", "c_constraint", "c_bad_json"]) {
          const row = stored.find((m) => m.role === "tool" && m.tool_call_id === id)
          expect(row, `expected error result for ${id}`).toMatchObject({ tool_status: "error", depth: 0 })
        }

        const queuedResult = stored.find((m) => m.role === "tool" && m.tool_call_id?.startsWith("queued-"))
        expect(queuedResult).toMatchObject({ name: "strict_sub", tool_status: "error", depth: 0 })
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "nested prompt ThreadState.arguments holds deep-frozen invocation arguments while { type: 'env' } interpolates validated output across includes, sanitizes BiDi/control chars, and refuses secret collisions or schemaless interpolation",
    () => {
      const observedArgs: Array<{
        readonly where: string
        readonly frozen: boolean
        readonly nestedFrozen: boolean
        readonly mutationThrew: boolean
        readonly value: Readonly<Record<string, unknown>>
      }> = []

      const captureArgs = (where: string, args: Record<string, unknown>) => {
        const nested = args.nested as { tags: Array<string> } | undefined
        let mutationThrew = false
        try {
          args.extra = "mutated"
        } catch {
          mutationThrew = true
        }
        observedArgs.push({
          where,
          frozen: Object.isFrozen(args),
          nestedFrozen: nested ? Object.isFrozen(nested) && Object.isFrozen(nested.tags) : false,
          mutationThrew,
          value: structuredClone(args),
        })
      }

      const subProvider = new ScriptedProvider([
        { toolCalls: [{ id: "inner_c1", name: "inspect_inner", arguments: {} }] },
        { text: "templated done" },
      ])
      const refusedProvider = new ScriptedProvider([])
      const outerProvider = new ScriptedProvider([
        {
          toolCalls: [
            {
              id: "c_good",
              name: "templated_sub",
              arguments: { query: "  hi\u202E\x07there\r\nline2  ", nested: { tags: ["a"] } },
            },
            { id: "c_no_schema", name: "schemaless_env_sub", arguments: { query: "ignored" } },
            { id: "c_secret_key", name: "secret_arg_sub", arguments: { API_KEY: "visible-attempt" } },
          ],
        },
        { text: "outer finished" },
      ])

      const subSchema = z.object({
        query: z
          .string()
          .trim()
          .min(1)
          .transform((value) => `[${value}]`),
        count: z.number().default(3),
        optionalNote: z.string().optional(),
      }) as unknown as ToolArgs

      const hooks = [
        defineHook({
          hook: "after_system_message",
          id: "capture_inner_hook_args",
          execute: async (state, system) => {
            if (observedArgs.every((entry) => entry.where !== "inner_hook")) captureArgs("inner_hook", state.arguments)
            return system
          },
        }),
      ]
      const tools = {
        inspect_inner: defineTool({
          description: "Inspects nested prompt arguments",
          execute: async (state: ThreadState) => {
            captureArgs("inner_tool", state.arguments)
            return ok("inspected")
          },
        }),
      }

      const live = makeLayer({
        provider: outerProvider,
        models: [
          defineModel({ name: "sub_model", provider: subProvider.factory, model: "sub-v1" }),
          defineModel({ name: "refused_model", provider: refusedProvider.factory, model: "refused-v1" }),
        ],
        hooks,
        tools,
        prompt: {
          requiredSchema: z.object({ customer: z.string() }),
          tools: ["templated_sub", "schemaless_env_sub", "secret_arg_sub"],
        },
        prompts: [
          definePrompt({
            name: "sub_fragment",
            toolDescription: "Included prompt fragment",
            model: "sub_model",
            prompt: [
              { type: "text", content: "inc=" },
              { type: "env", property: "query" },
            ],
          }),
          definePrompt({
            name: "templated_sub",
            toolDescription: "Interpolates validated invocation arguments",
            model: "sub_model",
            requiredSchema: subSchema,
            hooks: ["capture_inner_hook_args"],
            tools: ["inspect_inner"],
            prompt: [
              { type: "text", content: "q=" },
              { type: "env", property: "query" },
              { type: "text", content: " count=" },
              { type: "env", property: "count" },
              { type: "text", content: " opt=" },
              { type: "env", property: "optionalNote" },
              { type: "text", content: " " },
              { type: "include", prompt: "sub_fragment" },
            ],
          }),
          definePrompt({
            name: "schemaless_env_sub",
            toolDescription: "Interpolates without requiredSchema",
            model: "refused_model",
            prompt: [
              { type: "text", content: "q=" },
              { type: "env", property: "query" },
            ],
          }),
          definePrompt({
            name: "secret_arg_sub",
            toolDescription: "Collides argument key with secret variable",
            model: "refused_model",
            requiredSchema: z.object({ API_KEY: z.string() }),
            variables: [{ name: "API_KEY", type: "secret", required: false, description: "Secret key" }],
            prompt: [
              { type: "text", content: "key=" },
              { type: "env", property: "API_KEY" },
            ],
          }),
        ],
      })

      return Effect.gen(function* () {
        const thread = yield* createThread("assistant", { arguments: { customer: "outer-customer" } })
        const delivery = yield* sendMessage(thread.id, "go")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect(refusedProvider.requests).toHaveLength(0)

        expect(subProvider.requests[0]?.messages[0]).toEqual({
          role: "system",
          content: "q=[hithere\nline2] count=3 opt= inc=[hithere\nline2]",
        })

        expect(observedArgs).toEqual([
          {
            where: "inner_hook",
            frozen: true,
            nestedFrozen: true,
            mutationThrew: true,
            value: { query: "  hi\u202E\x07there\r\nline2  ", nested: { tags: ["a"] } },
          },
          {
            where: "inner_tool",
            frozen: true,
            nestedFrozen: true,
            mutationThrew: true,
            value: { query: "  hi\u202E\x07there\r\nline2  ", nested: { tags: ["a"] } },
          },
        ])

        const stored = (yield* storedMessages(thread.id)).messages
        expect(stored.find((m) => m.tool_call_id === "c_good")?.tool_status).toBe("success")
        expect(stored.find((m) => m.tool_call_id === "c_no_schema")?.tool_status).toBe("error")
        expect(stored.find((m) => m.tool_call_id === "c_secret_key")?.tool_status).toBe("error")
      }).pipe(Effect.provide(live))
    },
  )

  it.effect("direct invokeTool and chained function-tool invokeTool reach prompt tools and enforce uses", () => {
    const hiddenSubProvider = new ScriptedProvider([{ text: "direct-sub-ok" }, { text: "chained-sub-ok" }])
    const packSubProvider = new ScriptedProvider([{ text: "packed-sub-ok" }])
    const outerProvider = new ScriptedProvider([
      {
        toolCalls: [
          { id: "c_direct", name: "direct_caller", arguments: {} },
          { id: "c_chain", name: "chain_a", arguments: {} },
          { id: "c_empty_uses", name: "blocked_empty", arguments: {} },
          { id: "c_other_uses", name: "blocked_other", arguments: {} },
        ],
      },
      { text: "outer done" },
    ])
    const packOuterProvider = new ScriptedProvider([
      { toolCalls: [{ id: "c_pack_call", name: "pack_caller", arguments: {} }] },
      { text: "pack outer done" },
    ])

    const outcomes: Record<string, ToolResult> = {}
    const tools = {
      direct_caller: defineTool({
        description: "Calls hidden_sub with omitted uses",
        execute: async (state: ThreadState) => {
          await state.injectMessage({ role: "user", content: "injected before invocation" })
          outcomes.direct = await state.invokeTool("hidden_sub", { task: "direct" })
          return ok(outcomes.direct.status === "success" ? (outcomes.direct.result ?? "") : "")
        },
      }),
      chain_a: defineTool({
        description: "First hop in function-tool chain",
        uses: ["chain_b"],
        execute: async (state: ThreadState) => state.invokeTool("chain_b", {}),
      }),
      chain_b: defineTool({
        description: "Second hop invoking prompt listed in uses",
        uses: ["hidden_sub"],
        execute: async (state: ThreadState) => {
          outcomes.chained = await state.invokeTool("hidden_sub", { task: "chained" })
          return outcomes.chained
        },
      }),
      blocked_empty: defineTool({
        description: "Empty uses blocks prompt tool",
        uses: [],
        execute: async (state: ThreadState) => {
          outcomes.blockedEmpty = await state.invokeTool("hidden_sub", { task: "nope" })
          return ok("checked empty")
        },
      }),
      blocked_other: defineTool({
        description: "Unlisted prompt tool blocked by uses",
        uses: ["chain_b"],
        execute: async (state: ThreadState) => {
          outcomes.blockedOther = await state.invokeTool("hidden_sub", { task: "nope" })
          return ok("checked other")
        },
      }),
    }

    const live = makeLayer({
      provider: outerProvider,
      models: [defineModel({ name: "hidden_model", provider: hiddenSubProvider.factory, model: "hidden-v1" })],
      tools,
      prompt: {
        tools: ["direct_caller", "chain_a", "blocked_empty", "blocked_other"],
      },
      prompts: [
        definePrompt({
          name: "hidden_sub",
          toolDescription: "Not in outer prompt.tools, invoked via invokeTool",
          model: "hidden_model",
          prompt: "Hidden sub prompt.",
          includeChat: true,
          includePastTools: true,
          requiredSchema: z.object({ task: z.string() }),
        }),
      ],
      packages: [
        {
          packageId: "pack_sub",
          entryAgents: ["entry"],
          models: [
            defineModel({ name: "pack_outer_model", provider: packOuterProvider.factory, model: "pack-outer-v1" }),
            defineModel({ name: "pack_worker_model", provider: packSubProvider.factory, model: "pack-worker-v1" }),
          ],
          prompts: [
            definePrompt({
              name: "pack_main",
              toolDescription: "Packed outer prompt",
              model: "pack_outer_model",
              prompt: "Pack main.",
              tools: ["pack_caller"],
            }),
            definePrompt({
              name: "pack_worker",
              toolDescription: "Packed sub prompt",
              model: "pack_worker_model",
              prompt: "Pack worker.",
            }),
          ],
          tools: {
            pack_caller: defineTool({
              description: "Invokes packed prompt by qualified name",
              uses: ["pack_sub/pack_worker"],
              execute: async (state: ThreadState) => {
                outcomes.packed = await state.invokeTool("pack_sub/pack_worker", {})
                return outcomes.packed
              },
            }),
          },
          agents: [
            defineAgent({
              name: "entry",
              sideA: { prompt: "pack_main" },
              sideB: { human: true },
            }),
          ],
        },
      ],
    })

    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const delivery = yield* sendMessage(thread.id, "go")
      expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
      expect(hiddenSubProvider.requests).toHaveLength(2)
      for (const request of hiddenSubProvider.requests) {
        expect(request.messages.map(({ role, content }) => [role, content])).toEqual([
          ["system", "Hidden sub prompt."],
          ["user", "go"],
          ["user", "injected before invocation"],
        ])
      }

      expect(outcomes.direct).toMatchObject({ status: "success", result: expect.stringContaining("direct-sub-ok") })
      expect(outcomes.chained).toMatchObject({ status: "success", result: expect.stringContaining("chained-sub-ok") })
      expect(outcomes.blockedEmpty).toMatchObject({ status: "error" })
      expect(outcomes.blockedOther).toMatchObject({ status: "error" })

      const stored = (yield* storedMessages(thread.id)).messages
      const outerCaller = stored.find((m) => m.role === "assistant" && m.tool_calls !== null)
      expect(outerCaller).toBeDefined()
      const nested = stored.filter((m) => m.depth === 1)
      expect(nested.length).toBeGreaterThanOrEqual(2)
      for (const row of nested) expect(row.parent_id).toBe(outerCaller?.id)

      const packThread = yield* createThread("pack_sub/entry")
      const packDelivery = yield* sendMessage(packThread.id, "run pack")
      expect(packDelivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
      expect(packSubProvider.requests).toHaveLength(1)
      expect(outcomes.packed).toMatchObject({ status: "success", result: expect.stringContaining("packed-sub-ok") })
    }).pipe(Effect.provide(live))
  })

  it.effect(
    "queueTool targets prompt tools from tools (enforcing uses and SecretInArguments), hooks, and at-rest handles with synthetic caller parentage",
    () => {
      const queuedSecret = "queued-prompt-secret-9988"
      const subProvider = new ScriptedProvider([
        { text: "sub-from-rest" },
        { text: "sub-from-tool" },
        { text: "sub-from-hook" },
      ])
      const outerProvider = new ScriptedProvider([
        { text: "after rest queue" },
        { toolCalls: [{ id: "c_q", name: "queuer", arguments: {} }] },
        { text: "after tool and hook queue" },
      ])

      const errors: Record<string, string> = {}
      let hookQueued = false
      const hooks = [
        defineHook({
          hook: "filter_messages",
          id: "queue_sub_from_hook",
          execute: async (state, messages) => {
            if (!hookQueued && messages.some((m) => m.content === "trigger tool")) {
              hookQueued = true
              state.queueTool("queued_sub", { topic: "from-hook" })
            }
            return messages
          },
        }),
      ]
      const tools = {
        queuer: defineTool({
          description: "Queues prompt tool and tests uses/secret refusal",
          uses: ["queued_sub", "denied_queuer"],
          execute: async (state: ThreadState) => {
            await state.instanceEnv?.("Q_SECRET")
            errors.secret = await attempt(() => state.queueTool("queued_sub", { topic: queuedSecret }))
            errors.denied = (await state.invokeTool("denied_queuer", {})).status
            state.queueTool("queued_sub", { topic: "from-tool" })
            return ok("queued")
          },
        }),
        denied_queuer: defineTool({
          description: "Excludes queued_sub from uses",
          uses: [],
          execute: async (state: ThreadState) => {
            errors.usesRefused = await attempt(() => state.queueTool("queued_sub", { topic: "blocked" }))
            return ok("checked")
          },
        }),
      }

      const live = makeLayer(
        {
          provider: outerProvider,
          models: [defineModel({ name: "queued_model", provider: subProvider.factory, model: "queued-v1" })],
          tools,
          hooks,
          prompt: {
            tools: ["queuer", { name: "queued_sub", initUserMessageProperty: "topic" }],
            hooks: ["queue_sub_from_hook"],
          },
          prompts: [
            definePrompt({
              name: "queued_sub",
              toolDescription: "Prompt invoked via queueTool",
              model: "queued_model",
              prompt: "Queued sub prompt.",
              requiredSchema: z.object({ topic: z.string() }),
            }),
          ],
        },
        { instanceEnv: { Q_SECRET: queuedSecret } },
      )

      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const rest = yield* stateAtRest(thread.id)
        rest.queueTool("queued_sub", { topic: "from-rest" })
        const supervisor = yield* ThreadSupervisor
        yield* supervisor.settled(thread.id)

        const storedAfterRest = (yield* storedMessages(thread.id)).messages
        const restSyntheticCaller = storedAfterRest.find((m) => m.metadata?.queued === true && m.tool_calls !== null)
        expect(restSyntheticCaller).toBeDefined()
        const restNested = storedAfterRest.filter((m) => m.depth === 1)
        expect(restNested.length).toBeGreaterThanOrEqual(2)
        for (const row of restNested) expect(row.parent_id).toBe(restSyntheticCaller?.id)
        const restToolResult = storedAfterRest.find(
          (m) => m.role === "tool" && m.tool_call_id?.startsWith("queued-") && m.depth === 0,
        )
        expect(restToolResult).toMatchObject({
          tool_status: "success",
          content: expect.stringContaining("sub-from-rest"),
        })

        const delivery = yield* sendMessage(thread.id, "trigger tool")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })

        expect(errors.secret).toBe("SecretInArguments")
        expect(errors.usesRefused).toBe("QueueRefused")
        expect(subProvider.requests).toHaveLength(3)

        const storedAll = (yield* storedMessages(thread.id)).messages
        const queuedCallers = storedAll.filter((m) => m.metadata?.queued === true && m.tool_calls !== null)
        expect(queuedCallers).toHaveLength(3)
        for (const caller of queuedCallers) {
          const children = storedAll.filter((m) => m.parent_id === caller.id && m.depth === 1)
          expect(children.length).toBeGreaterThanOrEqual(2)
        }
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "durable parentage uses renamed final caller ID, tracks multi-level depth and promptPath, enforces maxDepth, blocks open-caller deletion, locks nested parent_id/depth against hook tampering, and preserves nested messages after post-completion caller deletion",
    () => {
      const promptPaths: Array<readonly [string, ReadonlyArray<string>]> = []
      const deleteWhileOpen: Array<string> = []
      const tamperInjectOutcomes: Array<string> = []
      const logs: Array<string> = []

      const levelOneProvider = new ScriptedProvider([
        {
          toolCalls: [
            { id: "l1_probe", name: "probe_l1", arguments: {} },
            { id: "l1_sub", name: "level_two", arguments: { note: "deep-note" } },
          ],
        },
        { text: "level-one-final" },
      ])
      const levelTwoProvider = new ScriptedProvider([
        { toolCalls: [{ id: "l2_probe", name: "probe_l2", arguments: {} }] },
        { text: "level-two-final" },
      ])
      const outerProvider = new ScriptedProvider([
        { toolCalls: [{ id: "outer_sub", name: "level_one", arguments: { note: "mid-note" } }] },
        { text: "outer-final" },
      ])

      const hooks = [
        defineHook({
          hook: "before_create_message",
          id: "rename_outer_and_tamper_nested",
          execute: async (_state, message) => {
            if (message.depth === 0 && message.role === "assistant" && message.tool_calls !== null) {
              return { ...message, id: "custom-outer-caller-id" }
            }
            if (message.depth === 1 && message.content === "level-one-final") {
              return { ...message, parent_id: "forged-parent", depth: 0 }
            }
            if (message.content === "tamper-nested-inject") {
              return { ...message, parent_id: null, depth: 0 }
            }
            return message
          },
        }),
        defineHook({
          hook: "after_system_message",
          id: "record_path",
          execute: async (state, system) => {
            promptPaths.push([system.slice(0, 8), [...(state.execution?.promptPath ?? [])]])
            return system
          },
        }),
      ]
      const tools = {
        probe_l1: defineTool({
          description: "Checks promptPath, open-caller delete, and nested inject tampering",
          execute: async (state: ThreadState) => {
            promptPaths.push(["tool_l1", [...(state.execution?.promptPath ?? [])]])
            deleteWhileOpen.push(await attempt(() => state.deleteMessage("custom-outer-caller-id")))
            tamperInjectOutcomes.push(
              await attempt(() => state.injectMessage({ role: "user", content: "tamper-nested-inject" })),
            )
            await state.injectMessage({ role: "user", content: "valid-nested-inject" })
            return ok("l1-probed")
          },
        }),
        probe_l2: defineTool({
          description: "Checks level-2 promptPath",
          execute: async (state: ThreadState) => {
            promptPaths.push(["tool_l2", [...(state.execution?.promptPath ?? [])]])
            return ok("l2-probed")
          },
        }),
      }

      const live = makeLayer(
        {
          provider: outerProvider,
          models: [
            defineModel({ name: "l1_model", provider: levelOneProvider.factory, model: "l1-v1" }),
            defineModel({ name: "l2_model", provider: levelTwoProvider.factory, model: "l2-v1" }),
          ],
          hooks,
          tools,
          agent: { hooks: ["rename_outer_and_tamper_nested", "record_path"] },
          prompt: {
            prompt: "OUTER_P0",
            tools: [{ name: "level_one", initUserMessageProperty: "note" }],
          },
          prompts: [
            definePrompt({
              name: "level_one",
              toolDescription: "Level 1 sub-prompt",
              model: "l1_model",
              prompt: "LEVEL_P1",
              requiredSchema: z.object({ note: z.string() }),
              tools: ["probe_l1", { name: "level_two", initUserMessageProperty: "note" }],
            }),
            definePrompt({
              name: "level_two",
              toolDescription: "Level 2 sub-prompt",
              model: "l2_model",
              prompt: "LEVEL_P2",
              requiredSchema: z.object({ note: z.string() }),
              tools: ["probe_l2"],
            }),
          ],
        },
        { logs },
      )

      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const delivery = yield* sendMessage(thread.id, "begin")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })

        expect(promptPaths).toEqual([
          ["OUTER_P0", ["assistant"]],
          ["LEVEL_P1", ["assistant", "level_one"]],
          ["tool_l1", ["assistant", "level_one"]],
          ["LEVEL_P2", ["assistant", "level_one", "level_two"]],
          ["tool_l2", ["assistant", "level_one", "level_two"]],
          ["LEVEL_P2", ["assistant", "level_one", "level_two"]],
          ["LEVEL_P1", ["assistant", "level_one"]],
          ["OUTER_P0", ["assistant"]],
        ])

        expect(deleteWhileOpen).toEqual(["CallerHasOpenCalls"])
        expect(tamperInjectOutcomes).toEqual(["HookFailed"])

        const all = (yield* storedMessages(thread.id)).messages
        const outerCaller = all.find((m) => m.id === "custom-outer-caller-id")
        expect(outerCaller).toMatchObject({ parent_id: null, depth: 0 })

        const depth1 = all.filter((m) => m.depth === 1)
        const depth2 = all.filter((m) => m.depth === 2)
        expect(depth1.length).toBeGreaterThanOrEqual(4)
        expect(depth2.length).toBeGreaterThanOrEqual(3)

        for (const row of depth1) expect(row.parent_id).toBe("custom-outer-caller-id")
        const l1Caller = depth1.find((m) => m.role === "assistant" && m.tool_calls !== null)
        expect(l1Caller).toBeDefined()
        for (const row of depth2) expect(row.parent_id).toBe(l1Caller?.id)

        expect(all.some((m) => m.content === "tamper-nested-inject")).toBe(false)
        expect(all.find((m) => m.content === "valid-nested-inject")).toMatchObject({
          parent_id: "custom-outer-caller-id",
          depth: 1,
        })
        const l1Final = depth1.find((m) => m.content === "level-one-final")
        expect(l1Final).toMatchObject({ parent_id: "custom-outer-caller-id", depth: 1 })
        expect(logs.some((line) => line.includes("rename_outer_and_tamper_nested"))).toBe(true)

        const store = yield* MessageStore
        const topOnly = (yield* store.getMessages(thread.id, { order: "asc", includeSilent: true, maxDepth: 0 }))
          .messages
        const throughDepth1 = (yield* store.getMessages(thread.id, { order: "asc", includeSilent: true, maxDepth: 1 }))
          .messages
        expect(topOnly.every((m) => (m.depth ?? 0) === 0)).toBe(true)
        expect(throughDepth1.every((m) => (m.depth ?? 0) <= 1)).toBe(true)
        expect(throughDepth1.length).toBeGreaterThan(topOnly.length)
        expect(all.length).toBeGreaterThan(throughDepth1.length)

        const rest = yield* stateAtRest(thread.id)
        expect(yield* Effect.promise(() => rest.deleteMessage("custom-outer-caller-id"))).toBe(true)
        const remaining = (yield* storedMessages(thread.id)).messages
        expect(remaining.some((m) => m.id === "custom-outer-caller-id")).toBe(false)
        expect(remaining.some((m) => m.role === "tool" && m.tool_call_id === "outer_sub")).toBe(false)
        expect(remaining.filter((m) => m.depth === 1)).toHaveLength(depth1.length)
        expect(remaining.filter((m) => m.depth === 2)).toHaveLength(depth2.length)
      }).pipe(Effect.provide(live))
    },
  )

  it.effect("nested isolation, includeChat scoping, prompt-local hooks, and shared execution context", () => {
    const hookTrace: Array<string> = []
    const contextReads: Array<unknown> = []

    const isolatedProvider = new ScriptedProvider([
      { toolCalls: [{ id: "iso_c1", name: "ctx_tool", arguments: {} }] },
      { text: "isolated-secret-work" },
    ])
    const chatAwareProvider = new ScriptedProvider([{ text: "chat-aware-work" }])
    const outerProvider = new ScriptedProvider([
      {
        toolCalls: [
          { id: "c_iso", name: "isolated_sub", arguments: { task: "isolated-task" } },
          { id: "c_chat", name: "chat_aware_sub", arguments: { task: "chat-aware-task" } },
        ],
      },
      { text: "turn-2-reply" },
      { text: "turn-3-reply" },
    ])

    const hooks = [
      defineHook({
        hook: "after_system_message",
        id: "outer_only_hook",
        execute: async (state, system) => {
          hookTrace.push(`outer:${system.slice(0, 5)}`)
          if (state.context.outerSeen === undefined) state.context.outerSeen = "from-outer"
          contextReads.push(["outer", state.context.innerWrote ?? null])
          return system
        },
      }),
      defineHook({
        hook: "after_system_message",
        id: "inner_only_hook",
        execute: async (state, system) => {
          hookTrace.push(`inner:${system.slice(0, 5)}`)
          contextReads.push(["inner_hook", state.context.outerSeen ?? null])
          return system
        },
      }),
    ]
    const tools = {
      ctx_tool: defineTool({
        description: "Reads and mutates shared execution context",
        execute: async (state: ThreadState) => {
          contextReads.push(["inner_tool", state.context.outerSeen ?? null])
          state.context.innerWrote = "from-inner"
          return ok("ctx-updated")
        },
      }),
    }

    const live = makeLayer({
      provider: outerProvider,
      models: [
        defineModel({ name: "iso_model", provider: isolatedProvider.factory, model: "iso-v1" }),
        defineModel({ name: "chat_model", provider: chatAwareProvider.factory, model: "chat-v1" }),
      ],
      hooks,
      tools,
      prompt: {
        prompt: "OUTER",
        includeChat: true,
        includePastTools: true,
        hooks: ["outer_only_hook"],
        tools: [
          { name: "isolated_sub", initUserMessageProperty: "task" },
          { name: "chat_aware_sub", initUserMessageProperty: "task" },
        ],
      },
      prompts: [
        definePrompt({
          name: "isolated_sub",
          toolDescription: "Runs without outer chat history",
          model: "iso_model",
          prompt: "ISOLA",
          includeChat: false,
          hooks: ["inner_only_hook"],
          tools: ["ctx_tool"],
          requiredSchema: z.object({ task: z.string() }),
        }),
        definePrompt({
          name: "chat_aware_sub",
          toolDescription: "Runs with outer chat history",
          model: "chat_model",
          prompt: "CHATA",
          includeChat: true,
          requiredSchema: z.object({ task: z.string() }),
        }),
      ],
    })

    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      yield* appendMessages(thread.id, [
        { role: "user", content: "turn-1-user" },
        { role: "assistant", content: "turn-1-assistant" },
      ])

      const delivery2 = yield* sendMessage(thread.id, "turn-2-user")
      expect(delivery2.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })

      const isoHistory = history(isolatedProvider.requests[0])
      expect(JSON.stringify(isoHistory)).toContain("isolated-task")
      expect(JSON.stringify(isoHistory)).not.toContain("turn-1-user")
      expect(JSON.stringify(isoHistory)).not.toContain("turn-1-assistant")
      expect(JSON.stringify(isoHistory)).not.toContain("turn-2-user")

      const chatHistory = history(chatAwareProvider.requests[0])
      expect(JSON.stringify(chatHistory)).toContain("turn-1-user")
      expect(JSON.stringify(chatHistory)).toContain("turn-1-assistant")
      expect(JSON.stringify(chatHistory)).toContain("turn-2-user")
      expect(JSON.stringify(chatHistory)).toContain("chat-aware-task")
      expect(JSON.stringify(chatHistory)).not.toContain("isolated-task")
      expect(JSON.stringify(chatHistory)).not.toContain("ctx-updated")

      const outerStep2History = history(outerProvider.requests[1])
      expect(outerStep2History.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "tool", "tool"])
      expect(outerStep2History.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
        "turn-1-user",
        "turn-2-user",
      ])
      expect(outerStep2History[3]).toMatchObject({
        toolCalls: [
          { id: "c_iso", name: "isolated_sub", arguments: { task: "isolated-task" } },
          { id: "c_chat", name: "chat_aware_sub", arguments: { task: "chat-aware-task" } },
        ],
      })

      expect(hookTrace.filter((entry) => entry.startsWith("outer:ISOLA"))).toHaveLength(0)
      expect(hookTrace.filter((entry) => entry.startsWith("inner:OUTER"))).toHaveLength(0)
      expect(hookTrace).toContain("inner:ISOLA")
      expect(contextReads).toEqual([
        ["outer", null],
        ["inner_hook", "from-outer"],
        ["inner_tool", "from-outer"],
        ["inner_hook", "from-outer"],
        ["outer", "from-inner"],
      ])

      const delivery3 = yield* sendMessage(thread.id, "turn-3-user")
      expect(delivery3.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
      expect(contextReads.at(-1)).toEqual(["outer", null])
    }).pipe(Effect.provide(live))
  })

  it.effect(
    "SubpromptConfig serialization options (includeTextResponse, includeToolCalls, includeErrors) control the single serialized result string and do not affect regular function tools",
    () => {
      const makeSubProvider = () =>
        new ScriptedProvider([
          {
            toolCalls: [
              { id: "sub_ok", name: "good_tool", arguments: {} },
              { id: "sub_err", name: "bad_tool", arguments: {} },
            ],
          },
          { text: "FINAL-SUB-TEXT" },
        ])

      const configs: ReadonlyArray<{
        readonly name: string
        readonly config: string | SubpromptConfig
      }> = [
        { name: "sub_default", config: "sub_default" },
        { name: "sub_no_text", config: { name: "sub_no_text", includeTextResponse: false } },
        { name: "sub_no_tools", config: { name: "sub_no_tools", includeToolCalls: false } },
        { name: "sub_no_errors", config: { name: "sub_no_errors", includeErrors: false } },
        {
          name: "sub_none",
          config: { name: "sub_none", includeTextResponse: false, includeToolCalls: false, includeErrors: false },
        },
      ]

      const outerProvider = new ScriptedProvider([
        {
          toolCalls: [
            ...configs.map(({ name }) => ({ id: `call_${name}`, name, arguments: {} })),
            { id: "call_plain_fn", name: "plain_fn", arguments: {} },
          ],
        },
        { text: "done" },
      ])

      const tools = {
        good_tool: defineTool({ description: "Succeeds", execute: async () => ok("GOOD-TOOL-OUTPUT") }),
        bad_tool: defineTool({
          description: "Fails",
          execute: async () => ({ status: "error" as const, error: "BAD-TOOL-FAILURE" }),
        }),
        plain_fn: defineTool({ description: "Regular function tool", execute: async () => ok("PLAIN-FN-OUTPUT") }),
      }

      const live = makeLayer({
        provider: outerProvider,
        models: configs.map(({ name }) =>
          defineModel({ name: `${name}_model`, provider: makeSubProvider().factory, model: `${name}-v1` }),
        ),
        tools,
        prompt: {
          tools: [
            ...configs.map((entry) => entry.config),
            {
              name: "plain_fn",
              includeTextResponse: false,
              includeToolCalls: false,
              includeErrors: false,
            } as SubpromptConfig,
          ],
        },
        prompts: configs.map(({ name }) =>
          definePrompt({
            name,
            toolDescription: `Sub prompt ${name}`,
            model: `${name}_model`,
            prompt: "Run tools and reply.",
            tools: ["good_tool", "bad_tool"],
          }),
        ),
      })

      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const delivery = yield* sendMessage(thread.id, "serialize")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })

        const stored = (yield* storedMessages(thread.id)).messages
        const contentOf = (callId: string) => {
          const row = stored.find((m) => m.role === "tool" && m.tool_call_id === callId)
          expect(row, `missing tool result for ${callId}`).toBeDefined()
          expect(row?.tool_status).toBe("success")
          return row?.content ?? ""
        }

        const def = contentOf("call_sub_default")
        expect(def).toContain("FINAL-SUB-TEXT")
        expect(def).toContain('"id":"sub_ok"')
        expect(def).toContain("GOOD-TOOL-OUTPUT")
        expect(def).toContain("BAD-TOOL-FAILURE")

        const noText = contentOf("call_sub_no_text")
        expect(noText).not.toContain("FINAL-SUB-TEXT")
        expect(noText).toContain("GOOD-TOOL-OUTPUT")
        expect(noText).toContain("BAD-TOOL-FAILURE")

        const noTools = contentOf("call_sub_no_tools")
        expect(noTools).not.toContain('"id":"sub_ok"')
        expect(noTools).toContain("FINAL-SUB-TEXT")
        expect(noTools).not.toContain("GOOD-TOOL-OUTPUT")

        const noErrors = contentOf("call_sub_no_errors")
        expect(noErrors).toContain("FINAL-SUB-TEXT")
        expect(noErrors).toContain("GOOD-TOOL-OUTPUT")
        expect(noErrors).not.toContain("BAD-TOOL-FAILURE")

        const none = contentOf("call_sub_none")
        expect(none).not.toContain("FINAL-SUB-TEXT")
        expect(none).not.toContain("GOOD-TOOL-OUTPUT")
        expect(none).not.toContain("BAD-TOOL-FAILURE")

        expect(contentOf("call_plain_fn")).toBe("PLAIN-FN-OUTPUT")
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "SubpromptConfig initUserMessageProperty and initAttachmentsProperty support single path and array of paths, reusing existing AttachmentRef metadata or synthesizing a path reference",
    () => {
      const existingRef: AttachmentRef = {
        type: "file",
        id: "existing-img-1",
        path: "/attachments/photo.jpg",
        name: "photo.jpg",
        mimeType: "image/jpeg",
        size: 2048,
        width: 640,
        height: 480,
        description: "Existing photo",
      }

      const singleExistingProvider = new ScriptedProvider([{ text: "saw existing" }])
      const multiProvider = new ScriptedProvider([{ text: "saw multi" }])
      const singleSynthProvider = new ScriptedProvider([{ text: "saw synth" }])
      const outerProvider = new ScriptedProvider([
        {
          toolCalls: [
            {
              id: "c_single_existing",
              name: "single_existing_sub",
              arguments: { instruction: "Inspect photo", image: "/attachments/photo.jpg" },
            },
            {
              id: "c_multi",
              name: "multi_att_sub",
              arguments: {
                files: ["/attachments/photo.jpg", "/attachments/fresh-report.pdf", "/attachments/only-new.txt", ""],
              },
            },
            {
              id: "c_single_synth",
              name: "single_synth_sub",
              arguments: { doc: "/attachments/only-new.txt" },
            },
          ],
        },
        { text: "attachments done" },
      ])

      const live = makeLayer({
        provider: outerProvider,
        hooks: [
          defineHook({
            id: "describe_private",
            hook: "before_create_message",
            execute: async (_state, message) =>
              message.attachments
                ? {
                    ...message,
                    attachments: message.attachments.map((ref) =>
                      ref.path === "/attachments/only-new.txt" ? { ...ref, description: "sibling only" } : ref,
                    ),
                  }
                : message,
          }),
        ],
        models: [
          defineModel({ name: "se_model", provider: singleExistingProvider.factory, model: "se-v1" }),
          defineModel({ name: "ma_model", provider: multiProvider.factory, model: "ma-v1" }),
          defineModel({ name: "ss_model", provider: singleSynthProvider.factory, model: "ss-v1" }),
        ],
        prompt: {
          tools: [
            {
              name: "single_existing_sub",
              initUserMessageProperty: "instruction",
              initAttachmentsProperty: "image",
            },
            {
              name: "multi_att_sub",
              initAttachmentsProperty: "files",
            },
            {
              name: "single_synth_sub",
              initAttachmentsProperty: "doc",
            },
          ],
        },
        prompts: [
          definePrompt({
            name: "single_existing_sub",
            toolDescription: "Single existing attachment with init user message",
            model: "se_model",
            prompt: "Inspect single existing.",
            requiredSchema: z.object({ instruction: z.string(), image: z.string() }),
          }),
          definePrompt({
            name: "multi_att_sub",
            toolDescription: "Array of attachments without init user message",
            model: "ma_model",
            prompt: "Inspect multiple.",
            hooks: ["describe_private"],
            requiredSchema: z.object({ files: z.array(z.string()) }),
          }),
          definePrompt({
            name: "single_synth_sub",
            toolDescription: "Single synthesized attachment path",
            model: "ss_model",
            prompt: "Inspect synthesized.",
            requiredSchema: z.object({ doc: z.string() }),
          }),
        ],
      })

      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        yield* appendMessages(thread.id, [{ role: "user", content: "uploaded earlier", attachments: [existingRef] }])
        const delivery = yield* sendMessage(thread.id, "inspect")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })

        const seReqUser = history(singleExistingProvider.requests[0]).find((m) => m.role === "user")
        expect(typeof seReqUser?.content === "string" ? seReqUser.content : "").toContain("Inspect photo")
        expect(typeof seReqUser?.content === "string" ? seReqUser.content : "").toContain(
          "[Attachment photo.jpg (image/jpeg, 640x480) at /attachments/photo.jpg: Existing photo]",
        )

        const maReqUser = history(multiProvider.requests[0]).find((m) => m.role === "user")
        const maText = typeof maReqUser?.content === "string" ? maReqUser.content : ""
        expect(maText).toContain("/attachments/photo.jpg")
        expect(maText).toContain("/attachments/fresh-report.pdf")

        const ssReqUser = history(singleSynthProvider.requests[0]).find((m) => m.role === "user")
        const ssText = typeof ssReqUser?.content === "string" ? ssReqUser.content : ""
        expect(ssText).toContain("/attachments/only-new.txt")

        const stored = (yield* storedMessages(thread.id)).messages
        const outerCaller = stored.find((m) => m.role === "assistant" && m.tool_calls !== null)
        const initUsers = stored.filter(
          (m) => m.depth === 1 && m.parent_id === outerCaller?.id && m.role === "user" && m.attachments !== null,
        )
        expect(initUsers).toHaveLength(3)

        const seInit = initUsers.find((m) => m.content === "Inspect photo")
        expect(seInit?.attachments).toEqual([existingRef])

        const multiInit = initUsers.find((m) => (m.attachments?.length ?? 0) === 3)
        expect(multiInit?.attachments?.[0]).toEqual(existingRef)
        expect(multiInit?.attachments?.[1]).toMatchObject({ path: "/attachments/fresh-report.pdf" })

        expect(multiInit?.attachments?.[2]?.description).toBe("sibling only")
        const synthInit = initUsers.find((m) => m.attachments?.[0]?.path === "/attachments/only-new.txt")
        expect(synthInit?.attachments?.[0]?.description).toBeUndefined()
        expect(synthInit?.attachments?.[0]).toMatchObject({ path: "/attachments/only-new.txt" })
      }).pipe(Effect.provide(live))
    },
  )
})
