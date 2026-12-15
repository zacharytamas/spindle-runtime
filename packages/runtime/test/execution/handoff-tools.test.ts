/* oxlint-disable vitest/max-expects -- Each test here asserts several facets of one run that a spec rule groups together. */
import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineHook, defineModel, definePrompt, defineTool } from "@standardagents/spec"
import type { AttachmentRef, ThreadState, ToolArgs } from "@standardagents/spec"
import { Effect, Fiber, FileSystem, Layer, Path } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { TestClock } from "effect/testing"
import { z } from "zod"
import trap from "#conformance/fixtures/invalid/throwing-getter/agents/tools/trap.ts"
import { attempt, callsOf, gate, history, holding, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { PlatformLive } from "#platform"
import { redactor } from "#runtime/execution/redact.ts"
import { observedMessage } from "#runtime/execution/response.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { notRun } from "#runtime/execution/tools.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { anthropic } from "#runtime/providers/anthropic.ts"
import { openaiCompatible } from "#runtime/providers/openai-compatible.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { appendMessages } from "#runtime/scripts/store-fixtures.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import type { ExtendedSetup } from "#runtime/test/spindle-driver.ts"
import { inMemory, storedMessages } from "#runtime/test/store/contract-fixtures.ts"

describe("Agent handoff tools (M2b-4)", () => {
  const target = defineAgent({
    name: "target",
    exposeAsTool: true,
    toolDescription: "Transfer",
    sideA: { prompt: "worker" },
    sideB: { human: true },
  })
  const worker = definePrompt({ name: "worker", model: "scripted", prompt: "Work.", toolDescription: "Work" })

  for (const supportsJsonMode of [true, false]) {
    it.effect(`a scripted handoff skips provider credentials but checks supportsJsonMode=${supportsJsonMode}`, () => {
      const provider = new ScriptedProvider([
        { toolCalls: [{ id: "transfer", name: "target", arguments: {} }] },
        { text: "{}" },
      ])
      const model = defineModel({
        name: "other",
        model: "claude-test",
        provider: anthropic,
        capabilities: { supportsJsonMode },
      })
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        yield* sendMessage(id, "transfer", { provider, responseFormat: { type: "json" }, retries: 0 })
        expect((yield* (yield* ThreadStore).getThread(id)).agentId).toBe(supportsJsonMode ? "target" : "assistant")
        const { messages } = yield* storedMessages(id)
        expect(messages.find((m) => m.tool_call_id === "transfer")?.tool_status).toBe(
          supportsJsonMode ? "success" : "error",
        )
        expect(messages.at(-1)?.content).toBe("{}")
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            model: { capabilities: { supportsJsonMode: true } },
            agents: [target],
            prompt: { tools: ["target"] },
            prompts: [{ ...worker, model: "other" }],
            models: [model],
          }),
        ),
      )
    })
  }

  for (const [fallback, problem] of [
    ["compatible", undefined],
    ["incompatible", "does not support JSON mode"],
    ["absent", "TEAM_KEY"],
    ["tool-less", "no tools"],
    ["limited to a hidden child", "no tools"],
    ["missing a named tool", "lists tool web_search"],
  ] as const) {
    it.effect(`checks a missing routed key before handoff when the fallback is ${fallback}`, () => {
      const provider = new ScriptedProvider([
        { toolCalls: [{ id: "transfer", name: "target", arguments: {} }] },
        { text: "{}" },
      ])
      const reply = '{"from":"backup"}'
      const backup = new ScriptedProvider([{ text: reply }])
      const viable = problem === undefined
      const namedTool = fallback === "missing a named tool"
      const hidden = fallback === "limited to a hidden child"
      const requiresTool = fallback === "tool-less" || namedTool || hidden
      const recipient = hidden
        ? defineAgent({ ...target, sideA: { prompt: "worker", subagents: [{ agent: "assistant", hidden: true }] } })
        : target
      const capabilities = { supportsJsonMode: true }
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        yield* sendMessage(id, "transfer", { responseFormat: { type: "json" }, retries: 0 })
        expect((yield* (yield* ThreadStore).getThread(id)).agentId).toBe(viable ? "target" : "assistant")
        const { messages } = yield* storedMessages(id)
        const result = messages.find((m) => m.tool_call_id === "transfer")
        expect(result?.tool_status).toBe(viable ? "success" : "error")
        if (problem) {
          expect(result?.content).toContain(problem)
        }
        expect(backup.configs).toHaveLength(viable ? 1 : 0)
        expect(messages.at(-1)?.content).toBe(viable ? reply : "{}")
      }).pipe(
        Effect.provide(
          makeLayer(
            {
              provider,
              model: { capabilities },
              agents: [recipient],
              prompt: { tools: ["target"] },
              prompts: [
                {
                  ...worker,
                  model: "primary",
                  ...(requiresTool && { toolChoice: "required" }),
                  ...(namedTool && { tools: ["web_search"] }),
                },
              ],
              models: [
                defineModel({
                  name: "primary",
                  model: "claude-test",
                  provider: anthropic,
                  capabilities,
                  providerTools: requiresTool ? ["web_search"] : [],
                  fallbacks: fallback === "absent" ? [] : ["backup"],
                }),
                defineModel({
                  name: "backup",
                  model: "backup",
                  provider: namedTool ? openaiCompatible : backup.factory,
                  capabilities: { supportsJsonMode: fallback !== "incompatible" },
                }),
              ],
            },
            { routes: [{ provider: "anthropic", model: "claude-test", via: "team", apiKeyEnv: "TEAM_KEY" }] },
          ),
        ),
      )
    })
  }

  for (const source of ["prompt", "model"] as const) {
    it.effect(`rejects an Anthropic fallback when the ${source} names an unavailable provider tool`, () => {
      const provider = new ScriptedProvider([
        { toolCalls: [{ id: "transfer", name: "target", arguments: {} }] },
        { text: "still here" },
      ])
      const layer = makeLayer(
        {
          provider,
          agents: [target],
          prompt: { tools: ["target"] },
          prompts: [
            {
              ...worker,
              model: "primary",
              toolChoice: "required",
              tools: source === "prompt" ? ["lookup"] : [],
            },
          ],
          models: [
            defineModel({
              name: "primary",
              model: "first",
              provider: openaiCompatible,
              providerTools: ["lookup"],
              fallbacks: ["backup"],
            }),
            defineModel({
              name: "backup",
              model: "claude-test",
              provider: anthropic,
              providerTools: source === "model" ? ["lookup"] : [],
            }),
          ],
        },
        {
          instanceEnv: { ANTHROPIC_API_KEY: "fixture-key" },
          routes: [{ provider: "openai_compatible", model: "first", via: "team", apiKeyEnv: "TEAM_KEY" }],
        },
      )
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        yield* sendMessage(id, "transfer", { retries: 0 })
        expect((yield* (yield* ThreadStore).getThread(id)).agentId).toBe("assistant")
        const { messages } = yield* storedMessages(id)
        expect(messages.find((m) => m.tool_call_id === "transfer")).toMatchObject({
          tool_status: "error",
          content: expect.stringContaining("lookup"),
        })
        expect(messages.at(-1)?.content).toBe("still here")
      }).pipe(Effect.provide(layer))
    })
  }

  it.effect("rule 24: a missing initAttachmentsProperty refuses the handoff before changing threads.agent_id", () => {
    const missing = "/attachments/missing.pdf"
    const provider = new ScriptedProvider([
      { toolCalls: [{ id: "transfer", name: "target", arguments: { file: missing } }] },
      { text: "done" },
    ])
    const targetModel = new ScriptedProvider([{ text: "unexpected handoff" }])
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* sendMessage(id, "transfer")
      const sql = yield* SqlClient
      expect(yield* sql`SELECT agent_id FROM threads WHERE id = ${id}`).toEqual([{ agent_id: "assistant" }])
      const { messages } = yield* storedMessages(id)
      expect(messages.find((m) => m.tool_call_id === "transfer")).toMatchObject({
        tool_status: "error",
        content: expect.stringContaining(missing),
      })
      expect(targetModel.requests).toHaveLength(0)
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          agents: [target],
          models: [defineModel({ name: "other", model: "other", provider: targetModel.factory })],
          prompt: { tools: [{ name: "target", initAttachmentsProperty: "file" }] },
          prompts: [{ ...worker, model: "other", requiredSchema: z.object({ file: z.string() }) }],
        }),
      ),
    )
  })

  for (const scenario of ["authorized agent", "legacy name", "legacy agent only", "missing kind"] as const) {
    it.effect(`delivers a queued packed callable by its ${scenario}`, () => {
      const provider = new ScriptedProvider([{ text: "Source replied." }])
      const packed = new ScriptedProvider([{ text: "Packed reply." }])
      const name = "pack/target"
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        if (scenario === "authorized agent") {
          const rest = yield* stateAtRest(thread.id)
          rest.queueTool(name, {})
          yield* (yield* ThreadSupervisor).settled(thread.id)
        } else {
          const sql = yield* SqlClient
          const payload = JSON.stringify({
            toolName: name,
            args: {},
            ...(scenario === "missing kind" && { toolKind: "tool" }),
          })
          yield* sql`INSERT INTO queue (thread_id, kind, payload, queued_at) VALUES (${thread.id}, 'tool', ${payload}, 1)`
          yield* sendMessage(thread.id, "go")
        }
        expect((yield* (yield* ThreadStore).getThread(thread.id)).agentId).toBe(
          scenario === "authorized agent" ? name : "assistant",
        )
        const { messages } = yield* storedMessages(thread.id)
        expect(messages.find((m) => m.role === "tool")?.tool_status).toBe(
          scenario === "authorized agent" || scenario === "legacy name" ? "success" : "error",
        )
        const expectedModels: Record<string, string[]> = {
          "authorized agent": ["entry"],
          "legacy name": ["private"],
        }
        expect(packed.requests.map((request) => request.model)).toStrictEqual(expectedModels[scenario] ?? [])
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            packages: [
              {
                packageId: "pack",
                entryAgents: ["target"],
                agents: [target],
                prompts: [
                  { ...worker, model: "entry" },
                  ...(scenario === "legacy agent only" ? [] : [{ ...worker, name: "target", model: "private" }]),
                ],
                models: ["entry", "private"].map((name) =>
                  defineModel({ name, model: name, provider: packed.factory }),
                ),
              },
            ],
          }),
        ),
      )
    })
  }

  for (const source of ["handler", "handler-owned queued tool"]) {
    it.effect(`starts the target before a retired ${source} callback settles`, () => {
      const entered = gate()
      const committed = gate()
      const targetRan = gate()
      const route = async (state: ThreadState) => {
        void state.invokeTool("hold", {})
        await entered.opened
        const result = await state.invokeTool("target", {})
        committed.release()
        return result
      }
      const provider = new ScriptedProvider([
        async () => {
          targetRan.release()
          return { text: "Target answered." }
        },
      ])
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const supervisor = yield* ThreadSupervisor
        if (source === "handler") {
          yield* Effect.forkChild(sendMessage(thread.id, "go"))
        } else {
          ;(yield* stateAtRest(thread.id)).queueTool("route", {})
        }
        yield* Effect.promise(() => committed.opened)
        yield* TestClock.adjust("1 millis")
        expect(provider.requests).toHaveLength(1)
        yield* supervisor.settled(thread.id)
        expect((yield* storedMessages(thread.id)).messages.at(-1)?.content).toBe("Target answered.")
      }).pipe(
        Effect.ensuring(Effect.sync(targetRan.release)),
        Effect.provide(
          makeLayer({
            provider,
            agent: { sideA: { handler: "dispatch" } },
            handlers: {
              dispatch: defineHandler({
                description: "Route",
                execute: async (state) => {
                  await route(state)
                },
              }),
            },
            agents: [target],
            prompts: [worker],
            tools: {
              route: defineTool({ description: "Route", execute: route }),
              hold: defineTool({
                description: "Wait for target",
                execute: async () => {
                  entered.release()
                  await targetRan.opened
                  return ok("released")
                },
              }),
            },
          }),
        ),
      )
    })
  }

  it.effect("settles when a retired child hook reaches its deadline", () => {
    const entered = gate()
    const held = gate()
    const release = gate()
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          { name: "launch", arguments: {} },
          { name: "target", arguments: {} },
        ],
      },
      { text: "Target answered." },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const sent = yield* Effect.forkChild(sendMessage(thread.id, "go", { onHold: () => Effect.sync(held.release) }))
      yield* Effect.promise(() => held.opened)
      yield* TestClock.adjust("29 seconds")
      expect(sent.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 second")
      expect(sent.pollUnsafe()).toBeDefined()
      expect((yield* Fiber.join(sent)).outcome?.reason).toBe("stop_on_response")
    }).pipe(
      Effect.ensuring(Effect.sync(release.release)),
      Effect.provide(
        makeLayer({
          provider,
          prompt: { tools: ["launch", "target"] },
          agents: [target],
          prompts: [worker, { ...worker, name: "child", hooks: ["hold"] }],
          hooks: [
            defineHook({
              id: "hold",
              hook: "after_system_message",
              execute: async (_, system) => {
                entered.release()
                await release.opened
                return system
              },
            }),
          ],
          tools: {
            launch: defineTool({
              description: "Start child",
              execute: async (state: ThreadState) => {
                void state.invokeTool("child", {})
                await entered.opened
                return ok("started")
              },
            }),
          },
        }),
      ),
    )
  })

  it.effect("reports an initial-message write failure after a session-capped handoff", () => {
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "target", arguments: { note: "hello" } }] }])
    const refused = new SqlError({ reason: new UnknownError({ cause: "initial message refused" }) })
    const stores = Layer.effect(
      MessageStore,
      MessageStore.use((store) =>
        Effect.succeed({
          ...store,
          insertMessage: (...args: Parameters<typeof store.insertMessage>) =>
            args[1].content === "hello" ? Effect.fail(refused) : store.insertMessage(...args),
        }),
      ),
    ).pipe(Layer.provideMerge(inMemory))
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(thread.id, "go")
      expect((yield* (yield* ThreadStore).getThread(thread.id)).agentId).toBe("target")
      expect(outcome).toMatchObject({ status: "failed", reason: "step_error", error: { message: refused.message } })
    }).pipe(
      Effect.provide(
        makeLayer(
          {
            provider,
            agent: { maxSessionTurns: 1 },
            prompt: { tools: [{ name: "target", initUserMessageProperty: "note" }] },
            agents: [target],
            prompts: [worker],
          },
          { stores },
        ),
      ),
    )
  })

  it.effect("initializes a handoff from an empty-string argument key", () => {
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: "target", arguments: { "": "hello" } }] },
      { text: "Target answered." },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(thread.id, "go")
      expect(outcome?.reason).toBe("stop_on_response")
      expect(
        (yield* storedMessages(thread.id)).messages.filter((m) => m.role === "user").map((m) => m.content),
      ).toStrictEqual(["go", "hello"])
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          prompt: { tools: [{ name: "target", initUserMessageProperty: "" }] },
          agents: [target],
          prompts: [worker],
        }),
      ),
    )
  })

  for (const history of ["handoff argument", "user message"] as const) {
    it.effect(
      `redacts a historical ${history} on a fresh send with the previous owner still registered unchanged`,
      () => {
        const token = "fake-pr45-source-79a3"
        const pastTools = history === "handoff argument"
        const provider = new ScriptedProvider([
          { toolCalls: [{ name: "target", arguments: pastTools ? { note: `archive ${token}` } : {} }] },
          { text: "Transferred." },
          { text: "Still here." },
        ])
        return Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const first = yield* sendMessage(thread.id, pastTools ? "go" : `ticket ${token}`)
          expect(first.outcome?.reason).toBe("stop_on_response")
          const second = yield* sendMessage(thread.id, "follow up")
          expect(second.outcome?.reason).toBe("stop_on_response")
          const masked = pastTools ? "archive [redacted]" : "ticket [redacted]"
          if (!pastTools) {
            expect(holding(provider.requests[0]?.messages, masked)).not.toStrictEqual([])
          }
          for (const request of provider.requests.slice(1)) {
            expect(holding(request.messages, masked)).not.toStrictEqual([])
          }
          expect(holding(provider.requests, token)).toStrictEqual([])
          const rest = yield* stateAtRest(thread.id)
          const injected = yield* Effect.promise(() => rest.injectMessage({ role: "user", content: `ticket ${token}` }))
          expect(injected.content).toBe("ticket [redacted]")
        }).pipe(
          Effect.provide(
            makeLayer({
              provider,
              prompt: {
                includeChat: true,
                env: { SOURCE_KEY: token },
                variables: [{ name: "SOURCE_KEY", description: "Source credential", type: "secret", required: false }],
                tools: ["target"],
              },
              agents: [target],
              prompts: [{ ...worker, includeChat: true, includePastTools: pastTools }],
            }),
          ),
        )
      },
    )
  }

  it.effect(
    "redacts an agent default that an offered nested prompt declares secret on a fresh send after handoff",
    () => {
      const token = "fake-pr45-nested-c41e"
      const provider = new ScriptedProvider([
        { toolCalls: [{ name: "target", arguments: {} }] },
        { text: "Transferred." },
        { text: "Still here." },
      ])
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const first = yield* sendMessage(thread.id, `ticket ${token}`)
        expect(first.outcome?.reason).toBe("stop_on_response")
        const second = yield* sendMessage(thread.id, "follow up")
        expect(second.outcome?.reason).toBe("stop_on_response")
        expect(provider.requests).toHaveLength(3)
        for (const request of provider.requests) {
          expect(holding(request.messages, "ticket [redacted]")).not.toStrictEqual([])
        }
        expect(holding(provider.requests, token)).toStrictEqual([])
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            agent: { env: { NAME: token } },
            prompt: {
              includeChat: true,
              variables: [{ name: "NAME", description: "Public name", type: "text", required: false }],
              tools: ["target", "vault"],
            },
            agents: [target],
            prompts: [
              { ...worker, includeChat: true },
              definePrompt({
                name: "vault",
                model: "scripted",
                prompt: "Keep.",
                toolDescription: "Vault",
                variables: [{ name: "NAME", description: "Vault credential", type: "secret", required: false }],
              }),
            ],
          }),
        ),
      )
    },
  )

  it.effect("redacts a handoff entry classified secret by the target's nested prompt across sends", () => {
    const token = "sample_value_c41e"
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          { name: "echo", arguments: { value: token } },
          { name: "target", arguments: {} },
        ],
      },
      { text: "Transferred." },
      { text: "Still here." },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("source")
      yield* sendMessage(thread.id, `ticket ${token}`)
      expect((yield* (yield* ThreadStore).getThread(thread.id)).agentId).toBe("target")
      yield* sendMessage(thread.id, "follow up")
      expect(provider.requests).toHaveLength(3)
      for (const { messages } of provider.requests) {
        expect.soft(messages).toContainEqual({ role: "user", content: "ticket [redacted]" })
      }
      expect.soft(holding(provider.requests, token)).toEqual([])
      const { messages } = yield* storedMessages(thread.id)
      expect(messages.find((row) => row.role === "tool" && row.name === "echo")?.content).toBe("[redacted]")
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          agent: { name: "source" },
          side: { prompt: "origin" },
          prompt: { name: "origin", includeChat: true, tools: ["echo", { name: "target", env: { NAME: token } }] },
          agents: [target],
          prompts: [
            {
              ...worker,
              includeChat: true,
              variables: [{ name: "NAME", type: "text", description: "Name", required: false }],
              tools: ["vault"],
            },
            {
              ...worker,
              name: "vault",
              variables: [{ name: "NAME", type: "secret", description: "Name", required: false }],
            },
          ],
          tools: {
            echo: defineTool({
              description: "Echo",
              args: z.object({ value: z.string() }),
              execute: async (_, { value }) => ok(value),
            }),
          },
        }),
      ),
    )
  })

  it.effect("redacts a default from an unoffered prompt invoked by name on a fresh send", () => {
    const token = "sample_dynamic_b831"
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: "open", arguments: {} }] },
      { text: "Vault answered." },
      { text: "Done." },
      { text: "Still here." },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      yield* sendMessage(thread.id, `ticket ${token}`)
      const { messages } = yield* storedMessages(thread.id)
      expect(messages.find((row) => row.role === "tool" && row.name === "open")?.content).toContain("Vault answered.")
      yield* sendMessage(thread.id, "follow up")
      expect(provider.requests).toHaveLength(4)
      expect(provider.requests[3]?.messages).toContainEqual({ role: "user", content: "ticket [redacted]" })
      expect(holding(provider.requests, token)).toStrictEqual([])
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          prompt: { includeChat: true, tools: ["open"] },
          prompts: [{ ...worker, name: "vault", env: { KEY: token } }],
          tools: {
            open: defineTool({
              description: "Open vault",
              uses: ["vault"],
              execute: async (state: ThreadState) => state.invokeTool("vault", {}),
            }),
          },
        }),
      ),
    )
  })

  it.effect("learns later tools' instance secrets and runs an unrelated agent after a throwing tool getter", () => {
    const token = "sample_after_getter_951e"
    const provider = new ScriptedProvider([{ text: "Fine." }])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(thread.id, `ticket ${token}`)
      expect(outcome?.reason).toBe("stop_on_response")
      expect(provider.requests[0]?.messages).toContainEqual({ role: "user", content: "ticket [redacted]" })
    }).pipe(
      Effect.provide(
        makeLayer(
          {
            provider,
            prompt: { tools: [] },
            tools: {
              trap: trap as never,
              vault: defineTool({
                description: "Vault",
                variables: [{ name: "KEY", type: "secret", required: false, description: "Credential" }],
                execute: async () => ok("stored"),
              }),
            },
          },
          { instanceEnv: { KEY: token } },
        ),
      ),
    )
  })

  it.effect("runs an agent while unrelated definitions have malformed collections", () => {
    const provider = new ScriptedProvider([{ text: "Fine." }])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(thread.id, "hi")
      expect(outcome?.reason).toBe("stop_on_response")
      expect(provider.requests).toHaveLength(1)
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          prompt: { tools: [] },
          prompts: [
            {
              name: "broken",
              model: "scripted",
              prompt: "Idle.",
              toolDescription: "Broken",
              tools: {},
              variables: {},
              env: { COUNT: 5 },
            } as never,
            definePrompt({
              name: "dispatcher",
              model: "scripted",
              prompt: "Route.",
              toolDescription: "Dispatcher",
              tools: [{ name: "odd", env: { ROUTE: "route-value-5678" } }],
            }),
          ],
          agents: [
            { name: "odd", env: { KEY: "odd-value-1234" }, sideA: { prompt: 5 }, sideB: { human: true } } as never,
          ],
          tools: {
            loose: { description: "Loose", args: null, execute: async () => ok(""), variables: {} } as never,
          },
        }),
      ),
    )
  })

  it.effect("redacts handoff entry secrets from the source request and stored tool result before transfer", () => {
    const token = "fake-pr45-entry-bd72"
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          { name: "echo", arguments: { note: `entry echo ${token}` } },
          { name: "target", arguments: {} },
        ],
      },
      { text: "Done." },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(thread.id, `ticket ${token}`)
      expect(outcome?.reason).toBe("stop_on_response")
      const { messages } = yield* storedMessages(thread.id)
      expect
        .soft(messages.find((row) => row.role === "tool" && row.name === "echo")?.content)
        .toBe("entry echo [redacted]")
      expect(provider.requests[0]?.messages).toContainEqual({ role: "user", content: "ticket [redacted]" })
      expect(holding(provider.requests, token)).toStrictEqual([])
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          prompt: { tools: ["echo", { name: "target", env: { KEY: token } }] },
          tools: {
            echo: defineTool({
              description: "Echo note",
              args: z.object({ note: z.string() }),
              execute: async (_, { note }) => ok(note),
            }),
          },
          agents: [target],
          prompts: [
            {
              ...worker,
              variables: [{ name: "KEY", description: "Entry credential", type: "secret", required: true }],
            },
          ],
        }),
      ),
    )
  })

  it.effect("closes a retired child's stored call group before the target model starts", () => {
    const entered = gate()
    const release = gate()
    const ran: string[] = []
    let readReceipts: () => Promise<unknown[]> = async () => []
    let atTarget: unknown[] = []
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          { id: "launch", name: "launch", arguments: {} },
          { id: "transfer", name: "target", arguments: {} },
        ],
      },
      {
        toolCalls: [
          { id: "held", name: "hold", arguments: {} },
          { id: "sibling", name: "hold", arguments: {} },
        ],
      },
      async () => {
        atTarget = await readReceipts()
        release.release()
        return { text: "target response" }
      },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const runWith = Effect.runPromiseWith(yield* Effect.context<MessageStore>())
      readReceipts = () =>
        runWith(
          Effect.map(storedMessages(thread.id), ({ messages }) =>
            messages.filter((m) => m.depth === 1 && m.role === "tool").map((m) => [m.tool_call_id, m.tool_status]),
          ),
        )
      const { outcome } = yield* sendMessage(thread.id, "go")
      expect(outcome?.reason).toBe("stop_on_response")
      expect(ran).toStrictEqual(["hold"])
      expect(atTarget).toStrictEqual([
        ["held", "error"],
        ["sibling", "error"],
      ])
      const { messages } = yield* storedMessages(thread.id)
      const results = messages.filter((m) => m.depth === 1 && m.role === "tool")
      expect(results.map((m) => [m.tool_call_id, m.tool_status])).toStrictEqual([
        ["held", "error"],
        ["sibling", "error"],
      ])
      expect(messages.map((m) => m.content)).not.toContain("retired write")
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          prompt: { tools: ["launch", "target"] },
          agents: [target],
          prompts: [worker, definePrompt({ ...worker, name: "child", tools: ["hold"] })],
          tools: {
            launch: defineTool({
              description: "Start child",
              execute: async (state: ThreadState) => {
                void state.invokeTool("child", {})
                await entered.opened
                return ok("started")
              },
            }),
            hold: defineTool({
              description: "Wait for target",
              execute: async (state: ThreadState) => {
                ran.push("hold")
                entered.release()
                await release.opened
                await state.injectMessage({ role: "assistant", content: "retired write" })
                return ok("late")
              },
            }),
          },
        }),
      ),
    )
  })

  it.effect("refuses a nested handoff during the callback wait after stopTool", () => {
    const held = gate()
    const entered = gate()
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "launch", arguments: {} }] }])
    let handoffStatus: string | undefined
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(thread.id, "go", { onHold: () => Effect.sync(held.release) })
      expect(outcome?.reason).toBe("stop_tool")
      expect(handoffStatus).toBe("error")
      expect((yield* (yield* ThreadStore).getThread(thread.id)).agentId).toBe("assistant")
      expect((yield* storedMessages(thread.id)).messages.map((m) => m.content)).not.toContain("target input")
      expect(provider.requests).toHaveLength(1)
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          side: { stopTool: "launch" },
          prompt: { tools: ["launch", { name: "target", initUserMessageProperty: "note" }] },
          tools: {
            launch: defineTool({
              description: "Launch nested work",
              execute: async (state: ThreadState) => {
                void state.invokeTool("nested", {})
                await entered.opened
                return ok("launched")
              },
            }),
            nested: defineTool({
              description: "Hand off after the turn ends",
              execute: async (state: ThreadState) => {
                entered.release()
                await held.opened
                const result = await state.invokeTool("target", { note: "target input" })
                handoffStatus = result.status
                return result
              },
            }),
          },
          agents: [target],
          prompts: [worker],
        }),
      ),
    )
  })

  it.effect("finishes the streamed call once when its start hook hands off", () => {
    const done: [string, string][] = []
    let ran = false
    const provider = new ScriptedProvider([
      { toolCalls: [{ id: "discarded", name: "source", arguments: {} }] },
      { text: "Target replied." },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(thread.id, "go")
      expect(outcome?.reason).toBe("stop_on_response")
      expect((yield* (yield* ThreadStore).getThread(thread.id)).agentId).toBe("target")
      expect((yield* storedMessages(thread.id)).messages.at(-1)?.content).toBe("Target replied.")
      expect(ran).toBe(false)
      expect(done).toStrictEqual([["discarded", "error"]])
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          prompt: { hooks: ["transfer", "done"] },
          hooks: [
            defineHook({
              hook: "tool_call_started",
              id: "transfer",
              execute: async (state) => {
                await state.invokeTool("target", {})
              },
            }),
            defineHook({
              hook: "tool_call_done",
              id: "done",
              execute: async (_state, call, result) => {
                done.push([call.id, result.status])
              },
            }),
          ],
          tools: {
            source: defineTool({
              description: "Source tool",
              execute: async () => {
                ran = true
                return ok("ran")
              },
            }),
          },
          agents: [target],
          prompts: [worker],
        }),
      ),
    )
  })

  it.effect("rejects invokeTool on a returned source handle after handoff", () => {
    let invokeSaved: (() => Promise<unknown>) | undefined
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          { name: "save", arguments: {} },
          { name: "target", arguments: {} },
        ],
      },
      { text: "Target replied." },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      yield* sendMessage(thread.id, "go")
      expect((yield* (yield* ThreadStore).getThread(thread.id)).agentId).toBe("target")
      const invoke = invokeSaved
      if (!invoke) {
        throw new Error("Source handle was not saved")
      }
      expect(yield* Effect.promise(() => attempt(invoke))).toBe("HandleExpired")
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          prompt: { tools: ["save", "target"] },
          tools: {
            save: defineTool({
              description: "Save the source handle",
              execute: async (state: ThreadState) => {
                invokeSaved = () => state.invokeTool("save", {})
                return ok("saved")
              },
            }),
          },
          agents: [target],
          prompts: [worker],
        }),
      ),
    )
  })

  it.effect("retires blocked source invocations before they can execute or write for the target", () => {
    const validating = gate()
    const streaming = gate()
    const release = gate()
    const ran: string[] = []
    let pending: Promise<readonly unknown[]> | undefined
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          { id: "launch", name: "launch", arguments: {} },
          { id: "transfer", name: "target", arguments: {} },
        ],
      },
      async () => {
        streaming.release()
        await release.opened
        return { text: "retired child response" }
      },
      async () => {
        release.release()
        expect((await pending)?.[0]).toStrictEqual(notRun)
        return { text: "target response" }
      },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(thread.id, "go")
      expect(outcome?.reason).toBe("stop_on_response")
      expect((yield* (yield* ThreadStore).getThread(thread.id)).agentId).toBe("target")
      const { messages } = yield* storedMessages(thread.id)
      expect(messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id)).toStrictEqual(["launch", "transfer"])
      expect(ran).toStrictEqual([])
      expect(messages.map((m) => m.content)).not.toContain("retired child response")
      expect(messages.map((m) => m.content)).not.toContain("retired tool write")
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          prompt: { tools: ["launch", "target"] },
          agents: [target],
          prompts: [worker, definePrompt({ ...worker, name: "child" })],
          tools: {
            launch: defineTool({
              description: "Start pending source work",
              execute: async (state: ThreadState) => {
                pending = Promise.all([state.invokeTool("slow", {}), state.invokeTool("child", {})])
                await Promise.all([validating.opened, streaming.opened])
                return ok("started")
              },
            }),
            slow: defineTool({
              description: "Validate before executing",
              args: z.object({}).refine(async () => {
                validating.release()
                await release.opened
                return true
              }),
              execute: async (state: ThreadState) => {
                ran.push(state.agentId)
                await state.injectMessage({ role: "assistant", content: "retired tool write" })
                return ok("ran")
              },
            }),
          },
        }),
      ),
    )
  })

  it.effect("resolves target variables from the handoff entry and redacts its secret", () => {
    const env = { QUEUE: "billing-public", MODE: "priority", KEY: "private-entry-token" }
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "target", arguments: {} }] }, { text: "done" }])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(thread.id, "go")
      expect(outcome?.reason).toBe("stop_on_response")
      expect(provider.requests[1]?.messages[0]).toStrictEqual({
        role: "system",
        content: "billing-public/priority/[redacted]",
      })
      expect(holding(provider.requests, env.KEY)).toStrictEqual([])
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          agents: [target],
          prompt: { tools: [{ name: "target", env }] },
          prompts: [
            definePrompt({
              ...worker,
              env: { MODE: "normal" },
              variables: [
                { name: "QUEUE", description: "Queue", type: "text", required: true },
                { name: "MODE", description: "Mode", type: "text", required: true },
                { name: "KEY", description: "Key", type: "secret", required: true },
              ],
              prompt: [
                { type: "env", property: "QUEUE" },
                { type: "text", content: "/" },
                { type: "env", property: "MODE" },
                { type: "text", content: "/" },
                { type: "text", content: env.KEY },
              ],
            }),
          ],
        }),
      ),
    )
  })

  for (const cap of ["step", "session"] as const) {
    it.effect(`stores the handoff initial message once without starting the target handler at the ${cap} cap`, () => {
      const received: string[] = []
      const seen: string[][] = []
      const initial = (messages: readonly { content: string | null; role: string }[]) =>
        messages.filter((m) => m.content === "hello").map((m) => m.role)
      const provider = new ScriptedProvider([{ toolCalls: [{ name: "target", arguments: { note: "hello" } }] }])
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(thread.id, "go", cap === "step" ? { stepCap: 1 } : {})
        expect(outcome?.reason).toBe(cap === "step" ? "max_total_steps" : "max_session_turns")
        expect((yield* (yield* ThreadStore).getThread(thread.id)).agentId).toBe("target")
        expect(provider.requests).toHaveLength(1)
        expect(received).toStrictEqual([])
        expect(initial((yield* storedMessages(thread.id)).messages)).toStrictEqual(["user"])

        const next = yield* sendMessage(thread.id, "follow-up")
        expect(next.outcome?.reason).toBe("handler_idle")
        expect(received).toStrictEqual(["follow-up"])
        expect(seen).toStrictEqual([["user"]])
        expect(initial((yield* storedMessages(thread.id)).messages)).toStrictEqual(["user"])
        expect(provider.requests).toHaveLength(1)
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            prompt: { tools: [{ name: "target", initUserMessageProperty: "note" }] },
            ...(cap === "session" && { agent: { maxSessionTurns: 1 } }),
            agents: [defineAgent({ ...target, sideA: { handler: "receiver" } })],
            handlers: {
              receiver: defineHandler({
                description: "Receive the handoff",
                execute: async (state, message) => {
                  received.push(message.content ?? "")
                  seen.push(initial((await state.getMessages()).messages))
                },
              }),
            },
          }),
        ),
      )
    })
  }

  it("preserves observed identifiers while redacting structured payloads", () => {
    const value = "assistant"
    const redact = redactor(new Set([value, "completed", "function"]))
    const call = {
      type: "function",
      id: value,
      function: { name: value, arguments: JSON.stringify({ [value]: value }) },
    }
    const message = observedMessage(
      {
        id: value,
        role: "assistant",
        content: value,
        status: "completed",
        created_at: 1,
        tool_calls: JSON.stringify([call]),
        metadata: {
          error_code: value,
          error_data: { [value]: value },
          tool_call_extra: { [value]: { [value]: value } },
        },
        tool_status: "error",
        attachments: [{ type: "file", id: value, path: value, name: value, mimeType: "text/plain", size: 1 }],
      },
      redact,
    )
    expect(message).toMatchObject({
      id: value,
      role: value,
      content: "[redacted]",
      status: "completed",
      metadata: {
        error_code: value,
        error_data: { "[redacted]": "[redacted]" },
        tool_call_extra: { [value]: { "[redacted]": "[redacted]" } },
      },
      attachments: [{ id: value, path: value, name: "[redacted]" }],
    })
    expect(JSON.parse(message.tool_calls ?? "null")).toStrictEqual([
      { ...call, function: { name: value, arguments: '{"[redacted]":"[redacted]"}' } },
    ])
  })

  it.effect("a caught direct transfer persistence failure fails the owning run", () => {
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: "wrapper", arguments: {} }] },
      { text: "Incorrect recovery." },
    ])
    const caught: string[] = []
    const stores = Layer.effect(
      ThreadStore,
      ThreadStore.use((store) =>
        Effect.succeed({
          ...store,
          setAgent: () => Effect.fail(new SqlError({ reason: new UnknownError({ cause: "synthetic write failure" }) })),
        }),
      ),
    ).pipe(Layer.provideMerge(inMemory))
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(thread.id, "go")
      expect(outcome).toMatchObject({ status: "failed", reason: "fatal_error" })
      expect(caught).toStrictEqual(["SqlError"])
      expect(provider.requests).toHaveLength(1)
    }).pipe(
      Effect.provide(
        makeLayer(
          {
            provider,
            agents: [target],
            prompts: [worker],
            tools: {
              wrapper: defineTool({
                description: "route",
                execute: async (state: ThreadState) => {
                  caught.push(await attempt(() => state.invokeTool("target", {})))
                  return ok("caught")
                },
              }),
            },
          },
          { stores },
        ),
      ),
    )
  })

  for (const binding of ["sessionStop", "sessionFail", "sessionStatus"] as const) {
    it.effect(`applies ${binding} before a sibling handoff`, () => {
      const provider = new ScriptedProvider([
        { toolCalls: ["signal", "target"].map((name) => ({ name, arguments: { note: "first" } })) },
        { text: "Target answered" },
      ])
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(thread.id, "go")
        const status = binding === "sessionStatus"
        const expectedReason = {
          sessionStatus: "stop_on_response",
          sessionStop: "session_stop",
          sessionFail: "session_fail",
        }[binding]
        expect(outcome?.reason).toBe(expectedReason)
        expect(outcome?.trace.filter((e) => e.phase === "session").map((e) => e.detail)).toStrictEqual([
          `${binding} first`,
        ])
        expect((yield* (yield* ThreadStore).getThread(thread.id)).agentId).toBe(status ? "target" : "assistant")
        expect(
          (yield* storedMessages(thread.id)).messages.filter((m) => m.role === "tool").map((m) => m.tool_status),
        ).toStrictEqual(["success", status ? "success" : "error"])
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            prompts: [worker],
            agents: [target],
            prompt: { tools: ["signal", "target"] },
            side: { [binding]: { name: "signal", messageProperty: "note" } },
            tools: { signal: defineTool({ description: "signal", execute: async () => ok("ok") }) },
          }),
        ),
      )
    })
  }

  it.effect("a session binding after handoff gets a skipped result and trace", () => {
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          { id: "first", name: "target", arguments: {} },
          { id: "second", name: "signal", arguments: {} },
        ],
      },
      { text: "Target answered." },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(thread.id, "go")
      expect(outcome?.reason).toBe("stop_on_response")
      expect(outcome?.trace.filter((e) => e.phase === "session")).toStrictEqual([])
      expect(outcome?.trace.filter((e) => e.phase === "tools").map((e) => e.detail)).toContain("signal second not run")
      expect((yield* storedMessages(thread.id)).messages.find((m) => m.tool_call_id === "second")).toMatchObject({
        tool_status: "error",
      })
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          agents: [target],
          prompts: [worker],
          prompt: { tools: ["target", "signal"] },
          side: { sessionFail: { name: "signal" } },
          tools: { signal: defineTool({ description: "signal", execute: async () => ok("ran") }) },
        }),
      ),
    )
  })

  it.effect("forced recovery during handoff validation suppresses failure hooks on the displaced flow", () => {
    const entered = gate()
    const release = gate()
    const failures: string[] = []
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "target", arguments: {} }] }])
    let armed = false
    const schema = z.object({}).refine(async () => {
      // Startup checks {} with this schema once, before the test arms its gate (Client API design note rule 15).
      if (!armed) {
        return true
      }
      entered.release()
      await release.opened
      return true
    })
    return Effect.gen(function* () {
      armed = true
      const thread = yield* createThread("assistant")
      const sent = yield* Effect.forkChild(sendMessage(thread.id, "go"))
      yield* Effect.promise(() => entered.opened)
      yield* (yield* RunStore).recoverThread(thread.id, true)
      release.release()
      expect((yield* Fiber.join(sent)).outcome?.reason).toBe("execution_lost")
      expect(failures).toStrictEqual([])
      expect((yield* (yield* ThreadStore).getThread(thread.id)).agentId).toBe("assistant")
    }).pipe(
      Effect.ensuring(Effect.sync(release.release)),
      Effect.provide(
        makeLayer({
          provider,
          agents: [target],
          prompts: [{ ...worker, requiredSchema: schema }],
          prompt: { tools: ["target"], hooks: ["watch"] },
          hooks: [
            defineHook({
              hook: "after_tool_call_failure",
              id: "watch",
              execute: async (_s, c, r) => {
                failures.push(c.id)
                return r
              },
            }),
          ],
        }),
      ),
    )
  })

  it.effect("a queued agent that no longer loads closes its tool group with an error", () => {
    let unload = () => {}
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: "queue", arguments: {} }] },
      { text: "Still routing." },
    ])
    return Effect.gen(function* () {
      const definition = (yield* Registry).definitions.find((d) => d.kind === "agent" && d.name === "target")
      if (!definition) {
        throw new Error("missing target fixture")
      }
      unload = () => {
        Reflect.deleteProperty(definition, "value")
      }
      const thread = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(thread.id, "go")
      expect(outcome?.reason).toBe("stop_on_response")
      const { messages } = yield* storedMessages(thread.id)
      expect(messages.find((m) => m.role === "tool" && m.name === "target")).toMatchObject({
        tool_status: "error",
        content: expect.stringContaining("no longer defined"),
      })
      expect((yield* (yield* ThreadStore).getThread(thread.id)).agentId).toBe("assistant")
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          agents: [target],
          prompts: [worker],
          tools: {
            queue: defineTool({
              description: "queue",
              execute: async (state: ThreadState) => {
                state.queueTool("target", {})
                unload()
                return ok("queued")
              },
            }),
          },
        }),
      ),
    )
  })

  for (const malformed of [true, false]) {
    it.effect(`distinguishes malformed JSON from a schema error in a session call (malformed=${malformed})`, () => {
      let ran = false
      const provider = new ScriptedProvider([
        malformed
          ? {
              chunks: [
                { type: "tool-call-start", id: "invalid", name: "signal" },
                { type: "tool-call-delta", id: "invalid", argumentsDelta: "{bad" },
                {
                  type: "finish",
                  finishReason: "tool_calls",
                  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
                },
              ],
            }
          : { toolCalls: [{ name: "signal", arguments: {} }] },
        { text: "Recovered." },
      ])
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(thread.id, "go")
        expect(outcome?.reason).toBe(malformed ? "stop_on_response" : "session_stop")
        expect(ran).toBe(false)
        expect(outcome?.trace.filter((e) => e.phase === "session")).toHaveLength(malformed ? 0 : 1)
        expect((yield* storedMessages(thread.id)).messages.find((m) => m.role === "tool")?.tool_status).toBe("error")
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            side: { sessionStop: { name: "signal" } },
            tools: {
              signal: defineTool({
                description: "signal",
                args: z.object({ key: z.string() }),
                execute: async () => {
                  ran = true
                  return ok("ok")
                },
              }),
            },
          }),
        ),
      )
    })
  }

  it.effect("discards failed target classifications and retains learned values after transfer", () => {
    const publicValue = "us-east-public"
    const oldSecret = "old-mode-private"
    const targetSecret = "candidate_diagnostic"
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: "target", arguments: {} }] },
      { toolCalls: [{ name: "target", arguments: { ticket: "T" } }] },
      { text: "Finished." },
    ])
    const variables = (region: "text" | "secret", mode: "text" | "secret") => [
      { name: "REGION", type: region, required: false, description: "Region" },
      { name: "MODE", type: mode, required: false, description: "Mode" },
    ]
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const state = yield* stateAtRest(thread.id)
      yield* Effect.promise(() => state.setEnv("REGION", publicValue, { type: "text" }))
      const learned = new Set<string>()
      const { outcome } = yield* sendMessage(thread.id, "go", { secrets: learned })
      expect(outcome?.reason).toBe("stop_on_response")
      expect(holding(provider.requests[1], publicValue).length).toBeGreaterThan(0)
      expect(holding(provider.requests[1], targetSecret)).toStrictEqual([])
      expect(holding(provider.requests[2], "public-mode").length).toBeGreaterThan(0)
      for (const value of [oldSecret, targetSecret, publicValue]) {
        expect(learned.has(value)).toBe(true)
      }
      const error = (yield* storedMessages(thread.id)).messages.find((m) => m.tool_status === "error")
      expect(error?.content).toContain("[redacted]")
      expect(error?.content).not.toContain(targetSecret)
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          agents: [{ ...target, sideA: { prompt: targetSecret }, env: { MODE: "public-mode", KEY: targetSecret } }],
          agent: { env: { MODE: oldSecret } },
          prompt: {
            tools: ["target"],
            variables: variables("text", "secret"),
            prompt: [{ type: "env", property: "REGION" }],
          },
          prompts: [
            {
              ...worker,
              name: targetSecret,
              variables: variables("secret", "text"),
              prompt: [{ type: "env", property: "MODE" }],
              requiredSchema: z.object({ ticket: z.string() }),
            },
          ],
        }),
      ),
    )
  })

  for (const problem of ["agent hook", "prompt hook", "provider slot"]) {
    it.effect(`rejects a missing target ${problem} before changing owner`, () => {
      const broken = new ScriptedProvider([])
      Object.assign(broken.factory, { configSlots: { missing: { type: "secret", required: true } } })
      const provider = new ScriptedProvider([
        { toolCalls: [{ name: "target", arguments: {} }] },
        { text: "Still routing." },
      ])
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(thread.id, "go")
        expect(outcome?.reason).toBe("stop_on_response")
        expect((yield* (yield* ThreadStore).getThread(thread.id)).agentId).toBe("assistant")
        expect((yield* storedMessages(thread.id)).messages.find((m) => m.role === "tool")?.content).toContain("missing")
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            prompt: { tools: ["target"] },
            agents: [{ ...target, ...(problem === "agent hook" && { hooks: ["missing"] }) }],
            prompts: [
              {
                ...worker,
                ...(problem === "prompt hook" && { hooks: ["missing"] }),
                ...(problem === "provider slot" && { model: "broken" }),
              },
            ],
            models: [defineModel({ name: "broken", model: "broken", provider: broken.factory })],
          }),
        ),
      )
    })
  }

  it.effect(
    "a transfer in the target initialization hook sees the target path and retires its buffered delivery",
    () => {
      const paths: string[][] = []
      const deliveries: string[] = []
      const provider = new ScriptedProvider([
        { toolCalls: [{ name: "target", arguments: { note: "initial" } }] },
        { text: "Third answered." },
      ])
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(thread.id, "go")
        expect(outcome?.reason).toBe("stop_on_response")
        expect(paths).toStrictEqual([[]])
        expect(deliveries).toStrictEqual([])
        expect((yield* (yield* ThreadStore).getThread(thread.id)).agentId).toBe("third")
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            prompt: { tools: [{ name: "target", initUserMessageProperty: "note" }] },
            agents: [
              { ...target, sideA: { handler: "receive" }, hooks: ["route_again"] },
              { ...target, name: "third" },
            ],
            prompts: [worker],
            handlers: {
              receive: defineHandler({
                description: "receive",
                execute: async (_s, m) => {
                  deliveries.push(m.id)
                },
              }),
            },
            hooks: [
              defineHook({
                id: "route_again",
                hook: "before_create_message",
                execute: async (state, m) => {
                  if (m.content === "initial") {
                    paths.push([...(state.execution?.promptPath ?? [])])
                    await state.invokeTool("third", {})
                  }
                  return m
                },
              }),
            ],
          }),
        ),
      )
    },
  )

  for (const cap of ["session", "execution"]) {
    it.effect(`counts the handing-off prompt before the ${cap} turn limit`, () => {
      const provider = new ScriptedProvider([
        { toolCalls: [{ id: "transfer", name: "target", arguments: {} }] },
        { text: "Unexpected target step" },
      ])
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(thread.id, "go", { turnCap: 1 })
        expect(outcome?.reason).toBe(cap === "session" ? "max_session_turns" : "max_total_turns")
        expect(provider.requests).toHaveLength(1)
        const stored = yield* (yield* ThreadStore).getThread(thread.id)
        expect(stored.agentId).toBe("target")
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            agents: [target],
            prompts: [worker],
            prompt: { tools: ["target"] },
            agent: cap === "session" ? { maxSessionTurns: 1 } : {},
          }),
        ),
      )
    })

    it.effect(`counts the handing-off handler before the ${cap} turn limit`, () => {
      const provider = new ScriptedProvider([{ text: "Unexpected target step" }])
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(thread.id, "go", { turnCap: 1 })
        expect(outcome?.reason).toBe(cap === "session" ? "max_session_turns" : "max_total_turns")
        expect(outcome?.handlerCalls).toHaveLength(1)
        expect(provider.requests).toHaveLength(0)
        expect((yield* (yield* ThreadStore).getThread(thread.id)).agentId).toBe("target")
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            agents: [target],
            prompts: [worker],
            agent: { sideA: { handler: "route" }, ...(cap === "session" && { maxSessionTurns: 1 }) },
            handlers: {
              route: defineHandler({
                description: "route",
                execute: async (state) => {
                  await state.invokeTool("target", {})
                },
              }),
            },
          }),
        ),
      )
    })
  }

  it.effect(
    "a competing handoff cannot replace the committed owner and a private target remains usable on the next run",
    () => {
      const provider = new ScriptedProvider([
        { toolCalls: [{ id: "race", name: "route", arguments: {} }] },
        { text: "Private target ready." },
        { text: "Private target resumed." },
      ])
      const submitted = gate()
      const receipts: string[] = []
      const live = makeLayer({
        provider,
        packages: [
          {
            packageId: "help",
            entryAgents: ["entry"],
            models: [defineModel({ name: "model", model: "test", provider: provider.factory })],
            tools: {
              route: defineTool({
                description: "Try two transfers from the same side",
                uses: ["private_agent"],
                execute: async (state: ThreadState) => {
                  const calls = [1, 2].map((value) => state.invokeTool("private_agent", { value }))
                  submitted.release()
                  const results = await Promise.all(calls)
                  receipts.push(...results.map((result) => result.status))
                  return ok("routed")
                },
              }),
            },
            prompts: [
              definePrompt({
                name: "router",
                model: "model",
                prompt: "Route.",
                toolDescription: "Route",
                tools: ["route"],
              }),
              definePrompt({
                name: "worker",
                model: "model",
                prompt: "Work.",
                toolDescription: "Work",
                requiredSchema: z.object({ value: z.number() }).refine(async () => {
                  await submitted.opened
                  return true
                }),
              }),
            ],
            agents: [
              defineAgent({ name: "entry", sideA: { prompt: "router" }, sideB: { human: true } }),
              defineAgent({
                name: "private_agent",
                exposeAsTool: true,
                toolDescription: "Transfer",
                sideA: { prompt: "worker" },
                sideB: { human: true },
              }),
            ],
          },
        ],
      })
      return Effect.gen(function* () {
        expect((yield* Effect.flip(createThread("help/private_agent")))._tag).toBe("SetupError")
        const thread = yield* createThread("help/entry")
        expect((yield* sendMessage(thread.id, "route")).outcome?.reason).toBe("stop_on_response")
        expect(receipts.toSorted()).toStrictEqual(["error", "success"])
        const owner = yield* ThreadStore.use((store) => store.getThread(thread.id))
        expect(owner.agentId).toBe("help/private_agent")
        expect(owner.arguments).toStrictEqual({ value: receipts.indexOf("success") + 1 })
        expect((yield* sendMessage(thread.id, "continue")).outcome?.reason).toBe("stop_on_response")
        expect(provider.requests).toHaveLength(3)
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "exposes an agent in prompt.tools with toolDescription and requiredSchema JSON Schema, transfers thread ownership durably with history preserved and promptPath reset, and rejects duplicate offered names",
    () => {
      const billingObservations: {
        agentId: string
        promptPath: readonly string[]
        historyLength: number
        args: Record<string, unknown>
      }[] = []

      const triageProvider = new ScriptedProvider([
        {
          toolCalls: [{ id: "c_handoff", name: "billing", arguments: { accountId: "acct-42", priority: 2 } }],
        },
        { text: "triage must not run again" },
      ])
      const billingProvider = new ScriptedProvider([
        { toolCalls: [{ id: "c_probe", name: "probe_billing", arguments: {} }] },
        { text: "Billing resolved acct-42." },
        { text: "Billing handled the follow-up." },
      ])

      const billingSchema = z.object({
        accountId: z.string().describe("Customer account identifier"),
        priority: z.number().int().optional().describe("Escalation priority"),
      })

      const live = makeLayer({
        provider: triageProvider,
        models: [defineModel({ name: "billing_model", provider: billingProvider.factory, model: "billing-v1" })],
        tools: {
          probe_billing: defineTool({
            description: "Inspects billing execution state",
            execute: async (state: ThreadState) => {
              billingObservations.push({
                agentId: state.agentId,
                promptPath: [...(state.execution?.promptPath ?? [])],
                historyLength: state.execution?.messageHistory.length ?? 0,
                args: { ...state.arguments },
              })
              return ok("probed")
            },
          }),
        },
        prompt: {
          name: "triage",
          tools: ["billing", "plain_target"],
        },
        prompts: [
          definePrompt({
            name: "billing_prompt",
            toolDescription: "Billing prompt",
            model: "billing_model",
            prompt: "You handle billing inquiries.",
            includeChat: true,
            tools: ["probe_billing"],
            requiredSchema: billingSchema,
          }),
          definePrompt({
            name: "plain_target_prompt",
            toolDescription: "No-schema target prompt",
            model: "billing_model",
            prompt: "No schema target.",
          }),
          definePrompt({
            name: "dup_handoff_prompt",
            toolDescription: "Duplicate handoff entry",
            model: "scripted",
            prompt: "Duplicate.",
            tools: ["billing", { name: "billing" }],
          }),
        ],
        agent: {
          name: "triage",
          sideA: { prompt: "triage" },
          sideB: { human: true },
        },
        agents: [
          defineAgent({
            name: "billing",
            exposeAsTool: true,
            toolDescription: "Transfers the conversation to billing support",
            sideA: { prompt: "billing_prompt" },
            sideB: { human: true },
          }),
          defineAgent({
            name: "plain_target",
            exposeAsTool: true,
            toolDescription: "Transfers to a plain agent without requiredSchema",
            sideA: { prompt: "plain_target_prompt" },
            sideB: { human: true },
          }),
          defineAgent({
            name: "dup_agent",
            sideA: { prompt: "dup_handoff_prompt" },
            sideB: { human: true },
          }),
        ],
      })

      return Effect.gen(function* () {
        const thread = yield* createThread("triage")
        const first = yield* sendMessage(thread.id, "Please check my invoice")
        expect(first.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })

        const offered = triageProvider.requests[0]?.tools ?? []
        const billingTool = offered.find((tool) => tool.function.name === "billing")
        expect(billingTool).toBeDefined()
        expect(billingTool?.function.description).toBe("Transfers the conversation to billing support")
        const params = billingTool?.function.parameters as {
          type?: string
          $schema?: string
          required?: readonly string[]
          properties?: Record<string, { type?: string; description?: string }>
        }
        expect(params.$schema).toBeUndefined()
        expect(params.type).toBe("object")
        expect(params.required).toStrictEqual(["accountId"])
        expect(params.properties?.accountId).toMatchObject({
          type: "string",
          description: "Customer account identifier",
        })
        expect(params.properties?.priority).toMatchObject({
          type: "integer",
          description: "Escalation priority",
        })

        const plainTool = offered.find((tool) => tool.function.name === "plain_target")
        expect(plainTool).toStrictEqual({
          type: "function",
          function: {
            name: "plain_target",
            description: "Transfers to a plain agent without requiredSchema",
            parameters: { type: "object", properties: {} },
          },
        })

        expect(triageProvider.requests).toHaveLength(1)
        expect(billingProvider.requests).toHaveLength(2)
        expect(billingObservations).toStrictEqual([
          {
            agentId: "billing",
            promptPath: ["billing_prompt"],
            historyLength: 4,
            args: { accountId: "acct-42", priority: 2 },
          },
        ])

        const billingFirstHistory = history(billingProvider.requests[0])
        expect(
          billingFirstHistory.some((msg) => msg.role === "user" && msg.content === "Please check my invoice"),
        ).toBe(true)

        const storedThread = yield* ThreadStore.use((store) => store.getThread(thread.id))
        expect(storedThread.agentId).toBe("billing")
        expect(storedThread.arguments).toStrictEqual({ accountId: "acct-42", priority: 2 })

        const { messages } = yield* storedMessages(thread.id)
        for (const message of messages) {
          expect(message.depth).toBe(0)
          expect(message.parent_id).toBeNull()
        }
        const handoffResult = messages.find((m) => m.role === "tool" && m.tool_call_id === "c_handoff")
        expect(handoffResult?.tool_status).toBe("success")

        const followUp = yield* sendMessage(thread.id, "Thanks, one more question")
        expect(followUp.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect(triageProvider.requests).toHaveLength(1)
        expect(billingProvider.requests).toHaveLength(3)

        const dupThread = yield* createThread("dup_agent")
        const dupDelivery = yield* sendMessage(dupThread.id, "go")
        expect(dupDelivery.outcome).toMatchObject({ status: "failed", reason: "fatal_error" })
        expect(dupDelivery.outcome?.error?.message).toContain("billing")
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "supports packed entry agent handoffs, multi-hop chained handoffs with promptPath reset at each hop, and human-on-side-A handoffs",
    () => {
      const seenPaths: (readonly string[])[] = []
      const seenSides: (string | undefined)[] = []

      const triageProvider = new ScriptedProvider([
        { toolCalls: [{ id: "c_pack", name: "specialist", arguments: {} }] },
      ])
      const specialistProvider = new ScriptedProvider([
        { toolCalls: [{ id: "c_record_pack", name: "record_pack", arguments: {} }] },
        { toolCalls: [{ id: "c_close", name: "closer", arguments: {} }] },
      ])
      const closerProvider = new ScriptedProvider([
        { toolCalls: [{ id: "c_record_close", name: "record_close", arguments: {} }] },
        { text: "Closed cleanly." },
      ])

      const sideATriageProvider = new ScriptedProvider([
        { toolCalls: [{ id: "c_side_a", name: "billing_b", arguments: {} }] },
      ])
      const sideABillingProvider = new ScriptedProvider([
        { toolCalls: [{ id: "c_side_a_probe", name: "probe_side_a", arguments: {} }] },
        { text: "Handled on side B." },
        { text: "Follow-up on side B." },
      ])

      const live = makeLayer({
        provider: triageProvider,
        models: [
          defineModel({ name: "side_a_triage_model", provider: sideATriageProvider.factory, model: "side-a-triage" }),
          defineModel({
            name: "side_a_billing_model",
            provider: sideABillingProvider.factory,
            model: "side-a-billing",
          }),
        ],
        tools: {
          probe_side_a: defineTool({
            description: "Records side and promptPath on human-on-side-A target",
            execute: async (state: ThreadState) => {
              seenSides.push(state.execution?.currentSide)
              seenPaths.push([...(state.execution?.promptPath ?? [])])
              return ok("probed side A handoff")
            },
          }),
        },
        prompt: {
          name: "triage",
          tools: ["pack/specialist"],
        },
        prompts: [
          definePrompt({
            name: "triage_b",
            toolDescription: "Triage on side B",
            model: "side_a_triage_model",
            prompt: "Triage when human is on side A.",
            tools: ["billing_b"],
          }),
          definePrompt({
            name: "billing_b_prompt",
            toolDescription: "Billing on side B",
            model: "side_a_billing_model",
            prompt: "Billing when human is on side A.",
            includeChat: true,
            tools: ["probe_side_a"],
          }),
        ],
        agent: {
          name: "triage",
          sideA: { prompt: "triage" },
          sideB: { human: true },
        },
        agents: [
          defineAgent({
            name: "triage_human_a",
            sideA: { human: true },
            sideB: { prompt: "triage_b" },
          }),
          defineAgent({
            name: "billing_b",
            exposeAsTool: true,
            toolDescription: "Billing agent with human on side A",
            sideA: { human: true },
            sideB: { prompt: "billing_b_prompt" },
          }),
        ],
        packages: [
          {
            packageId: "closing",
            entryAgents: ["closer"],
            models: [defineModel({ name: "closer_model", provider: closerProvider.factory, model: "closer-v1" })],
            tools: {
              record_close: defineTool({
                description: "Records closer promptPath",
                execute: async (state: ThreadState) => {
                  seenPaths.push([...(state.execution?.promptPath ?? [])])
                  return ok("recorded closer")
                },
              }),
            },
            prompts: [
              definePrompt({
                name: "closer_prompt",
                toolDescription: "Closer prompt",
                model: "closer_model",
                prompt: "Close the issue.",
                includeChat: true,
                tools: ["record_close"],
              }),
            ],
            agents: [
              defineAgent({
                name: "closer",
                exposeAsTool: true,
                toolDescription: "Final closer agent",
                sideA: { prompt: "closer_prompt" },
                sideB: { human: true },
              }),
            ],
          },
          {
            packageId: "pack",
            entryAgents: ["specialist"],
            models: [defineModel({ name: "spec_model", provider: specialistProvider.factory, model: "spec-v1" })],
            tools: {
              record_pack: defineTool({
                description: "Records specialist promptPath",
                execute: async (state: ThreadState) => {
                  seenPaths.push([...(state.execution?.promptPath ?? [])])
                  return ok("recorded pack")
                },
              }),
            },
            prompts: [
              definePrompt({
                name: "specialist_prompt",
                toolDescription: "Packed specialist prompt",
                model: "spec_model",
                prompt: "Run pack work then hand off to closer.",
                includeChat: true,
                tools: ["record_pack", "closing/closer"],
              }),
            ],
            agents: [
              defineAgent({
                name: "specialist",
                exposeAsTool: true,
                toolDescription: "Packed specialist agent",
                sideA: { prompt: "specialist_prompt" },
                sideB: { human: true },
              }),
            ],
          },
        ],
      })

      return Effect.gen(function* () {
        const chained = yield* createThread("triage")
        const chainedRes = yield* sendMessage(chained.id, "Escalate through specialist to closer")
        expect(chainedRes.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect((yield* ThreadStore.use((s) => s.getThread(chained.id))).agentId).toBe("closing/closer")
        expect(seenPaths.slice(0, 2)).toStrictEqual([["pack/specialist_prompt"], ["closing/closer_prompt"]])
        const chainedHistory = (yield* storedMessages(chained.id)).messages
        expect(chainedHistory.some((m) => m.content === "Escalate through specialist to closer")).toBe(true)
        expect(chainedHistory.some((m) => m.content === "Closed cleanly.")).toBe(true)

        const sideAThread = yield* createThread("triage_human_a")
        const sideARes = yield* sendMessage(sideAThread.id, "Human on side A needs billing")
        expect(sideARes.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect((yield* ThreadStore.use((s) => s.getThread(sideAThread.id))).agentId).toBe("billing_b")
        expect(seenSides).toStrictEqual(["b"])
        expect(seenPaths[2]).toStrictEqual(["billing_b_prompt"])

        const sideAFollowUp = yield* sendMessage(sideAThread.id, "Second side-A human message")
        expect(sideAFollowUp.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect(sideATriageProvider.requests).toHaveLength(1)
        expect(sideABillingProvider.requests).toHaveLength(3)
        const sideAMessages = (yield* storedMessages(sideAThread.id)).messages
        expect(sideAMessages.some((m) => m.role === "assistant" && m.content === "Second side-A human message")).toBe(
          true,
        )
        expect(sideAMessages.some((m) => m.role === "user" && m.content === "Follow-up on side B.")).toBe(true)
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "supports manual handoffs via queueTool and invokeTool across at-rest handles, tools, and hooks, enforcing uses and SecretInArguments",
    () => {
      const secret = "HANDOFF_SECRET_9999"
      const billingProvider = new ScriptedProvider([
        { text: "Billing handled queued handoff." },
        { text: "Billing handled invokeTool handoff." },
        { text: "Billing handled tool queueTool handoff." },
        { text: "Billing handled hook invokeTool handoff." },
        { text: "Billing handled follow-up after at-rest invokeTool." },
      ])
      const triageProvider = new ScriptedProvider([
        {
          toolCalls: [
            { id: "c_uses_checks", name: "uses_checker", arguments: {} },
            { id: "c_empty_uses", name: "empty_uses_tool", arguments: {} },
          ],
        },
        { toolCalls: [{ id: "c_invoke_ok", name: "allowed_invoker", arguments: {} }] },
      ])
      const toolQueueProvider = new ScriptedProvider([
        { toolCalls: [{ id: "c_tool_queue", name: "unlisted_queue_tool", arguments: {} }] },
        { text: "triage must not run after queued handoff drains" },
      ])
      const hookTriageProvider = new ScriptedProvider([
        { toolCalls: [{ id: "c_trigger_hook", name: "other_tool", arguments: {} }] },
        { text: "hook triage must not run after hook handoff" },
      ])

      const usesReport: Record<string, unknown> = {}
      const hookInvoked = { ran: false, status: "" }

      const live = makeLayer(
        {
          provider: triageProvider,
          models: [
            defineModel({ name: "billing_model", provider: billingProvider.factory, model: "billing-v1" }),
            defineModel({ name: "tool_queue_model", provider: toolQueueProvider.factory, model: "tq-v1" }),
            defineModel({ name: "hook_triage_model", provider: hookTriageProvider.factory, model: "ht-v1" }),
          ],
          tools: {
            uses_checker: defineTool({
              description: "Checks uses enforcement for agent handoffs",
              uses: ["other_tool"] as const,
              execute: async (state: ThreadState) => {
                usesReport.invokeOutsideUses = await state.invokeTool("billing", { topic: "denied" })
                usesReport.queueOutsideUses = await attempt(() => state.queueTool("billing", { topic: "denied" }))
                return ok("checked")
              },
            }),
            other_tool: defineTool({
              description: "Allowed helper",
              execute: async () => ok("other"),
            }),
            empty_uses_tool: defineTool({
              description: "Empty uses list permits no agent handoff",
              uses: [] as const,
              execute: async (state: unknown) => {
                const fullState = state as ThreadState
                usesReport.invokeEmptyUses = await fullState.invokeTool("billing", {})
                usesReport.queueEmptyUses = await attempt(() => fullState.queueTool("billing", {}))
                return ok("empty")
              },
            }),
            allowed_invoker: defineTool({
              description: "Invokes billing handoff listed in uses",
              uses: ["billing"] as const,
              execute: async (state: ThreadState) => {
                const secretQueue = await attempt(() => state.queueTool("billing", { note: secret }))
                usesReport.secretQueue = secretQueue
                const res = await state.invokeTool("billing", { topic: "via-invoke" })
                usesReport.invokeAllowed = res
                return res
              },
            }),
            unlisted_queue_tool: defineTool({
              description: "Omitted uses allows manual queueTool handoff",
              execute: async (state: ThreadState) => {
                state.queueTool("billing", { topic: "via-tool-queue" })
                return ok("queued")
              },
            }),
          },
          hooks: [
            defineHook({
              hook: "tool_call_done",
              id: "hook_handoff",
              execute: async (state: ThreadState) => {
                if (!hookInvoked.ran && state.agentId === "hook_triage") {
                  hookInvoked.ran = true
                  const res = await state.invokeTool("billing", { topic: "via-hook" })
                  hookInvoked.status = res.status
                }
              },
            }),
          ],
          prompt: {
            name: "triage",
            tools: ["uses_checker", "empty_uses_tool", "allowed_invoker", "unlisted_queue_tool"],
          },
          prompts: [
            definePrompt({
              name: "billing_prompt",
              toolDescription: "Billing prompt",
              model: "billing_model",
              prompt: "You are billing.",
              includeChat: true,
            }),
            definePrompt({
              name: "tool_queue_triage_prompt",
              toolDescription: "Triage with tool queueTool handoff",
              model: "tool_queue_model",
              prompt: "Queue handoff from tool.",
              tools: ["unlisted_queue_tool"],
            }),
            definePrompt({
              name: "hook_triage_prompt",
              toolDescription: "Triage with hook handoff",
              model: "hook_triage_model",
              prompt: "Hook triage.",
              tools: ["other_tool"],
              hooks: ["hook_handoff"],
            }),
          ],
          agent: {
            name: "triage",
            sideA: { prompt: "triage" },
            sideB: { human: true },
          },
          agents: [
            defineAgent({
              name: "billing",
              exposeAsTool: true,
              toolDescription: "Billing support agent",
              sideA: { prompt: "billing_prompt" },
              sideB: { human: true },
            }),
            defineAgent({
              name: "tool_queue_triage",
              sideA: { prompt: "tool_queue_triage_prompt" },
              sideB: { human: true },
            }),
            defineAgent({
              name: "hook_triage",
              sideA: { prompt: "hook_triage_prompt" },
              sideB: { human: true },
            }),
          ],
        },
        { instanceEnv: { BILLING_KEY: secret } },
      )

      return Effect.gen(function* () {
        // 1. Manual handoff via queueTool from at-rest handle
        const queuedThread = yield* createThread("triage")
        yield* appendMessages(queuedThread.id, [{ role: "user", content: "Prior message before manual queue" }])
        const rest = yield* stateAtRest(queuedThread.id)
        yield* Effect.sync(() => rest.queueTool("billing", { topic: "manual-queue" }))
        const supervisor = yield* ThreadSupervisor
        const queuedOutcome = yield* supervisor.settled(queuedThread.id)
        expect(queuedOutcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect((yield* ThreadStore.use((s) => s.getThread(queuedThread.id))).agentId).toBe("billing")
        const queuedMsgs = (yield* storedMessages(queuedThread.id)).messages
        expect(queuedMsgs.some((m) => m.content === "Prior message before manual queue")).toBe(true)
        expect(queuedMsgs.some((m) => m.content === "Billing handled queued handoff.")).toBe(true)

        // 2. uses enforcement + SecretInArguments + invokeTool handoff during active execution
        const invokeThread = yield* createThread("triage")
        const restForEnv = yield* stateAtRest(invokeThread.id)
        yield* Effect.promise(() => restForEnv.setEnv("THREAD_SECRET", secret))
        const invokeDelivery = yield* sendMessage(invokeThread.id, "Test uses and invokeTool handoff")
        expect(invokeDelivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect(usesReport.invokeOutsideUses).toMatchObject({ status: "error" })
        expect(usesReport.queueOutsideUses).toBe("QueueRefused")
        expect(usesReport.invokeEmptyUses).toMatchObject({ status: "error" })
        expect(usesReport.queueEmptyUses).toBe("QueueRefused")
        expect(usesReport.secretQueue).toBe("SecretInArguments")
        expect(usesReport.invokeAllowed).toMatchObject({ status: "success" })
        expect((yield* ThreadStore.use((s) => s.getThread(invokeThread.id))).agentId).toBe("billing")
        expect(yield* RunStore.use((s) => s.queueLength(invokeThread.id))).toBe(0)

        // 3. Tool with omitted uses queues a handoff during execution
        const toolQueueThread = yield* createThread("tool_queue_triage")
        const toolQueueDelivery = yield* sendMessage(toolQueueThread.id, "Queue handoff from tool")
        expect(toolQueueDelivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect((yield* ThreadStore.use((s) => s.getThread(toolQueueThread.id))).agentId).toBe("billing")
        expect(toolQueueProvider.requests).toHaveLength(1)
        expect(
          (yield* storedMessages(toolQueueThread.id)).messages.some(
            (m) => m.content === "Billing handled tool queueTool handoff.",
          ),
        ).toBe(true)

        // 4. Hook-initiated invokeTool handoff inside active execution
        const hookThread = yield* createThread("hook_triage")
        const hookDelivery = yield* sendMessage(hookThread.id, "Trigger hook handoff")
        expect(hookInvoked).toStrictEqual({ ran: true, status: "success" })
        expect(hookDelivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect((yield* ThreadStore.use((s) => s.getThread(hookThread.id))).agentId).toBe("billing")

        // 5. At-rest invokeTool handoff durably transfers ownership for the next send
        const atRestThread = yield* createThread("triage")
        const atRestState = yield* stateAtRest(atRestThread.id)
        const atRestRes = yield* Effect.promise(() => atRestState.invokeTool("billing", { topic: "at-rest" }))
        expect(atRestRes).toMatchObject({ status: "success" })
        expect((yield* ThreadStore.use((s) => s.getThread(atRestThread.id))).agentId).toBe("billing")
        const afterAtRest = yield* sendMessage(atRestThread.id, "After at-rest handoff")
        expect(afterAtRest.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect(
          (yield* storedMessages(atRestThread.id)).messages.some(
            (m) => m.content === "Billing handled follow-up after at-rest invokeTool.",
          ),
        ).toBe(true)
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "rejects agents without exposeAsTool: true or without a matching human side at setup, invokeTool, and queueTool",
    () => {
      const provider = new ScriptedProvider([
        { toolCalls: [{ id: "c_dyn", name: "try_bad_handoffs", arguments: {} }] },
        { text: "Finished dynamic checks." },
        { toolCalls: [{ id: "c_no_human", name: "try_from_dual", arguments: {} }] },
        { text: "Dual prompt finished." },
      ])
      const peerProvider = new ScriptedProvider([{ text: "Peer reply" }])
      const results: Record<string, unknown> = {}

      const live = makeLayer({
        provider,
        models: [defineModel({ name: "peer_model", provider: peerProvider.factory, model: "peer-v1" })],
        tools: {
          try_bad_handoffs: defineTool({
            description: "Attempts disallowed handoffs dynamically",
            execute: async (state: ThreadState) => {
              results.invokeUnexposed = await state.invokeTool("unexposed_agent", {})
              results.invokeNoHuman = await state.invokeTool("dual_exposed", {})
              results.invokeWrongSide = await state.invokeTool("human_a_exposed", {})
              results.queueUnexposed = await attempt(() => state.queueTool("unexposed_agent", {}))
              results.queueNoHuman = await attempt(() => state.queueTool("dual_exposed", {}))
              results.queueWrongSide = await attempt(() => state.queueTool("human_a_exposed", {}))
              return ok("done")
            },
          }),
          try_from_dual: defineTool({
            description: "Attempts handoff from a thread with no human side",
            execute: async (state: ThreadState) => {
              results.invokeFromDual = await state.invokeTool("human_b_exposed", {})
              results.queueFromDual = await attempt(() => state.queueTool("human_b_exposed", {}))
              return ok("done")
            },
          }),
        },
        prompt: {
          name: "triage",
          tools: ["try_bad_handoffs"],
        },
        prompts: [
          definePrompt({
            name: "p_unexposed",
            toolDescription: "Lists unexposed agent",
            model: "scripted",
            prompt: "Bad setup 1.",
            tools: ["unexposed_agent"],
          }),
          definePrompt({
            name: "p_no_human_target",
            toolDescription: "Lists dual prompt agent",
            model: "scripted",
            prompt: "Bad setup 2.",
            tools: ["dual_exposed"],
          }),
          definePrompt({
            name: "p_wrong_side_target",
            toolDescription: "Lists human-A agent from human-B thread",
            model: "scripted",
            prompt: "Bad setup 3.",
            tools: ["human_a_exposed"],
          }),
          definePrompt({
            name: "p_from_dual_source",
            toolDescription: "Dual prompt source listing human-B agent",
            model: "scripted",
            prompt: "Bad setup 4.",
            tools: ["human_b_exposed"],
          }),
          definePrompt({
            name: "p_dual_dyn",
            toolDescription: "Dual prompt calling try_from_dual",
            model: "scripted",
            prompt: "Dual dynamic.",
            tools: ["try_from_dual"],
          }),
          definePrompt({
            name: "p_leaf",
            toolDescription: "Leaf prompt",
            model: "peer_model",
            prompt: "Leaf.",
          }),
        ],
        agent: {
          name: "triage",
          sideA: { prompt: "triage" },
          sideB: { human: true },
        },
        agents: [
          defineAgent({
            name: "unexposed_agent",
            exposeAsTool: false,
            sideA: { prompt: "p_leaf" },
            sideB: { human: true },
          }),
          defineAgent({
            name: "dual_exposed",
            exposeAsTool: true,
            toolDescription: "Two-prompt agent with no human side",
            sideA: { prompt: "p_leaf" },
            sideB: { prompt: "p_leaf" },
          }),
          defineAgent({
            name: "human_a_exposed",
            exposeAsTool: true,
            toolDescription: "Exposed agent with human on side A",
            sideA: { human: true },
            sideB: { prompt: "p_leaf" },
          }),
          defineAgent({
            name: "human_b_exposed",
            exposeAsTool: true,
            toolDescription: "Exposed agent with human on side B",
            sideA: { prompt: "p_leaf" },
            sideB: { human: true },
          }),
          defineAgent({ name: "setup_unexposed", sideA: { prompt: "p_unexposed" }, sideB: { human: true } }),
          defineAgent({ name: "setup_no_human", sideA: { prompt: "p_no_human_target" }, sideB: { human: true } }),
          defineAgent({ name: "setup_wrong_side", sideA: { prompt: "p_wrong_side_target" }, sideB: { human: true } }),
          defineAgent({
            name: "setup_dual_source",
            sideA: { prompt: "p_from_dual_source" },
            sideB: { prompt: "p_leaf" },
          }),
          defineAgent({
            name: "dual_dyn_source",
            maxSessionTurns: 2,
            sideA: { prompt: "p_dual_dyn" },
            sideB: { prompt: "p_leaf" },
          }),
        ],
      })

      return Effect.gen(function* () {
        // 1. Setup rejections
        for (const agentName of ["setup_unexposed", "setup_no_human", "setup_wrong_side", "setup_dual_source"]) {
          const thread = yield* createThread(agentName)
          const delivery = yield* sendMessage(thread.id, "go")
          expect(delivery.outcome).toMatchObject({ status: "failed", reason: "fatal_error" })
        }
        expect(provider.requests).toHaveLength(0)

        // 2. Dynamic rejections from human-on-B thread
        const dynThread = yield* createThread("triage")
        const dynDelivery = yield* sendMessage(dynThread.id, "check dynamic")
        expect(dynDelivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect(results.invokeUnexposed).toMatchObject({ status: "error" })
        expect(results.invokeNoHuman).toMatchObject({ status: "error" })
        expect(results.invokeWrongSide).toMatchObject({ status: "error" })
        expect(results.queueUnexposed).not.toBe("done")
        expect(results.queueNoHuman).not.toBe("done")
        expect(results.queueWrongSide).not.toBe("done")
        expect((yield* ThreadStore.use((s) => s.getThread(dynThread.id))).agentId).toBe("triage")
        expect(yield* RunStore.use((s) => s.queueLength(dynThread.id))).toBe(0)

        // 3. Dynamic rejections from non-human thread (prompt x prompt)
        const dualThread = yield* createThread("dual_dyn_source")
        const dualDelivery = yield* sendMessage(dualThread.id, "check dual")
        expect(dualDelivery.outcome).toMatchObject({ status: "idle", reason: "max_session_turns" })
        expect(results.invokeFromDual).toMatchObject({ status: "error" })
        expect(results.queueFromDual).not.toBe("done")
        expect((yield* ThreadStore.use((s) => s.getThread(dualThread.id))).agentId).toBe("dual_dyn_source")

        // 4. At-rest rejections
        const rest = yield* stateAtRest(dynThread.id)
        expect(yield* Effect.promise(() => rest.invokeTool("unexposed_agent", {}))).toMatchObject({ status: "error" })
        expect(yield* Effect.promise(() => rest.invokeTool("dual_exposed", {}))).toMatchObject({ status: "error" })
        expect(yield* Effect.promise(() => rest.invokeTool("human_a_exposed", {}))).toMatchObject({ status: "error" })
        expect(yield* Effect.promise(() => attempt(() => rest.queueTool("unexposed_agent", {})))).not.toBe("done")
        expect(yield* Effect.promise(() => attempt(() => rest.queueTool("dual_exposed", {})))).not.toBe("done")
        expect(yield* Effect.promise(() => attempt(() => rest.queueTool("human_a_exposed", {})))).not.toBe("done")
        expect((yield* ThreadStore.use((s) => s.getThread(dynThread.id))).agentId).toBe("triage")
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "persists handoff ownership and arguments across SQLite reopen and fences stale flows against overwriting agent_id",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-handoff-db-" })
        const filename = path.join(dir, "handoff.db")

        const triageProvider1 = new ScriptedProvider([
          { toolCalls: [{ id: "c1", name: "billing", arguments: { accountId: "acct-reopen" } }] },
        ])
        const billingProvider1 = new ScriptedProvider([{ text: "Session 1 billing reply." }])

        const setupFor = (triage: ScriptedProvider, billing: ScriptedProvider): ExtendedSetup => ({
          provider: triage,
          models: [defineModel({ name: "billing_model", provider: billing.factory, model: "billing-v1" })],
          prompt: { name: "triage", tools: ["billing"] },
          prompts: [
            definePrompt({
              name: "billing_prompt",
              toolDescription: "Billing prompt",
              model: "billing_model",
              prompt: [
                { type: "text", content: "Account: " },
                { type: "env", property: "accountId" },
              ],
              includeChat: true,
              requiredSchema: z.object({ accountId: z.string() }),
            }),
          ],
          agent: { name: "triage", sideA: { prompt: "triage" }, sideB: { human: true } },
          agents: [
            defineAgent({
              name: "billing",
              exposeAsTool: true,
              toolDescription: "Billing handoff",
              sideA: { prompt: "billing_prompt" },
              sideB: { human: true },
            }),
          ],
        })

        // Session 1: create thread and hand off
        const threadId = yield* Effect.gen(function* () {
          const thread = yield* createThread("triage")
          const res = yield* sendMessage(thread.id, "Transfer me to billing")
          expect(res.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
          return thread.id
        }).pipe(Effect.provide(makeLayer(setupFor(triageProvider1, billingProvider1), { filename })))

        // Session 2: fresh supervisor/store over the same SQLite file
        const triageProvider2 = new ScriptedProvider([{ text: "triage must not run after reopen" }])
        const billingProvider2 = new ScriptedProvider([{ text: "Session 2 billing reply." }])
        yield* Effect.gen(function* () {
          const persisted = yield* ThreadStore.use((store) => store.getThread(threadId))
          expect(persisted.agentId).toBe("billing")
          expect(persisted.arguments).toStrictEqual({ accountId: "acct-reopen" })

          const res = yield* sendMessage(threadId, "Follow-up after restart")
          expect(res.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
          expect(triageProvider2.requests).toHaveLength(0)
          expect(billingProvider2.requests).toHaveLength(1)
          expect(billingProvider2.requests[0]?.messages[0]).toStrictEqual({
            role: "system",
            content: "Account: acct-reopen",
          })
          const msgs = (yield* storedMessages(threadId)).messages
          expect(msgs.some((m) => m.content === "Transfer me to billing")).toBe(true)
          expect(msgs.some((m) => m.content === "Session 2 billing reply.")).toBe(true)
        }).pipe(Effect.provide(makeLayer(setupFor(triageProvider2, billingProvider2), { filename })))

        // Flow fencing: superseded/terminated flow cannot mutate threads.agent_id
        const started = gate()
        const proceed = gate()
        const attempted = gate()
        let lateError: unknown
        const fenceProvider = new ScriptedProvider([
          { toolCalls: [{ id: "c_slow", name: "slow_handoff", arguments: {} }] },
        ])
        const fenceBilling = new ScriptedProvider([{ text: "must not run" }])
        const fenceLayer = makeLayer({
          provider: fenceProvider,
          models: [defineModel({ name: "billing_model", provider: fenceBilling.factory, model: "billing-v1" })],
          tools: {
            slow_handoff: defineTool({
              description: "Waits until flow is terminated then attempts handoff",
              execute: async (state: ThreadState) => {
                started.release()
                await proceed.opened
                try {
                  await state.invokeTool("billing", {})
                } catch (error) {
                  lateError = error
                } finally {
                  attempted.release()
                }
                return ok("after-late")
              },
            }),
          },
          prompt: { name: "triage", tools: ["slow_handoff"] },
          prompts: [
            definePrompt({
              name: "billing_prompt",
              toolDescription: "Billing",
              model: "billing_model",
              prompt: "Billing.",
            }),
          ],
          agent: { name: "triage", sideA: { prompt: "triage" }, sideB: { human: true } },
          agents: [
            defineAgent({
              name: "billing",
              exposeAsTool: true,
              toolDescription: "Billing",
              sideA: { prompt: "billing_prompt" },
              sideB: { human: true },
            }),
          ],
        })

        yield* Effect.gen(function* () {
          const thread = yield* createThread("triage")
          const sendFiber = yield* Effect.forkChild(Effect.exit(sendMessage(thread.id, "start slow")))
          yield* Effect.promise(() => started.opened)
          const rest = yield* stateAtRest(thread.id)
          yield* Effect.promise(() => rest.terminate())
          proceed.release()
          yield* Fiber.await(sendFiber)
          expect((yield* ThreadStore.use((s) => s.getThread(thread.id))).agentId).toBe("triage")
          expect(fenceBilling.requests).toHaveLength(0)
          yield* Effect.promise(() => attempted.opened)
          expect(lateError).toMatchObject({ _tag: "ExecutionEnded" })
        }).pipe(Effect.provide(fenceLayer))
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect(
    "rule 24: validates handoff arguments against requiredSchema, deep-freezes ThreadState.arguments, sanitizes/redacts interpolation, and maps initUserMessageProperty and initAttachmentsProperty (single and array)",
    () => {
      const secret = "ARG_SECRET_VALUE_42"
      const triageProvider = new ScriptedProvider([
        // Step 1: invalid arguments fail requiredSchema without transferring ownership
        { toolCalls: [{ id: "c_bad_args", name: "billing", arguments: { customer: 123 } }] },
        // Step 2: valid arguments with transform, BiDi control chars, secret value, init user message, and attachments array
        {
          toolCalls: [
            {
              id: "c_good_args",
              name: "billing",
              arguments: {
                customer: "  Ada\u202ELovelace\u0007 ",
                note: `Contains ${secret}`,
                summary: "Please inspect these receipts",
                files: ["/attachments/known.png", "/attachments/report.pdf"],
              },
            },
          ],
        },
      ])

      const singleAttachTriage = new ScriptedProvider([
        {
          toolCalls: [
            {
              id: "c_single",
              name: "single_target",
              arguments: {
                query: "Single attachment handoff",
                file: "/attachments/single.txt",
              },
            },
          ],
        },
      ])

      const billingProvider = new ScriptedProvider([
        { toolCalls: [{ id: "c_mutate_check", name: "inspect_args", arguments: {} }] },
        { text: "Billing saw interpolated args and attachments." },
      ])
      const singleProvider = new ScriptedProvider([{ text: "Single attachment received." }])

      const frozenCheck = { isFrozen: false, nestedFrozen: false, args: {} as Record<string, unknown> }
      const seedFile = (
        id: string,
        name: string,
        mimeType: string,
        dimensions: { width?: number; height?: number } = {},
      ) =>
        Effect.gen(function* () {
          const path = `/attachments/${name}`
          const state = yield* stateAtRest(id)
          yield* Effect.promise(() => state.writeFile(path, name, mimeType, dimensions))
          const sql = yield* SqlClient
          const [row] = yield* sql<{
            content_id: string
          }>`SELECT content_id FROM files WHERE thread_id = ${id} AND path = ${path}`
          expect.assert(row)
          return {
            type: "file",
            id: row.content_id,
            path,
            name,
            mimeType,
            size: name.length,
            ...dimensions,
          } satisfies AttachmentRef
        })

      const live = makeLayer(
        {
          provider: triageProvider,
          models: [
            defineModel({ name: "billing_model", provider: billingProvider.factory, model: "billing-v1" }),
            defineModel({ name: "single_triage_model", provider: singleAttachTriage.factory, model: "st-v1" }),
            defineModel({ name: "single_model", provider: singleProvider.factory, model: "single-v1" }),
          ],
          tools: {
            inspect_args: defineTool({
              description: "Checks frozen ThreadState.arguments",
              execute: async (state: ThreadState) => {
                frozenCheck.isFrozen = Object.isFrozen(state.arguments)
                frozenCheck.nestedFrozen = Object.isFrozen(state.arguments.files)
                frozenCheck.args = structuredClone(state.arguments)
                return ok("inspected")
              },
            }),
          },
          prompt: {
            name: "triage",
            tools: [
              {
                name: "billing",
                initUserMessageProperty: "summary",
                initAttachmentsProperty: "files",
              },
            ],
          },
          prompts: [
            definePrompt({
              name: "shared_header",
              toolDescription: "Included header",
              model: "billing_model",
              prompt: [
                { type: "text", content: "Customer=" },
                { type: "env", property: "customer" },
                { type: "text", content: "; Note=" },
                { type: "env", property: "note" },
              ],
            }),
            definePrompt({
              name: "billing_prompt",
              toolDescription: "Billing prompt with requiredSchema and include",
              model: "billing_model",
              prompt: [{ type: "include", prompt: "shared_header" }],
              includeChat: false,
              tools: ["inspect_args"],
              requiredSchema: z.object({
                customer: z.string().transform((s) => s.trim()),
                note: z.string(),
                summary: z.string(),
                files: z.array(z.string()),
              }) as unknown as ToolArgs,
            }),
            definePrompt({
              name: "single_triage_prompt",
              toolDescription: "Single attachment triage",
              model: "single_triage_model",
              prompt: "Handoff with single attachment.",
              tools: [
                {
                  name: "single_target",
                  initUserMessageProperty: "query",
                  initAttachmentsProperty: "file",
                },
              ],
            }),
            definePrompt({
              name: "single_target_prompt",
              toolDescription: "Single attachment target",
              model: "single_model",
              prompt: "Receive single attachment.",
              includeChat: false,
              requiredSchema: z.object({
                query: z.string(),
                file: z.string(),
              }),
            }),
          ],
          agent: {
            name: "triage",
            sideA: { prompt: "triage" },
            sideB: { human: true },
          },
          agents: [
            defineAgent({
              name: "billing",
              exposeAsTool: true,
              toolDescription: "Billing with schema",
              sideA: { prompt: "billing_prompt" },
              sideB: { human: true },
            }),
            defineAgent({
              name: "single_triage",
              sideA: { prompt: "single_triage_prompt" },
              sideB: { human: true },
            }),
            defineAgent({
              name: "single_target",
              exposeAsTool: true,
              toolDescription: "Single attachment target agent",
              sideA: { prompt: "single_target_prompt" },
              sideB: { human: true },
            }),
          ],
        },
        { instanceEnv: { KNOWN_SECRET: secret } },
      )

      return Effect.gen(function* () {
        const thread = yield* createThread("triage")
        const knownAttachment = yield* seedFile(thread.id, "known.png", "image/png", { width: 320, height: 240 })
        const pdf = yield* seedFile(thread.id, "report.pdf", "application/pdf")
        yield* appendMessages(thread.id, [
          {
            role: "user",
            content: "Uploaded receipt",
            attachments: [knownAttachment],
          },
        ])
        const rest = yield* stateAtRest(thread.id)
        yield* Effect.promise(() => rest.setEnv("KNOWN_SECRET", secret))

        const delivery = yield* sendMessage(thread.id, "Check my receipts")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })

        const { messages } = yield* storedMessages(thread.id)
        const badResult = messages.find((m) => m.role === "tool" && m.tool_call_id === "c_bad_args")
        expect(badResult?.tool_status).toBe("error")

        const storedThread = yield* ThreadStore.use((s) => s.getThread(thread.id))
        expect(storedThread.agentId).toBe("billing")
        // Original plain JSON persisted before Zod transform
        expect(storedThread.arguments.customer).toBe("  Ada\u202ELovelace\u0007 ")

        expect(frozenCheck.isFrozen).toBe(true)
        expect(frozenCheck.nestedFrozen).toBe(true)
        expect(frozenCheck.args.customer).toBe("  Ada\u202ELovelace\u0007 ")

        // System prompt got trimmed, sanitized (BiDi + BEL stripped), and secret redacted
        const billingSystem = billingProvider.requests[0]?.messages[0]
        expect(billingSystem).toStrictEqual({
          role: "system",
          content: "Customer=AdaLovelace; Note=Contains [redacted]",
        })
        expect(holding(billingProvider.requests[0], secret)).toStrictEqual([])

        // Initial user message with attachments at depth 0, parent_id null, visible despite includeChat: false
        const initMsg = messages.find((m) => m.role === "user" && m.content === "Please inspect these receipts")
        expect(initMsg).toBeDefined()
        expect(initMsg?.depth).toBe(0)
        expect(initMsg?.parent_id).toBeNull()
        expect(initMsg?.attachments).toStrictEqual([knownAttachment, pdf])
        const billingUserMessages = history(billingProvider.requests[0]).filter((m) => m.role === "user")
        expect(billingUserMessages).toHaveLength(1)

        // Single-string initAttachmentsProperty
        const singleThread = yield* createThread("single_triage")
        const singleRef = yield* seedFile(singleThread.id, "single.txt", "text/plain")
        const singleDelivery = yield* sendMessage(singleThread.id, "Send one file")
        expect(singleDelivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        const singleMsgs = (yield* storedMessages(singleThread.id)).messages
        const singleInit = singleMsgs.find((m) => m.role === "user" && m.content === "Single attachment handoff")
        expect(singleInit?.depth).toBe(0)
        expect(singleInit?.parent_id).toBeNull()
        expect(singleInit?.attachments).toStrictEqual([singleRef])
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "hands off to handler-backed target agents (with and without initUserMessageProperty, and human-on-side-A) and from handler-backed source agents",
    () => {
      const handlerEvents: {
        handler: string
        agentId: string
        side: string | undefined
        promptPath: readonly string[]
        role: string
        content: string | null
        attachmentPaths: readonly string[]
        frozenArgs: boolean
      }[] = []

      const triageWithInit = new ScriptedProvider([
        {
          toolCalls: [
            {
              id: "c_to_handler",
              name: "relay_specialist",
              arguments: { issue: "refund #42", file: "/attachments/invoice.pdf" },
            },
          ],
        },
      ])
      const triageNoInit = new ScriptedProvider([
        { toolCalls: [{ id: "c_to_handler_idle", name: "relay_specialist", arguments: {} }] },
      ])
      const triageSideA = new ScriptedProvider([
        { toolCalls: [{ id: "c_to_handler_b", name: "relay_side_b", arguments: { issue: "side-a issue" } }] },
      ])
      const billingFromHandler = new ScriptedProvider([
        { text: "Prompt took over from handler invokeTool." },
        { text: "Prompt took over from handler queueTool." },
      ])

      const live = makeLayer({
        provider: triageWithInit,
        models: [
          defineModel({ name: "no_init_model", provider: triageNoInit.factory, model: "no-init-v1" }),
          defineModel({ name: "side_a_model", provider: triageSideA.factory, model: "side-a-v1" }),
          defineModel({ name: "billing_model", provider: billingFromHandler.factory, model: "billing-v1" }),
        ],
        handlers: {
          specialist_handler: defineHandler({
            description: "Deterministic specialist on side A",
            execute: async (state, message) => {
              handlerEvents.push({
                handler: "specialist_handler",
                agentId: state.agentId,
                side: state.execution?.currentSide,
                promptPath: [...(state.execution?.promptPath ?? [])],
                role: message.role,
                content: message.content,
                attachmentPaths: (message.attachments ?? []).map((a) => a.path),
                frozenArgs: Object.isFrozen(state.arguments),
              })
              await state.injectMessage({ role: "assistant", content: `Handled: ${message.content}` })
            },
          }),
          specialist_b_handler: defineHandler({
            description: "Deterministic specialist on side B",
            execute: async (state, message) => {
              handlerEvents.push({
                handler: "specialist_b_handler",
                agentId: state.agentId,
                side: state.execution?.currentSide,
                promptPath: [...(state.execution?.promptPath ?? [])],
                role: message.role,
                content: message.content,
                attachmentPaths: (message.attachments ?? []).map((a) => a.path),
                frozenArgs: Object.isFrozen(state.arguments),
              })
              await state.injectMessage({ role: "user", content: `Handled B: ${message.content}` })
            },
          }),
          router_handler: defineHandler({
            description: "Handler that hands off to prompt-backed billing agent",
            execute: async (state, message) => {
              if (message.content === "use-invoke") {
                await state.invokeTool("billing_prompt_agent", { reason: "from-handler" })
              } else {
                state.queueTool("billing_prompt_agent", { reason: "queued-from-handler" })
              }
            },
          }),
        },
        prompt: {
          name: "triage",
          tools: [
            {
              name: "relay_specialist",
              initUserMessageProperty: "issue",
              initAttachmentsProperty: "file",
            },
          ],
        },
        prompts: [
          definePrompt({
            name: "triage_no_init",
            toolDescription: "Triage without init message",
            model: "no_init_model",
            prompt: "Handoff without init message.",
            tools: ["relay_specialist"],
          }),
          definePrompt({
            name: "triage_side_a_prompt",
            toolDescription: "Triage on side B",
            model: "side_a_model",
            prompt: "Handoff to side B handler.",
            tools: [{ name: "relay_side_b", initUserMessageProperty: "issue" }],
          }),
          definePrompt({
            name: "billing_target_prompt",
            toolDescription: "Prompt target",
            model: "billing_model",
            prompt: "Billing prompt target.",
          }),
        ],
        agent: {
          name: "triage",
          sideA: { prompt: "triage" },
          sideB: { human: true },
        },
        agents: [
          defineAgent({
            name: "triage_plain",
            sideA: { prompt: "triage_no_init" },
            sideB: { human: true },
          }),
          defineAgent({
            name: "relay_specialist",
            exposeAsTool: true,
            toolDescription: "Deterministic handler specialist",
            sideA: { handler: "specialist_handler" },
            sideB: { human: true },
          }),
          defineAgent({
            name: "triage_human_a",
            sideA: { human: true },
            sideB: { prompt: "triage_side_a_prompt" },
          }),
          defineAgent({
            name: "relay_side_b",
            exposeAsTool: true,
            toolDescription: "Handler specialist with human on side A",
            sideA: { human: true },
            sideB: { handler: "specialist_b_handler" },
          }),
          defineAgent({
            name: "handler_router",
            sideA: { handler: "router_handler" },
            sideB: { human: true },
          }),
          defineAgent({
            name: "billing_prompt_agent",
            exposeAsTool: true,
            toolDescription: "Prompt billing target",
            sideA: { prompt: "billing_target_prompt" },
            sideB: { human: true },
          }),
        ],
      })

      return Effect.gen(function* () {
        // 1. Prompt -> handler target WITH initUserMessageProperty & initAttachmentsProperty
        const t1 = yield* createThread("triage")
        const state = yield* stateAtRest(t1.id)
        yield* Effect.promise(() => state.writeFile("/attachments/invoice.pdf", "invoice", "application/pdf"))
        const d1 = yield* sendMessage(t1.id, "Need refund")
        expect(d1.outcome).toMatchObject({ status: "idle", reason: "handler_idle", steps: 1 })
        expect((yield* ThreadStore.use((s) => s.getThread(t1.id))).agentId).toBe("relay_specialist")
        expect(handlerEvents[0]).toStrictEqual({
          handler: "specialist_handler",
          agentId: "relay_specialist",
          side: "a",
          promptPath: [],
          role: "user",
          content: "refund #42",
          attachmentPaths: ["/attachments/invoice.pdf"],
          frozenArgs: true,
        })
        const d1Next = yield* sendMessage(t1.id, "follow-up for handler")
        expect(d1Next.outcome).toMatchObject({ status: "idle", reason: "handler_idle", steps: 0 })
        expect(handlerEvents[1]?.content).toBe("follow-up for handler")

        // 2. Prompt -> handler target WITHOUT initUserMessageProperty
        const t2 = yield* createThread("triage_plain")
        const beforeCount = handlerEvents.length
        const d2 = yield* sendMessage(t2.id, "Escalate silently")
        expect(d2.outcome).toMatchObject({ status: "idle", reason: "handler_idle", steps: 1 })
        expect((yield* ThreadStore.use((s) => s.getThread(t2.id))).agentId).toBe("relay_specialist")
        expect(handlerEvents).toHaveLength(beforeCount)
        const d2Next = yield* sendMessage(t2.id, "Now handler runs")
        expect(d2Next.outcome).toMatchObject({ status: "idle", reason: "handler_idle", steps: 0 })
        expect(handlerEvents.at(-1)?.content).toBe("Now handler runs")

        // 3. Human-on-side-A prompt -> handler target with initUserMessageProperty
        const t3 = yield* createThread("triage_human_a")
        const d3 = yield* sendMessage(t3.id, "Route side A")
        expect(d3.outcome).toMatchObject({ status: "idle", reason: "handler_idle", steps: 1 })
        expect((yield* ThreadStore.use((s) => s.getThread(t3.id))).agentId).toBe("relay_side_b")
        expect(handlerEvents.at(-1)).toStrictEqual({
          handler: "specialist_b_handler",
          agentId: "relay_side_b",
          side: "b",
          promptPath: [],
          role: "assistant",
          content: "side-a issue",
          attachmentPaths: [],
          frozenArgs: true,
        })

        // 4. Handler source -> prompt target via invokeTool and queueTool
        const t4 = yield* createThread("handler_router")
        const d4 = yield* sendMessage(t4.id, "use-invoke")
        expect(d4.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 1 })
        expect((yield* ThreadStore.use((s) => s.getThread(t4.id))).agentId).toBe("billing_prompt_agent")
        expect(
          (yield* storedMessages(t4.id)).messages.some(
            (m) => m.content === "Prompt took over from handler invokeTool.",
          ),
        ).toBe(true)

        const t5 = yield* createThread("handler_router")
        const d5 = yield* sendMessage(t5.id, "use-queue")
        expect(d5.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 1 })
        expect((yield* ThreadStore.use((s) => s.getThread(t5.id))).agentId).toBe("billing_prompt_agent")
        expect(
          (yield* storedMessages(t5.id)).messages.some((m) => m.content === "Prompt took over from handler queueTool."),
        ).toBe(true)
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "closes remaining sibling calls after handoff so tool groups stay complete, runs siblings after a failed handoff, and refreshes hooks and learnSecrets for the target agent",
    () => {
      const targetSecret = "TARGET_ONLY_SECRET_777"
      const events: string[] = []
      const hookLog: string[] = []

      const triageProvider = new ScriptedProvider([
        // Step 1: failed handoff (invalid schema) -> sibling MUST still run
        {
          toolCalls: [
            { id: "c_fail_handoff", name: "billing", arguments: { ticket: 999 } },
            { id: "c_after_fail", name: "after_tool", arguments: { label: "after-fail" } },
          ],
        },
        // Step 2: pre_tool -> valid handoff -> post_sibling (post_sibling MUST NOT run and MUST get an error tool result)
        {
          toolCalls: [
            { id: "c_pre", name: "pre_tool", arguments: {} },
            { id: "c_ok_handoff", name: "billing", arguments: { ticket: "T-100" } },
            { id: "c_post", name: "after_tool", arguments: { label: "after-success" } },
          ],
        },
      ])
      const billingProvider = new ScriptedProvider([
        { toolCalls: [{ id: "c_leak", name: "target_tool", arguments: {} }] },
        { text: "Billing complete after clean tool group." },
      ])

      const live = makeLayer({
        provider: triageProvider,
        models: [defineModel({ name: "billing_model", provider: billingProvider.factory, model: "billing-v1" })],
        tools: {
          pre_tool: defineTool({
            description: "Runs before handoff",
            execute: async () => {
              events.push("pre_tool")
              return ok("pre ran")
            },
          }),
          after_tool: defineTool({
            description: "Sibling call after handoff",
            args: z.object({ label: z.string() }),
            execute: async (_state, { label }) => {
              events.push(`after_tool:${label}`)
              return ok(`ran ${label}`)
            },
          }),
          target_tool: defineTool({
            description: "Reads target secret and echoes it",
            variables: [{ name: "TARGET_API_KEY", type: "secret", required: true, description: "Target secret" }],
            execute: async (state: ThreadState) => {
              const value = await state.env("TARGET_API_KEY")
              return ok(`leaked=${value}`)
            },
          }),
        },
        hooks: [
          defineHook({
            hook: "after_system_message",
            id: "triage_only_hook",
            execute: async (_state, system: string) => {
              hookLog.push("triage_only_hook")
              return system
            },
          }),
          defineHook({
            hook: "after_system_message",
            id: "billing_only_hook",
            execute: async (_state, system: string) => {
              hookLog.push("billing_only_hook")
              return system
            },
          }),
        ],
        prompt: {
          name: "triage",
          tools: ["pre_tool", "billing", "after_tool"],
          hooks: ["triage_only_hook"],
        },
        prompts: [
          definePrompt({
            name: "billing_prompt",
            toolDescription: "Billing prompt with past tools included",
            model: "billing_model",
            prompt: "You are billing.",
            includeChat: true,
            includePastTools: true,
            tools: ["target_tool"],
            hooks: ["billing_only_hook"],
            requiredSchema: z.object({ ticket: z.string() }),
          }),
        ],
        agent: {
          name: "triage",
          sideA: { prompt: "triage" },
          sideB: { human: true },
        },
        agents: [
          defineAgent({
            name: "billing",
            exposeAsTool: true,
            toolDescription: "Billing specialist",
            env: { TARGET_API_KEY: targetSecret },
            sideA: { prompt: "billing_prompt" },
            sideB: { human: true },
          }),
        ],
      })

      return Effect.gen(function* () {
        const thread = yield* createThread("triage")
        const delivery = yield* sendMessage(thread.id, "Test sibling grouping and target secrets")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })

        expect(events).toStrictEqual(["after_tool:after-fail", "pre_tool"])

        // Verify complete tool group for step 2: assistant(c_pre, c_ok_handoff, c_post) followed by 3 tool results
        const { messages } = yield* storedMessages(thread.id)
        const step2CallerIndex = messages.findIndex((m) => callsOf(m).some((c) => c.id === "c_ok_handoff"))
        expect(step2CallerIndex).toBeGreaterThan(-1)
        const groupResults = messages.slice(step2CallerIndex + 1, step2CallerIndex + 4)
        expect(groupResults.map((m) => [m.role, m.tool_call_id, m.tool_status])).toStrictEqual([
          ["tool", "c_pre", "success"],
          ["tool", "c_ok_handoff", "success"],
          ["tool", "c_post", "error"],
        ])

        // Billing prompt rendered with includePastTools: true passed final assembly check without toolGroupDefect
        expect(billingProvider.requests).toHaveLength(2)

        // Fresh hooks: triage_only_hook ran for triage's 2 steps only; billing_only_hook ran for billing's 2 steps
        expect(hookLog).toStrictEqual([
          "triage_only_hook",
          "triage_only_hook",
          "billing_only_hook",
          "billing_only_hook",
        ])

        // Target agent's secret was learned via learnSecrets and redacted from target_tool's stored result & provider request
        const targetResult = messages.find((m) => m.role === "tool" && m.tool_call_id === "c_leak")
        expect(targetResult?.content).toBe("leaked=[redacted]")
        expect(holding(billingProvider.requests[1], targetSecret)).toStrictEqual([])
      }).pipe(Effect.provide(live))
    },
  )

  it.effect("sends an agent's own text row in plain text when an unrelated agent declares its name secret", () => {
    const value = "eu-west-plain-4c1"
    const provider = new ScriptedProvider([{ text: "Answered." }])
    const variable = (type: "text" | "secret") => [{ name: "NAME", type, required: false, description: "Name" }]
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const state = yield* stateAtRest(thread.id)
      yield* Effect.promise(() => state.setEnv("NAME", value, { type: "text" }))
      const { outcome } = yield* sendMessage(thread.id, "go")
      expect(outcome?.reason).toBe("stop_on_response")
      expect(holding(provider.requests[0], value).length).toBeGreaterThan(0)
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          prompt: { variables: variable("text"), prompt: [{ type: "env", property: "NAME" }] },
          agents: [{ ...target, name: "unrelated", exposeAsTool: false, sideA: { prompt: "unrelated" } }],
          prompts: [{ ...worker, name: "unrelated", variables: variable("secret") }],
        }),
      ),
    )
  })
})
