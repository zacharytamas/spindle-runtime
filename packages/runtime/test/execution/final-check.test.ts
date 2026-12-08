/* oxlint-disable vitest/max-expects -- Each test here asserts several facets of one run that a spec rule groups together. */
import { describe, expect, it } from "@effect/vitest"
import { defineHook, defineTool, ProviderError } from "@standardagents/spec"
import type { LLMMessage, ProviderRequest, ThreadState } from "@standardagents/spec"
import { ConfigProvider, Effect, Layer } from "effect"
import { z } from "zod"
import { holding, ok, project } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import type { ScriptStep } from "#conformance/ScriptedProvider.ts"
import type { ExecutionEvent } from "#runtime/execution/step.ts"
import { layer as supervisorLayer } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage } from "#runtime/execution/trigger.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { external } from "#runtime/store/model.ts"
import { registryOf } from "#runtime/test/spindle-driver.ts"
import { inMemory, storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const makeLayer = (setup: Setup, instanceEnv: Readonly<Record<string, string>> = {}) =>
  Layer.mergeAll(registryOf(project(setup)), Layer.provideMerge(supervisorLayer(), inMemory)).pipe(
    Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromEnvRecord(instanceEnv))),
  )

describe("Final assembly check and provider boundary (M2b-2)", () => {
  it.effect(
    "rules 1, 3, 6: redacts eligible secrets across all four roles before observe and dispatch while preserving binary payloads, encrypted reasoning, identifiers, static tools, and model",
    () => {
      const secret = "sk-final-98765432"
      const shortSecret = "short07"
      const observed: ProviderRequest[] = []

      const hooks = [
        defineHook({
          hook: "after_system_message",
          id: "sys_hook",
          execute: async (state, system) => {
            const s = await state.env("LONG_SEC")
            const sh = await state.env("SHORT_SEC")
            return `${system} sys=${s} short=${sh}`
          },
        }),
        defineHook({
          hook: "prefilter_llm_history",
          id: "prefilter_all_roles",
          execute: async (state, messages) => {
            const s = await state.env("LONG_SEC")
            const sh = await state.env("SHORT_SEC")
            const synthetic: LLMMessage[] = [
              ...messages,
              { role: "system", content: `extra-sys=${s} short=${sh}` },
              { role: "user", content: `user-text=${s} short=${sh}` },
              {
                role: "user",
                content: [
                  { type: "text", text: `part-text=${s} short=${sh}`, annotation: "local" },
                  { type: "file", mediaType: "text/plain", data: `DATA:text/plain;name=${s}` },
                  {
                    type: "image_url",
                    image_url: { url: `https://example.com/${s}/img.png?k=${sh}`, detail: "high", annotation: "local" },
                  },
                  {
                    type: "image",
                    data: `DaTa:image/png;name=${s};base64,${s}`,
                    mediaType: `image/${s}`,
                    detail: "low",
                  },
                  {
                    type: "file",
                    data: `data:application/pdf;label=${s};base64,${s}`,
                    mediaType: `application/${s}`,
                    filename: `report-${s}-${sh}.pdf`,
                  },
                ],
              },
              {
                role: "assistant",
                content: `asst-text=${s} short=${sh}`,
                reasoning_content: `asst-reason=${s} short=${sh}`,
                reasoning_details: [
                  { type: "text", text: `detail-text=${s} short=${sh}` },
                  { type: "summary", text: `detail-summary=${s} short=${sh}` },
                  {
                    type: "encrypted",
                    data: `enc-opaque-${s}`,
                    text: s,
                    id: "rs-1",
                    format: "v1",
                    annotation: "local",
                  },
                ],
                tool_calls: [
                  {
                    id: s,
                    type: "function",
                    function: {
                      name: s,
                      arguments: JSON.stringify({ [s]: s, nested: [`v=${s}`, sh], short: sh }),
                    },
                    extra_content: { [s]: `extra=${s}`, short: sh },
                  },
                ],
              },
              {
                role: "tool",
                tool_call_id: s,
                name: s,
                content: [
                  { type: "text", text: `tool-part=${s} short=${sh}` },
                  { type: "image_url", image_url: { url: `https://cdn.example.com/${s}/t.png` } },
                  {
                    type: "image",
                    data: `data:image/webp;tag=${s};base64,${s}`,
                    mediaType: `image/${s}`,
                  },
                  {
                    type: "file",
                    data: `data:text/plain;owner=${s};base64,${s}`,
                    mediaType: `text/${s}`,
                    filename: `tool-${s}.txt`,
                  },
                ],
              },
              {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "err-call-1",
                    type: "function",
                    function: { name: "helper", arguments: "{}" },
                  },
                ],
              },
              {
                role: "tool",
                tool_call_id: "err-call-1",
                name: "helper",
                tool_status: "error",
                content: `tool-err=${s} short=${sh}`,
              },
            ]
            return synthetic
          },
        }),
      ]

      const tools = {
        helper: defineTool({
          description: `Static description mentioning ${secret}`,
          variables: [
            { name: "LONG_SEC", type: "secret", required: true, description: "Long secret" },
            { name: "SHORT_SEC", type: "secret", required: true, description: "Short secret" },
          ],
          execute: async () => ok("unused"),
        }),
      }
      const provider = new ScriptedProvider([{ text: "done" }])
      const live = makeLayer(
        {
          provider,
          tools,
          hooks,
          model: { model: `model-${secret}` },
          prompt: { hooks: ["sys_hook", "prefilter_all_roles"] },
        },
        { LONG_SEC: secret, SHORT_SEC: shortSecret },
      )

      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const delivery = yield* sendMessage(thread.id, "go", {
          observe: (event: ExecutionEvent) =>
            Effect.sync(() => {
              if (event.type === "request") {
                const { signal, ...data } = event.request
                observed.push({ ...structuredClone(data), ...(signal && { signal }) })
              }
            }),
        })
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 1 })
        expect(provider.requests).toHaveLength(1)
        expect(observed).toHaveLength(1)

        for (const req of [observed[0], provider.requests[0]]) {
          expect(req).toBeDefined()
          expect(req?.model).toBe(`model-${secret}`)
          expect(req?.tools?.[0]?.function.description).toBe(`Static description mentioning ${secret}`)

          const msgs = req?.messages ?? []
          expect(msgs[0]).toStrictEqual({
            role: "system",
            content: `You are a test assistant. sys=[redacted] short=${shortSecret}`,
          })
          expect(msgs[2]).toStrictEqual({
            role: "system",
            content: `extra-sys=[redacted] short=${shortSecret}`,
          })
          expect(msgs[3]).toStrictEqual({
            role: "user",
            content: `user-text=[redacted] short=${shortSecret}`,
          })
          expect(msgs[4]).toStrictEqual({
            role: "user",
            content: [
              { type: "text", text: `part-text=[redacted] short=${shortSecret}` },
              { type: "file", mediaType: "text/plain", data: "DATA:text/plain;name=[redacted]" },
              {
                type: "image_url",
                image_url: { url: `https://example.com/[redacted]/img.png?k=${shortSecret}`, detail: "high" },
              },
              {
                type: "image",
                data: `DaTa:image/png;name=[redacted];base64,${secret}`,
                mediaType: "image/[redacted]",
                detail: "low",
              },
              {
                type: "file",
                data: `data:application/pdf;label=[redacted];base64,${secret}`,
                mediaType: "application/[redacted]",
                filename: `report-[redacted]-${shortSecret}.pdf`,
              },
            ],
          })
          expect(msgs[5]).toStrictEqual({
            role: "assistant",
            content: `asst-text=[redacted] short=${shortSecret}`,
            reasoning: `asst-reason=[redacted] short=${shortSecret}`,
            reasoningDetails: [
              { type: "text", text: `detail-text=[redacted] short=${shortSecret}` },
              { type: "summary", text: `detail-summary=[redacted] short=${shortSecret}` },
              { type: "encrypted", data: `enc-opaque-${secret}`, text: "[redacted]", id: "rs-1", format: "v1" },
            ],
            toolCalls: [
              {
                id: secret,
                name: secret,
                arguments: { "[redacted]": "[redacted]", nested: ["v=[redacted]", shortSecret], short: shortSecret },
                extraContent: { "[redacted]": "extra=[redacted]", short: shortSecret },
              },
            ],
          })
          expect(msgs[6]).toStrictEqual({
            role: "tool",
            toolCallId: secret,
            toolName: secret,
            content: [
              { type: "text", text: `tool-part=[redacted] short=${shortSecret}` },
              {
                type: "file",
                data: `data:text/plain;owner=[redacted];base64,${secret}`,
                mediaType: "text/[redacted]",
                filename: "tool-[redacted].txt",
              },
            ],
          })
          // Rule 29 of the thread files note: a tool result's images move to a labelled user message after its group.
          expect(msgs[7]).toStrictEqual({
            role: "user",
            content: [
              { type: "text", text: "[Images from tool call [redacted] ([redacted])]" },
              { type: "image_url", image_url: { url: "https://cdn.example.com/[redacted]/t.png" } },
              {
                type: "image",
                data: `data:image/webp;tag=[redacted];base64,${secret}`,
                mediaType: "image/[redacted]",
              },
            ],
          })
          expect(msgs[9]).toStrictEqual({
            role: "tool",
            toolCallId: "err-call-1",
            toolName: "helper",
            content: { type: "error", error: `tool-err=[redacted] short=${shortSecret}` },
          })
        }
      }).pipe(Effect.provide(live))
    },
  )

  it.effect("keeps only declared fields of valid reasoning details from matching history", () => {
    const provider = new ScriptedProvider([{ text: "done" }])
    const filter = defineHook({
      id: "history_details",
      hook: "filter_messages",
      execute: async (_state, messages) => [
        ...messages,
        {
          id: "earlier",
          role: "assistant",
          content: "earlier",
          created_at: 0,
          metadata: { reasoning_source: { definition: "scripted", model: "scripted-model-v1" } },
          reasoning_details: JSON.stringify([
            null,
            { type: "text", text: 1 },
            { type: "summary", text: "kept", data: "signature", annotation: "local" },
          ]),
        },
      ],
    })
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(thread.id, "go")
      expect(outcome?.reason).toBe("stop_on_response")
      expect(provider.requests[0]?.messages.at(-1)).toStrictEqual({
        role: "assistant",
        content: "earlier",
        reasoningDetails: [{ type: "summary", text: "kept", data: "signature" }],
      })
    }).pipe(Effect.provide(makeLayer({ provider, hooks: [filter], prompt: { hooks: [filter.id] } })))
  })

  it.effect("refuses a retained result when a filter changes its stored caller's perspective", () =>
    Effect.gen(function* () {
      for (const role of ["user", "assistant"] as const) {
        for (const linked of [true, false]) {
          const provider = new ScriptedProvider([{ text: "unexpected" }])
          const filter = defineHook({
            id: "edit_role",
            hook: "filter_messages",
            execute: async (_state, messages) =>
              messages.map((m) => (m.id === "caller" ? { ...m, role: role === "user" ? "assistant" : "user" } : m)),
          })
          yield* Effect.gen(function* () {
            const thread = yield* createThread("assistant")
            const store = yield* MessageStore
            const caller = yield* store.insertMessage(
              thread.id,
              {
                id: "caller",
                created_at: 1,
                role,
                tool_calls: JSON.stringify([{ id: "one", function: { name: "sample", arguments: "{}" } }]),
              },
              external,
            )
            yield* store.insertMessage(
              thread.id,
              {
                id: "result",
                created_at: 2,
                role: "tool",
                tool_call_id: "one",
                content: "done",
              },
              external,
              linked ? { callerSeq: caller.seq } : {},
            )
            const { outcome } = yield* sendMessage(thread.id, "go")
            expect(outcome?.error?.message).toContain("orphan or mismatched tool result")
            expect(provider.requests).toHaveLength(0)
          }).pipe(
            Effect.provide(
              makeLayer({
                provider,
                hooks: [filter],
                prompt: { hooks: [filter.id], includeChat: true, includePastTools: true },
              }),
            ),
          )
        }
      }
    }),
  )

  it.effect(
    "rule 4: secret first learned in filter_messages or prefilter_llm_history redacts the leading system prompt and history in the same assembly",
    () =>
      Effect.gen(function* () {
        const lateSecret = "late-learned-secret-42"
        for (const position of ["filter_messages", "prefilter_llm_history"] as const) {
          const observed: ProviderRequest[] = []
          const hook =
            position === "filter_messages"
              ? defineHook({
                  hook: "filter_messages",
                  id: "learn_late",
                  execute: async (state, messages) => {
                    await state.instanceEnv?.("LATE_KEY")
                    return messages
                  },
                })
              : defineHook({
                  hook: "prefilter_llm_history",
                  id: "learn_late",
                  execute: async (state, messages) => {
                    await state.instanceEnv?.("LATE_KEY")
                    return messages
                  },
                })
          const provider = new ScriptedProvider([{ text: "done" }])
          const live = makeLayer(
            {
              provider,
              hooks: [hook],
              prompt: { prompt: `System mentions ${lateSecret}.`, hooks: ["learn_late"] },
            },
            { LATE_KEY: lateSecret },
          )
          yield* Effect.gen(function* () {
            const thread = yield* createThread("assistant")
            const delivery = yield* sendMessage(thread.id, `user mentions ${lateSecret}`, {
              observe: (event) =>
                Effect.sync(() => {
                  if (event.type === "request") {
                    const { signal, ...data } = event.request
                    observed.push({ ...structuredClone(data), ...(signal && { signal }) })
                  }
                }),
            })
            expect(delivery.outcome, position).toMatchObject({
              status: "idle",
              reason: "stop_on_response",
              steps: 1,
            })
            expect(provider.requests, position).toHaveLength(1)
            expect(observed, position).toHaveLength(1)
            for (const req of [observed[0], provider.requests[0]]) {
              expect(req?.messages, position).toStrictEqual([
                { role: "system", content: "System mentions [redacted]." },
                { role: "user", content: "user mentions [redacted]" },
              ])
            }
            expect(holding([observed, provider.requests], lateSecret), position).toStrictEqual([])
          }).pipe(Effect.provide(live))
        }
      }),
  )

  it.effect(
    "rule 5, §6.1 #2: preserves canonical human and model messages in SQLite and raw tool arguments while redacting all replayed fields on subsequent requests",
    () => {
      const secret = "replay-secret-8877"
      let receivedArgs: unknown
      const observed: ProviderRequest[] = []
      const tools = {
        echo_args: defineTool({
          description: "Records its arguments",
          args: z.object({ [secret]: z.string(), plain: z.string() }),
          variables: [{ name: "REPLAY_SEC", type: "secret", required: true, description: "Secret" }],
          execute: async (_state: ThreadState, args: unknown) => {
            receivedArgs = args
            return ok("tool-ok")
          },
        }),
      }
      const step1: ScriptStep = {
        chunks: [
          { type: "reasoning-delta", delta: `reason ${secret}` },
          { type: "content-delta", delta: `reply ${secret}` },
          {
            type: "tool-call-start",
            id: "call_replay_1",
            name: "echo_args",
            extraContent: { [secret]: `extra-${secret}` },
          },
          {
            type: "tool-call-done",
            id: "call_replay_1",
            arguments: { [secret]: `arg-${secret}`, plain: "ok" },
            extraContent: { [secret]: `extra-${secret}` },
          },
          {
            type: "finish",
            finishReason: "tool_calls",
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
            reasoningDetails: [
              { type: "text", text: `detail ${secret}` },
              { type: "encrypted", data: `opaque-${secret}` },
            ],
          },
        ],
      }
      const provider = new ScriptedProvider([step1, { text: "done" }])
      const live = makeLayer({ provider, tools }, { REPLAY_SEC: secret })

      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const delivery = yield* sendMessage(thread.id, `human ${secret}`, {
          observe: (event) =>
            Effect.sync(() => {
              if (event.type === "request") {
                const { signal, ...data } = event.request
                observed.push({ ...structuredClone(data), ...(signal && { signal }) })
              }
            }),
        })
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 2 })
        expect(receivedArgs).toStrictEqual({ [secret]: `arg-${secret}`, plain: "ok" })

        const stored = (yield* storedMessages(thread.id)).messages
        expect(stored[0]?.content).toBe(`human ${secret}`)
        expect(stored[1]?.content).toBe(`reply ${secret}`)
        expect(stored[1]?.reasoning_content).toBe(`reason ${secret}`)
        expect(stored[1]?.reasoning_details).toContain(`detail ${secret}`)
        expect(stored[1]?.tool_calls).toContain(secret)
        expect(stored[1]?.metadata).toMatchObject({
          tool_call_extra: { call_replay_1: { [secret]: `extra-${secret}` } },
        })

        expect(provider.requests).toHaveLength(2)
        expect(observed).toHaveLength(2)
        for (const req of [observed[1], provider.requests[1]]) {
          expect(req?.messages.slice(1)).toStrictEqual([
            { role: "user", content: "human [redacted]" },
            {
              role: "assistant",
              content: "reply [redacted]",
              reasoning: "reason [redacted]",
              reasoningDetails: [
                { type: "text", text: "detail [redacted]" },
                { type: "encrypted", data: `opaque-${secret}` },
              ],
              toolCalls: [
                {
                  id: "call_replay_1",
                  name: "echo_args",
                  arguments: { "[redacted]": "arg-[redacted]", plain: "ok" },
                  extraContent: { "[redacted]": "extra-[redacted]" },
                },
              ],
            },
            { role: "tool", toolCallId: "call_replay_1", toolName: "echo_args", content: "tool-ok" },
          ])
        }
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "rules 7, 8, 9, 10, 12: refuses broken tool groups from prefilter_llm_history and filter_messages before observe and dispatch without mutating SQLite or leaking secrets",
    () =>
      Effect.gen(function* () {
        const callSecret = "call-secret-99887766"
        const assistantCall = (ids: readonly string[]): LLMMessage => ({
          role: "assistant",
          content: null,
          tool_calls: ids.map((id) => ({
            id,
            type: "function",
            function: { name: "noop", arguments: "{}" },
          })),
        })
        const toolMsg = (id: string): LLMMessage => ({
          role: "tool",
          tool_call_id: id,
          name: "noop",
          content: "ok",
        })

        const prefilterCases: readonly (readonly [string, (base: LLMMessage[]) => LLMMessage[]])[] = [
          ["unanswered call in multi-call group", (base) => [...base, assistantCall(["a", "b"]), toolMsg("a")]],
          ["trailing assistant tool call with no result", (base) => [...base, assistantCall(["a"])]],
          ["orphan tool result", (base) => [...base, toolMsg("orphan")]],
          ["mismatched call id", (base) => [...base, assistantCall(["a"]), toolMsg("b")]],
          ["empty call id", (base) => [...base, assistantCall([""]), toolMsg("")]],
          [
            "split group with intervening user message",
            (base) => [
              ...base,
              assistantCall(["a", "b"]),
              toolMsg("a"),
              { role: "user", content: "between" },
              toolMsg("b"),
            ],
          ],
          [
            "split group with intervening system message",
            (base) => [...base, assistantCall(["a"]), { role: "system", content: "between" }, toolMsg("a")],
          ],
          [
            "duplicate call ids in assistant message",
            (base) => [...base, assistantCall(["a", "a"]), toolMsg("a"), toolMsg("a")],
          ],
          [
            "duplicate tool results for one call id",
            (base) => [...base, assistantCall(["a"]), toolMsg("a"), toolMsg("a")],
          ],
          ["secret-bearing unanswered call id", (base) => [...base, assistantCall([callSecret])]],
        ]

        for (const [label, rewrite] of prefilterCases) {
          const observed: ProviderRequest[] = []
          const hook = defineHook({
            hook: "prefilter_llm_history",
            id: "break_group",
            execute: async (state, messages) => {
              await state.instanceEnv?.("CALL_SECRET")
              return rewrite(messages)
            },
          })
          const provider = new ScriptedProvider([{ text: "never" }])
          const live = makeLayer(
            { provider, hooks: [hook], prompt: { hooks: ["break_group"] } },
            { CALL_SECRET: callSecret },
          )
          yield* Effect.gen(function* () {
            const thread = yield* createThread("assistant")
            const delivery = yield* sendMessage(thread.id, "go", {
              observe: (event) =>
                Effect.sync(() => {
                  if (event.type === "request") {
                    observed.push(event.request)
                  }
                }),
            })
            expect(delivery.outcome, label).toMatchObject({ status: "failed", reason: "fatal_error", steps: 0 })
            expect(delivery.outcome?.error?.message, label).toBeTruthy()
            expect(delivery.outcome?.error?.message, label).not.toContain(callSecret)
            expect(provider.requests, label).toHaveLength(0)
            expect(observed, label).toHaveLength(0)
            expect(
              (yield* storedMessages(thread.id)).messages.map((m) => [m.role, m.content]),
              label,
            ).toStrictEqual([["user", "go"]])
          }).pipe(Effect.provide(live))
        }

        const filterDropHook = defineHook({
          hook: "filter_messages",
          id: "drop_tool_result",
          execute: async (_state, messages) => messages.filter((message) => message.role !== "tool"),
        })
        const tools = {
          noop: defineTool({ description: "Noop", execute: async () => ok("ran") }),
        }
        const observedFilter: ProviderRequest[] = []
        const filterProvider = new ScriptedProvider([
          { toolCalls: [{ id: "c1", name: "noop", arguments: {} }] },
          { text: "never" },
        ])
        const filterLive = makeLayer({
          provider: filterProvider,
          tools,
          hooks: [filterDropHook],
          prompt: { hooks: ["drop_tool_result"] },
        })
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const delivery = yield* sendMessage(thread.id, "go", {
            observe: (event) =>
              Effect.sync(() => {
                if (event.type === "request") {
                  observedFilter.push(event.request)
                }
              }),
          })
          expect(delivery.outcome).toMatchObject({ status: "failed", reason: "fatal_error", steps: 1 })
          expect(filterProvider.requests).toHaveLength(1)
          expect(observedFilter).toHaveLength(1)
          expect((yield* storedMessages(thread.id)).messages.map((m) => m.role)).toStrictEqual([
            "user",
            "assistant",
            "tool",
          ])
        }).pipe(Effect.provide(filterLive))
      }),
  )

  it.effect("rules 8, 11: accepts valid multi-call tool groups in original and reordered contiguous order", () =>
    Effect.gen(function* () {
      const assistantCall: LLMMessage = {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "cA", type: "function", function: { name: "noop", arguments: "{}" } },
          { id: "cB", type: "function", function: { name: "noop", arguments: "{}" } },
        ],
      }
      const toolA: LLMMessage = { role: "tool", tool_call_id: "cA", name: "noop", content: "res-a" }
      const toolB: LLMMessage = { role: "tool", tool_call_id: "cB", name: "noop", content: "res-b" }

      for (const [label, group] of [
        ["in-order", [assistantCall, toolA, toolB]],
        ["reordered", [assistantCall, toolB, toolA]],
      ] as const) {
        const hook = defineHook({
          hook: "prefilter_llm_history",
          id: "inject_valid_group",
          execute: async (_state, messages) => [...messages, ...group],
        })
        const provider = new ScriptedProvider([{ text: "done" }])
        const live = makeLayer({ provider, hooks: [hook], prompt: { hooks: ["inject_valid_group"] } })
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const delivery = yield* sendMessage(thread.id, "go")
          expect(delivery.outcome, label).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 1 })
          expect(provider.requests, label).toHaveLength(1)
        }).pipe(Effect.provide(live))
      }
    }),
  )

  it.effect(
    "§6.2 #1: redacts secrets in provider errors, upstream text, metadataError, and plain metadata, and drops cyclic or non-plain provider metadata to null",
    () =>
      Effect.gen(function* () {
        const secret = "provider-secret-5566"
        const declares = {
          noop: defineTool({
            description: "Declares secret",
            variables: [{ name: "PROV_SEC", type: "secret", required: true, description: "Provider secret" }],
            execute: async () => ok("ok"),
          }),
        }

        const errorProvider = new ScriptedProvider([
          {
            reject: new ProviderError(`err ${secret}`, "invalid_request", 400, undefined, {
              upstream: `upstream ${secret}`,
            }),
          },
        ])
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const delivery = yield* sendMessage(thread.id, "go")
          expect(delivery.outcome).toMatchObject({
            status: "failed",
            reason: "step_error",
            error: { message: "err [redacted]", upstream: "upstream [redacted]" },
          })
          expect(delivery.outcome?.modelCalls[0]?.error).toMatchObject({
            message: "err [redacted]",
            upstream: "upstream [redacted]",
          })
          expect(holding(delivery.outcome, secret)).toStrictEqual([])
        }).pipe(Effect.provide(makeLayer({ provider: errorProvider, tools: declares }, { PROV_SEC: secret })))

        const plainMetaProvider = new ScriptedProvider([{ text: "done" }], {
          getResponseMetadata: async () => ({ [secret]: `val ${secret}`, nested: { key: secret } }),
        })
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const delivery = yield* sendMessage(thread.id, "go")
          expect(delivery.outcome?.modelCalls[0]?.metadata).toStrictEqual({
            "[redacted]": "val [redacted]",
            nested: { key: "[redacted]" },
          })
          expect(holding(delivery.outcome, secret)).toStrictEqual([])
        }).pipe(Effect.provide(makeLayer({ provider: plainMetaProvider, tools: declares }, { PROV_SEC: secret })))

        const metaErrorProvider = new ScriptedProvider([{ text: "done" }], {
          getResponseMetadata: async () => {
            throw new Error(`meta failed ${secret}`)
          },
        })
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const delivery = yield* sendMessage(thread.id, "go")
          expect(delivery.outcome?.modelCalls[0]?.metadataError).toContain("meta failed [redacted]")
          expect(holding(delivery.outcome, secret)).toStrictEqual([])
        }).pipe(Effect.provide(makeLayer({ provider: metaErrorProvider, tools: declares }, { PROV_SEC: secret })))

        const cyclicProvider = new ScriptedProvider([{ text: "done" }], {
          getResponseMetadata: async () => {
            const cyclic: Record<string, unknown> = { secret }
            cyclic.self = cyclic
            return cyclic
          },
        })
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const delivery = yield* sendMessage(thread.id, "go")
          expect(delivery.outcome?.modelCalls[0]?.metadata).toBeNull()
          expect(holding(delivery.outcome, secret)).toStrictEqual([])
        }).pipe(Effect.provide(makeLayer({ provider: cyclicProvider, tools: declares }, { PROV_SEC: secret })))

        class CustomMeta {
          readonly leaked: string
          constructor(value: string) {
            this.leaked = value
          }
        }
        const nonPlainProvider = new ScriptedProvider([{ text: "done" }], {
          getResponseMetadata: async () => ({ nested: new CustomMeta(secret) }),
        })
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const delivery = yield* sendMessage(thread.id, "go")
          expect(delivery.outcome?.modelCalls[0]?.metadata).toBeNull()
          expect(holding(delivery.outcome, secret)).toStrictEqual([])
        }).pipe(Effect.provide(makeLayer({ provider: nonPlainProvider, tools: declares }, { PROV_SEC: secret })))
      }),
  )

  it.effect("rule 6: an observer that edits the request cannot change what the provider receives", () => {
    const provider = new ScriptedProvider([{ text: "done" }])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      yield* sendMessage(thread.id, "go", {
        observe: (event) =>
          Effect.sync(() => {
            if (event.type !== "request") {
              return
            }
            const first = event.request.messages[0]
            if (first) {
              first.content = "tampered"
            }
            event.request.messages.push({ role: "tool", toolCallId: "orphan", toolName: "x", content: "x" })
          }),
      })
      expect(provider.requests[0]?.messages).toStrictEqual([
        { role: "system", content: "You are a test assistant." },
        { role: "user", content: "go" },
      ])
    }).pipe(Effect.provide(makeLayer({ provider })))
  })

  it.effect("rule 6: provider options that cannot be cloned still reach the provider as given", () => {
    const onChunk = () => undefined
    const scripted = new ScriptedProvider([{ text: "done" }])
    const received: unknown[] = []
    const stream = scripted.stream.bind(scripted)
    scripted.stream = ({ providerOptions, ...request }) => {
      received.push(providerOptions?.onChunk)
      return stream(request)
    }
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const delivery = yield* sendMessage(thread.id, "go", { observe: () => Effect.void })
      expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
      expect(received).toStrictEqual([onChunk])
    }).pipe(Effect.provide(makeLayer({ provider: scripted, model: { model: "m", providerOptions: { onChunk } } })))
  })
})
