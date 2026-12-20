import { describe, expect, it } from "@effect/vitest"
import { defineHook, defineModel, defineProvider, defineTool, ProviderError } from "@standardagents/spec"
import type { LLMProviderInterface, ProviderMessageContent, ProviderRequest } from "@standardagents/spec"
import { Effect, Fiber, Predicate, Result } from "effect"
import { Base64 } from "effect/encoding"
import { z } from "zod"
import { png } from "#conformance/fixtures/files/png.ts"
import { gate, ok, stubTool } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import type { RequestMessage } from "#runtime/execution/llm-history.ts"
import {
  captureHistoryProvenance,
  cloneHistoryWithProvenance,
  markAttachmentPart,
} from "#runtime/execution/request-provenance.ts"
import type { ExecutionEvent } from "#runtime/execution/step.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { openaiCompatible } from "#runtime/providers/openai-compatible.ts"
import { appendMessages } from "#runtime/scripts/store-fixtures.ts"
import { parseFilePath } from "#runtime/store/file-path.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const model = (provider: ScriptedProvider, name: string, fallbacks: string[] = []) =>
  defineModel({ name, model: name, provider: provider.factory, fallbacks })
const winner = { text: "fallback answer" }
const send = (retries: number) =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    return (yield* sendMessage(id, "go", { retries })).outcome
  })

describe("model fallbacks", () => {
  for (const kind of ["rate_limit", "server_error", "timeout", "rejected"] as const) {
    it.live(`exhausts each candidate's retry budget on ${kind} in declaration order`, () => {
      const failure = kind === "rejected" ? { text: " " } : { reject: new ProviderError(kind, kind, undefined, 0) }
      const provider = new ScriptedProvider([failure, failure, failure, failure, winner])
      return Effect.gen(function* () {
        const outcome = yield* send(1)
        expect(provider.requests.map((r) => r.model)).toEqual(["primary", "primary", "second", "second", "third"])
        expect(outcome).toMatchObject({ status: "idle", steps: 1 })
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            model: { model: "primary", fallbacks: ["second", "third"] },
            models: [model(provider, "second"), model(provider, "third")],
          }),
        ),
      )
    })
  }
  for (const code of ["auth_error", "invalid_request"] as const) {
    it.effect(`advances immediately on ${code} and reports the final error without completing a step`, () => {
      const provider = new ScriptedProvider(
        ["primary", "backup"].map((name) => ({
          reject: new ProviderError(`${name} refused`, code, 400, 60),
        })),
      )
      return Effect.gen(function* () {
        const outcome = yield* send(4)
        expect(provider.requests.map((r) => r.model)).toEqual(["primary", "backup"])
        expect(outcome).toMatchObject({ status: "failed", steps: 0, error: { message: "backup refused", code } })
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            model: { model: "primary", fallbacks: ["backup"] },
            models: [model(provider, "backup")],
          }),
        ),
      )
    })
  }

  it.effect("visits repeated and cyclic fallback references once while reaching a transitive winner", () => {
    const failure = { reject: new ProviderError("no access", "auth_error") }
    const provider = new ScriptedProvider([failure, failure, failure, winner])
    return Effect.gen(function* () {
      const outcome = yield* send(0)
      expect(provider.requests.map((r) => r.model)).toEqual(["primary", "b", "c", "d"])
      expect(outcome?.steps).toBe(1)
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          model: { model: "primary", fallbacks: ["b", "b", "c"] },
          models: [model(provider, "b", ["scripted"]), model(provider, "c", ["b", "d"]), model(provider, "d")],
        }),
      ),
    )
  })

  it.effect("moves past missing primary credentials before issuing a request", () => {
    const primary = new ScriptedProvider([])
    const backup = new ScriptedProvider([winner])
    const factory = Object.assign(primary.factory, {
      configSlots: { apiKey: { type: "secret", required: true, defaultEnv: "MISSING_PRIMARY_KEY" } },
    } as const)
    return Effect.gen(function* () {
      expect(yield* send(3)).toMatchObject({ status: "idle", steps: 1 })
      expect(primary.configs).toHaveLength(0)
      expect(backup.requests.map((r) => r.model)).toEqual(["backup"])
    }).pipe(
      Effect.provide(
        makeLayer({
          provider: primary,
          model: { provider: factory, fallbacks: ["backup"] },
          models: [model(backup, "backup")],
        }),
      ),
    )
  })

  it.effect("projects surviving history for each candidate and records the winning reasoning source", () => {
    const seen: string[] = []
    const hooks = [
      defineHook({
        id: "system",
        hook: "after_system_message",
        execute: (_, text) => {
          seen.push("system")
          return text
        },
      }),
      defineHook({
        id: "filter",
        hook: "filter_messages",
        execute: async (_, rows) => {
          seen.push("filter")
          return rows.filter((row) => row.content !== "remove at filter")
        },
      }),
      defineHook({
        id: "history",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          seen.push("history")
          return rows.filter((row) => row.content !== "remove at history")
        },
      }),
    ]
    const details = [{ type: "text" as const, data: "opaque signature" }]
    const provider = new ScriptedProvider([
      { reject: new ProviderError("denied", "auth_error") },
      { ...winner, reasoningDetails: details },
    ])
    const backup = defineModel({
      name: "vision",
      model: "vision-id",
      provider: provider.factory,
      capabilities: { supportsImages: true },
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const state = yield* stateAtRest(id)
      yield* Effect.promise(() =>
        state.writeFile(
          "/picture.png",
          Uint8Array.from(Result.getOrThrow(Base64.decode(png.data))).buffer,
          png.mimeType,
        ),
      )
      const ref = yield* (yield* FileStore).attachmentRef(id, parseFilePath("/picture.png"), external)
      yield* appendMessages(id, [
        { role: "user", content: "remove at filter" },
        { role: "user", content: "remove at history" },
        {
          role: "assistant",
          content: "primary answer",
          reasoning_details: JSON.stringify(details),
          metadata: { reasoning_source: { definition: "scripted", model: "blind" } },
        },
        {
          role: "assistant",
          content: "backup answer",
          reasoning_details: JSON.stringify(details),
          metadata: { reasoning_source: { definition: "vision", model: "vision-id" } },
        },
        { role: "user", content: "photo", attachments: [ref] },
      ])
      const { outcome } = yield* sendMessage(id, "inspect", { retries: 0 })
      expect(outcome).toMatchObject({ steps: 1, status: "idle" })
      expect(seen).toEqual(["system", "filter", "history"])
      const [first, second] = provider.requests
      expect.assert(first && second)
      for (const req of [first, second]) {
        expect(JSON.stringify(req.messages)).not.toContain("remove at")
        expect(JSON.stringify(req.messages)).toContain("photo")
      }
      expect(JSON.stringify(first.messages)).not.toContain(png.data)
      expect(second.messages).toContainEqual({
        role: "user",
        content: [
          { type: "text", text: expect.stringContaining("photo") },
          { type: "image", mediaType: png.mimeType, data: png.data },
        ],
      })
      for (const [request, own, other] of [
        [first, "primary answer", "backup answer"],
        [second, "backup answer", "primary answer"],
      ] as const) {
        expect(request.messages.find((m) => "content" in m && m.content === own)).toMatchObject({
          reasoningDetails: details,
        })
        const foreign = request.messages.find((m) => "content" in m && m.content === other)
        expect(foreign).toBeDefined()
        expect(foreign).not.toHaveProperty("reasoningDetails")
      }
      expect((yield* storedMessages(id)).messages.at(-1)).toMatchObject({
        content: winner.text,
        metadata: { reasoning_source: { definition: "vision", model: "vision-id" } },
      })
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          model: { model: "blind", fallbacks: ["vision"] },
          models: [backup],
          hooks,
          prompt: { hooks: hooks.map((h) => h.id), includeChat: true },
        }),
      ),
    )
  })

  it.effect("keeps the remaining candidates untouched when a fallback is aborted", () => {
    const entered = gate()
    const release = gate()
    const provider = new ScriptedProvider([
      { reject: new ProviderError("denied", "auth_error") },
      async () => {
        entered.release()
        await release.opened
        return { reject: new ProviderError("late refusal", "invalid_request") }
      },
      winner,
    ])
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const run = yield* Effect.forkChild(sendMessage(id, "go", { retries: 0 }))
      try {
        yield* Effect.raceFirst(
          Effect.promise(() => entered.opened),
          Fiber.join(run),
        )
        expect(provider.requests.map((r) => r.model)).toEqual(["primary", "second"])
        yield* (yield* ThreadSupervisor).abort(id)
      } finally {
        release.release()
      }
      expect((yield* Fiber.join(run)).outcome?.steps).toBe(0)
      expect(provider.requests.map((r) => r.model)).toEqual(["primary", "second"])
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          model: { model: "primary", fallbacks: ["second", "third"] },
          models: [model(provider, "second"), model(provider, "third")],
        }),
      ),
    )
  })

  it.effect("stops an in-flight primary without starting a fallback", () => {
    const entered = gate()
    const release = gate()
    const primary = new ScriptedProvider([
      async () => {
        entered.release()
        await release.opened
        return { reject: new ProviderError("interrupted", "server_error") }
      },
    ])
    const backup = new ScriptedProvider([winner])
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const run = yield* Effect.forkChild(sendMessage(id, "go"))
      try {
        yield* Effect.promise(() => entered.opened)
        yield* (yield* ThreadSupervisor).abort(id)
      } finally {
        release.release()
      }
      const { outcome } = yield* Fiber.join(run)
      expect(outcome?.steps).toBe(0)
      expect(backup.requests).toHaveLength(0)
    }).pipe(
      Effect.provide(
        makeLayer({ provider: primary, model: { fallbacks: ["backup"] }, models: [model(backup, "backup")] }),
      ),
    )
  })

  for (const withSecret of [true, false]) {
    it.effect(`isolates fallback messages from primary edits ${withSecret ? "with" : "without"} redaction`, () => {
      const secret = "example_dummy_value"
      const primary = new ScriptedProvider([])
      const backup = new ScriptedProvider([winner])
      const observed: (ProviderMessageContent | undefined)[] = []
      const userMessage = (request: ProviderRequest) => request.messages.find((message) => message.role === "user")
      let primaryContent: ProviderMessageContent | undefined
      primary.stream = async (request) => {
        const user = userMessage(request)
        if (user) {
          primaryContent = user.content
          user.content = `primary edit ${secret}`
        }
        throw new ProviderError("primary refused", "invalid_request")
      }
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        yield* sendMessage(id, `hello ${secret}`, {
          secrets: new Set(withSecret ? [secret] : []),
          observe: (event) =>
            Effect.sync(() => {
              if (event.type === "request") {
                observed.push(userMessage(event.request)?.content)
              }
            }),
        })
        const expected = withSecret ? "hello [redacted]" : `hello ${secret}`
        expect(primaryContent).toBe(expected)
        expect(backup.requests.map((request) => userMessage(request)?.content)).toEqual([expected])
        expect(observed).toEqual([expected, expected])
      }).pipe(
        Effect.provide(
          makeLayer({
            provider: primary,
            model: { fallbacks: ["backup"] },
            models: [model(backup, "backup")],
          }),
        ),
      )
    })
  }

  it.effect(
    "redacts provider-tool secrets from fallback requests, providerOptions, schemas and observed requests",
    () => {
      const secret = "provider-tool-secret-9"
      const secretTool = defineTool({
        description: "Search",
        args: z.object({ q: z.string() }),
        variables: [{ name: "SEARCH_SECRET", required: true, type: "secret", description: "Search secret" }],
        executionMode: "provider",
        execute: async () => ok("unused"),
      })
      const primary = Object.assign(
        new ScriptedProvider([{ reject: new ProviderError("primary unavailable", "auth_error") }]),
        { getTools: () => ({ search: secretTool }) },
      )
      const backup = new ScriptedProvider([winner])
      const observed: ExecutionEvent[] = []
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(id, `lookup ${secret}`, {
          retries: 0,
          providerOptions: { note: secret },
          responseFormat: { type: "json", schema: { type: "object", description: secret } },
          observe: (event) =>
            Effect.sync(() => {
              observed.push(event)
            }),
        })
        expect(outcome).toMatchObject({ status: "idle", steps: 1 })
        expect(backup.requests).toHaveLength(1)
        const [fallbackReq] = backup.requests
        expect.assert(fallbackReq)
        expect(JSON.stringify(fallbackReq)).not.toContain(secret)
        expect(fallbackReq.providerOptions).toEqual({ note: "[redacted]" })
        expect(fallbackReq.responseFormat).toEqual({
          type: "json",
          schema: { type: "object", description: "[redacted]" },
        })
        const requests = observed.filter((e) => e.type === "request")
        expect(requests).toHaveLength(2)
        expect(JSON.stringify(requests)).not.toContain(secret)
      }).pipe(
        Effect.provide(
          makeLayer(
            {
              provider: primary,
              model: { providerTools: ["search"], fallbacks: ["backup"], capabilities: { supportsJsonMode: true } },
              models: [
                defineModel({
                  name: "backup",
                  model: "backup",
                  provider: backup.factory,
                  capabilities: { supportsJsonMode: true },
                }),
              ],
            },
            { instanceEnv: { SEARCH_SECRET: secret } },
          ),
        ),
      )
    },
  )

  it.effect("keeps reasoning details by message identity across prefilter edits and duplicate assistant text", () => {
    const details = [{ type: "text" as const, data: "opaque signature" }]
    const hook = defineHook({
      id: "edit_text",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) =>
          row.role === "assistant" && typeof row.content === "string"
            ? { ...row, content: `${row.content} (edited)` }
            : row,
        ),
    })
    const primary = new ScriptedProvider([
      { text: "same reply", toolCalls: [{ name: "ping", arguments: {} }], reasoningDetails: details },
      { reject: new ProviderError("step2 primary down", "auth_error") },
    ])
    const backup = new ScriptedProvider([winner])
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* appendMessages(id, [
        {
          role: "assistant",
          content: "same reply",
          reasoning_details: JSON.stringify(details),
          metadata: { reasoning_source: { definition: "scripted", model: "primary-id" } },
        },
        {
          role: "assistant",
          content: "same reply",
          reasoning_details: JSON.stringify(details),
          metadata: { reasoning_source: { definition: "backup", model: "backup-id" } },
        },
      ])
      const { outcome } = yield* sendMessage(id, "go", { retries: 0 })
      expect(outcome).toMatchObject({ status: "idle", steps: 2 })
      // Step 2 primary and backup requests see 3 edited assistant messages:
      // [0] stored primary, [1] stored backup, [2] Step 1 primary.
      const [, step2Primary] = primary.requests
      const [step2Backup] = backup.requests
      expect.assert(step2Primary && step2Backup)
      const primaryAssistants = step2Primary.messages.filter((m) => m.role === "assistant")
      const backupAssistants = step2Backup.messages.filter((m) => m.role === "assistant")
      expect(primaryAssistants).toHaveLength(3)
      expect(backupAssistants).toHaveLength(3)
      for (const msg of [...primaryAssistants, ...backupAssistants]) {
        expect(msg.content).toBe("same reply (edited)")
      }
      expect(primaryAssistants[0]).toMatchObject({ reasoningDetails: details })
      expect(primaryAssistants[1]).not.toHaveProperty("reasoningDetails")
      expect(primaryAssistants[2]).toMatchObject({ reasoningDetails: details })
      expect(backupAssistants[0]).not.toHaveProperty("reasoningDetails")
      expect(backupAssistants[1]).toMatchObject({ reasoningDetails: details })
      expect(backupAssistants[2]).not.toHaveProperty("reasoningDetails")
    }).pipe(
      Effect.provide(
        makeLayer({
          provider: primary,
          model: { model: "primary-id", fallbacks: ["backup"] },
          models: [defineModel({ name: "backup", model: "backup-id", provider: backup.factory })],
          tools: { ping: stubTool("ping", "pong") },
          hooks: [hook],
          prompt: { hooks: [hook.id], includeChat: true },
        }),
      ),
    )
  })

  it.effect(
    "strips stored attachment images on blind models while preserving hook-added images equally with or without a fallback",
    () => {
      const hookImage = "SE9PS19JTUFHRQ=="
      const hook = defineHook({
        id: "inject_image",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => [
          ...rows,
          {
            role: "user" as const,
            content: [
              { type: "text" as const, text: "from hook" },
              { type: "image" as const, mediaType: "image/png", data: hookImage },
            ],
          },
        ],
      })
      const seenFor = (withFallback: boolean) =>
        Effect.gen(function* () {
          const provider = new ScriptedProvider([winner])
          const models = withFallback
            ? [
                defineModel({
                  name: "vision",
                  model: "vision",
                  provider: provider.factory,
                  capabilities: { supportsImages: true },
                }),
              ]
            : []
          return yield* Effect.gen(function* () {
            const { id } = yield* createThread("assistant")
            const state = yield* stateAtRest(id)
            yield* Effect.promise(() =>
              state.writeFile(
                "/photo.png",
                Uint8Array.from(Result.getOrThrow(Base64.decode(png.data))).buffer,
                png.mimeType,
              ),
            )
            const ref = yield* (yield* FileStore).attachmentRef(id, parseFilePath("/photo.png"), external)
            yield* appendMessages(id, [{ role: "user", content: "stored photo", attachments: [ref] }])
            yield* sendMessage(id, "inspect", { retries: 0 })
            return provider.requests[0]
          }).pipe(
            Effect.provide(
              makeLayer({
                provider,
                model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                models,
                hooks: [hook],
                prompt: { hooks: [hook.id], includeChat: true },
              }),
            ),
          )
        })
      return Effect.gen(function* () {
        const solo = yield* seenFor(false)
        const paired = yield* seenFor(true)
        expect.assert(solo && paired)
        expect(JSON.stringify(solo.messages)).not.toContain(png.data)
        expect(JSON.stringify(solo.messages)).toContain(hookImage)
        expect(paired.messages).toEqual(solo.messages)
      })
    },
  )

  it.effect(
    "skips statically incompatible candidate factories, retries failed setup on later steps, and reports the final candidate refusal",
    () =>
      Effect.gen(function* () {
        // (a) Statically incompatible primary (no JSON mode) never invokes its provider factory when fallback supports JSON.
        let incompatibleCalls = 0
        const incompatibleProvider = new ScriptedProvider([])
        const incompatibleFactory = (cfg: Parameters<typeof incompatibleProvider.factory>[0]) => {
          incompatibleCalls++
          return incompatibleProvider.factory(cfg)
        }
        const compatible = new ScriptedProvider([{ text: "{}" }])
        yield* Effect.gen(function* () {
          const { outcome } = yield* sendMessage((yield* createThread("assistant")).id, "json", {
            retries: 0,
            responseFormat: { type: "json", schema: { type: "object" } },
          })
          expect(outcome).toMatchObject({ status: "idle", steps: 1 })
          expect(incompatibleCalls).toBe(0)
          expect(compatible.requests).toHaveLength(1)
        }).pipe(
          Effect.provide(
            makeLayer({
              provider: incompatibleProvider,
              model: {
                provider: incompatibleFactory,
                fallbacks: ["json_ok"],
                capabilities: { supportsJsonMode: false },
              },
              models: [
                defineModel({
                  name: "json_ok",
                  model: "json_ok",
                  provider: compatible.factory,
                  capabilities: { supportsJsonMode: true },
                }),
              ],
            }),
          ),
        )

        // (b) Setup failure on Step 1 is consume-once so Step 2 retries the primary factory and succeeds on primary.
        let primarySetupCalls = 0
        const flakyPrimary = new ScriptedProvider([{ text: "step 2 on primary" }])
        const flakyFactory = (cfg: Parameters<typeof flakyPrimary.factory>[0]) => {
          primarySetupCalls++
          if (primarySetupCalls === 1) {
            throw new Error("primary setup down")
          }
          return flakyPrimary.factory(cfg)
        }
        const stepBackup = new ScriptedProvider([{ toolCalls: [{ name: "ping", arguments: {} }] }])
        yield* Effect.gen(function* () {
          const { id } = yield* createThread("assistant")
          const { outcome } = yield* sendMessage(id, "two steps", { retries: 0 })
          expect(outcome).toMatchObject({ status: "idle", steps: 2 })
          expect(primarySetupCalls).toBe(2)
          expect(stepBackup.requests.map((r) => r.model)).toEqual(["backup"])
          expect(flakyPrimary.requests.map((r) => r.model)).toEqual(["primary"])
        }).pipe(
          Effect.provide(
            makeLayer({
              provider: flakyPrimary,
              model: { model: "primary", provider: flakyFactory, fallbacks: ["backup"] },
              models: [defineModel({ name: "backup", model: "backup", provider: stepBackup.factory })],
              tools: { ping: stubTool("ping", "pong") },
            }),
          ),
        )

        // (c) All candidates failing setup stays queued and reports the final candidate's refusal.
        const deadProvider = new ScriptedProvider([])
        const failPrimary = () => {
          throw new Error("primary refusal")
        }
        const failBackup = () => {
          throw new Error("backup refusal")
        }
        yield* Effect.gen(function* () {
          const { id } = yield* createThread("assistant")
          const delivery = yield* sendMessage(id, "queued", { retries: 0 })
          expect(delivery).toMatchObject({
            stillQueued: true,
            outcome: { status: "failed", steps: 0, error: { message: expect.stringContaining("backup refusal") } },
          })
          expect(delivery.outcome?.error?.message).not.toContain("primary refusal")
          expect(yield* RunStore.use((store) => store.queueLength(id))).toBe(1)
        }).pipe(
          Effect.provide(
            makeLayer({
              provider: deadProvider,
              model: { provider: failPrimary, fallbacks: ["backup"] },
              models: [defineModel({ name: "backup", model: "backup", provider: failBackup })],
            }),
          ),
        )
      }),
  )

  it.effect("omits mixed or deep-cloned ambiguous reasoning details after prefilter_llm_history", () =>
    Effect.gen(function* () {
      const primaryDetail = { type: "text" as const, data: "primary-sig" }
      const backupDetail = { type: "text" as const, data: "backup-sig" }
      const sharedDetail = { type: "text" as const, data: "identical-sig" }
      for (const mutate of [false, true]) {
        const mixHook = defineHook({
          id: `mix_${mutate}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            const assistants = rows.filter((r) => r.role === "assistant")
            const [first, second] = assistants
            if (first && second && Array.isArray(first.reasoning_details) && Array.isArray(second.reasoning_details)) {
              const [extra] = second.reasoning_details
              if (extra !== undefined) {
                if (mutate) {
                  first.reasoning_details.push(extra)
                } else {
                  first.reasoning_details = [...first.reasoning_details, extra]
                }
              }
            }
            return rows
          },
        })
        const provider = new ScriptedProvider([winner])
        yield* Effect.gen(function* () {
          const { id } = yield* createThread("assistant")
          yield* appendMessages(id, [
            {
              role: "assistant",
              content: "primary turn",
              reasoning_details: JSON.stringify([primaryDetail]),
              metadata: { reasoning_source: { definition: "scripted", model: "primary-id" } },
            },
            {
              role: "assistant",
              content: "backup turn",
              reasoning_details: JSON.stringify([backupDetail]),
              metadata: { reasoning_source: { definition: "backup", model: "backup-id" } },
            },
          ])
          yield* sendMessage(id, "go", { retries: 0 })
          const [req] = provider.requests
          expect.assert(req)
          const firstAssistant = req.messages.find((m) => m.role === "assistant")
          expect.assert(firstAssistant)
          expect(firstAssistant).not.toHaveProperty("reasoningDetails")
        }).pipe(
          Effect.provide(
            makeLayer({
              provider,
              model: { model: "primary-id", fallbacks: ["backup"] },
              models: [defineModel({ name: "backup", model: "backup-id", provider: new ScriptedProvider([]).factory })],
              hooks: [mixHook],
              prompt: { hooks: [mixHook.id], includeChat: true },
            }),
          ),
        )
      }

      const swapHook = defineHook({
        id: "clone_swap",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          const cloned = structuredClone(rows)
          const assistantIndices = cloned
            .map((row, index) => (row.role === "assistant" ? index : -1))
            .filter((index) => index >= 0)
          const [a, b] = assistantIndices
          if (a !== undefined && b !== undefined) {
            const first = cloned[a]
            const second = cloned[b]
            if (first && second) {
              cloned[a] = second
              cloned[b] = first
            }
          }
          return cloned
        },
      })
      const primary = new ScriptedProvider([{ reject: new ProviderError("primary refused", "auth_error") }])
      const backup = new ScriptedProvider([winner])
      yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        yield* appendMessages(id, [
          {
            role: "assistant",
            content: "first reply",
            reasoning_details: JSON.stringify([sharedDetail]),
            metadata: { reasoning_source: { definition: "scripted", model: "primary-id" } },
          },
          {
            role: "assistant",
            content: "second reply",
            reasoning_details: JSON.stringify([sharedDetail]),
            metadata: { reasoning_source: { definition: "backup", model: "backup-id" } },
          },
        ])
        yield* sendMessage(id, "go", { retries: 0 })
        const [firstReq] = primary.requests
        const [secondReq] = backup.requests
        expect.assert(firstReq && secondReq)
        for (const req of [firstReq, secondReq]) {
          for (const msg of req.messages.filter((m) => m.role === "assistant")) {
            expect(msg).not.toHaveProperty("reasoningDetails")
          }
        }
      }).pipe(
        Effect.provide(
          makeLayer({
            provider: primary,
            model: { model: "primary-id", fallbacks: ["backup"] },
            models: [defineModel({ name: "backup", model: "backup-id", provider: backup.factory })],
            hooks: [swapHook],
            prompt: { hooks: [swapHook.id], includeChat: true },
          }),
        ),
      )
    }),
  )

  it.effect("keeps send queued when createFetch throws pre-drain and reports final incompatible refusal", () =>
    Effect.gen(function* () {
      // (a) Single compatible candidate whose createFetch throws stays queued with 0 dispatches.
      const failingFetch = defineProvider({
        name: "failing_fetch",
        baseProvider: openaiCompatible,
        config: { apiKey: "test-key-1234" },
        createFetch: () => {
          throw new Error("fetch init failed")
        },
      })
      yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const delivery = yield* sendMessage(id, "queued fetch failure", { retries: 0 })
        expect(delivery).toMatchObject({
          stillQueued: true,
          outcome: { status: "failed", steps: 0, error: { message: expect.stringContaining("fetch init failed") } },
        })
        expect(yield* RunStore.use((store) => store.queueLength(id))).toBe(1)
      }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]), model: { provider: failingFetch } })))

      // (b) Compatible factory failure followed by a statically JSON-incompatible final candidate reports the final refusal.
      const failPrimary = () => {
        throw new Error("primary factory failed")
      }
      yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const delivery = yield* sendMessage(id, "json", {
          retries: 0,
          responseFormat: { type: "json", schema: { type: "object" } },
        })
        expect(delivery).toMatchObject({
          stillQueued: true,
          outcome: {
            status: "failed",
            steps: 0,
            error: { message: expect.stringContaining("does not support JSON mode") },
          },
        })
        expect(delivery.outcome?.error?.message).not.toContain("primary factory failed")
        expect(yield* RunStore.use((store) => store.queueLength(id))).toBe(1)
      }).pipe(
        Effect.provide(
          makeLayer({
            provider: new ScriptedProvider([]),
            model: { provider: failPrimary, fallbacks: ["final_no_json"], capabilities: { supportsJsonMode: true } },
            models: [
              defineModel({
                name: "final_no_json",
                model: "final_no_json",
                provider: new ScriptedProvider([]).factory,
                capabilities: { supportsJsonMode: false },
              }),
            ],
          }),
        ),
      )
    }),
  )

  it.effect("strips cloned stored attachments on blind models identically with or without a vision fallback", () => {
    const hookImage = "Q0xPTkVEX0hPT0tfSU1BR0U="
    const cloneAndAddHook = defineHook({
      id: "clone_and_add_image",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => [
        ...structuredClone(rows),
        {
          role: "user" as const,
          content: [
            { type: "text" as const, text: "from cloned hook" },
            { type: "image" as const, mediaType: "image/png", data: hookImage },
          ],
        },
      ],
    })
    const seenFor = (withFallback: boolean) =>
      Effect.gen(function* () {
        const provider = new ScriptedProvider([winner])
        const models = withFallback
          ? [
              defineModel({
                name: "vision",
                model: "vision",
                provider: provider.factory,
                capabilities: { supportsImages: true },
              }),
            ]
          : []
        return yield* Effect.gen(function* () {
          const { id } = yield* createThread("assistant")
          const state = yield* stateAtRest(id)
          yield* Effect.promise(() =>
            state.writeFile(
              "/photo.png",
              Uint8Array.from(Result.getOrThrow(Base64.decode(png.data))).buffer,
              png.mimeType,
            ),
          )
          const ref = yield* (yield* FileStore).attachmentRef(id, parseFilePath("/photo.png"), external)
          yield* appendMessages(id, [{ role: "user", content: "stored photo", attachments: [ref] }])
          yield* sendMessage(id, "inspect", { retries: 0 })
          return provider.requests[0]
        }).pipe(
          Effect.provide(
            makeLayer({
              provider,
              model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
              models,
              hooks: [cloneAndAddHook],
              prompt: { hooks: [cloneAndAddHook.id], includeChat: true },
            }),
          ),
        )
      })
    return Effect.gen(function* () {
      const solo = yield* seenFor(false)
      const paired = yield* seenFor(true)
      expect.assert(solo && paired)
      expect(JSON.stringify(solo.messages)).not.toContain(png.data)
      expect(JSON.stringify(solo.messages)).toContain(hookImage)
      expect(paired.messages).toEqual(solo.messages)
    })
  })

  it.effect(
    "isolates dispatched routing and schema from observe mutations while preserving non-cloneable options",
    () => {
      const customFn = () => "ok"
      const captured: ProviderRequest[] = []
      const customProvider: LLMProviderInterface = {
        name: "custom",
        specificationVersion: "1",
        async generate() {
          throw new Error("unused")
        },
        async stream(req) {
          captured.push(req)
          return (async function* () {
            yield { type: "content-delta" as const, delta: "ok" }
            yield {
              type: "finish" as const,
              finishReason: "stop" as const,
              usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            }
          })()
        },
      }
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(id, "go", {
          retries: 0,
          responseFormat: { type: "json", schema: { type: "object" } },
          observe: (event) =>
            Effect.sync(() => {
              if (event.type === "request") {
                const opts = event.request.providerOptions as { provider?: { only?: string[] } } | undefined
                opts?.provider?.only?.push("mutated")
                const fmt = event.request.responseFormat as { schema?: { type?: string } } | undefined
                if (fmt?.schema) {
                  fmt.schema.type = "mutated"
                }
              }
            }),
        })
        expect(outcome).toMatchObject({ status: "idle", steps: 1 })
        expect(captured).toHaveLength(1)
        expect(captured[0]?.providerOptions).toEqual({ provider: { only: ["orig"] }, customFn })
        expect(captured[0]?.responseFormat).toEqual({ type: "json", schema: { type: "object" } })
      }).pipe(
        Effect.provide(
          makeLayer({
            provider: new ScriptedProvider([]),
            model: {
              provider: () => customProvider,
              capabilities: { supportsJsonMode: true },
              providerOptions: { provider: { only: ["orig"] }, customFn },
            },
          }),
        ),
      )
    },
  )

  it.effect("preserves key-reordered reasoning_details provenance across primary stripping and backup fallback", () => {
    const backupDetail = { type: "text" as const, data: "backup-key-order-sig" }
    const reorderHook = defineHook({
      id: "reorder_reasoning_keys",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) =>
          row.role === "assistant" && Array.isArray(row.reasoning_details)
            ? {
                ...row,
                reasoning_details: row.reasoning_details.map((item) => ({
                  data: item.data,
                  type: item.type,
                  ...(item.id === undefined ? {} : { id: item.id }),
                  ...(item.text === undefined ? {} : { text: item.text }),
                  ...(item.format === undefined ? {} : { format: item.format }),
                })),
              }
            : structuredClone(row),
        ),
    })
    const primary = new ScriptedProvider([{ reject: new ProviderError("primary failed", "auth_error") }])
    const backup = new ScriptedProvider([winner])
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* appendMessages(id, [
        {
          role: "assistant",
          content: "backup turn",
          reasoning_details: JSON.stringify([backupDetail]),
          metadata: { reasoning_source: { definition: "backup", model: "backup-id" } },
        },
      ])
      const { outcome } = yield* sendMessage(id, "go", { retries: 0 })
      expect(outcome).toMatchObject({ status: "idle", steps: 1 })
      const [primaryReq] = primary.requests
      const [backupReq] = backup.requests
      expect.assert(primaryReq && backupReq)
      const primaryAssistant = primaryReq.messages.find((m) => m.role === "assistant")
      const backupAssistant = backupReq.messages.find((m) => m.role === "assistant")
      expect.assert(primaryAssistant && backupAssistant)
      expect(primaryAssistant).not.toHaveProperty("reasoningDetails")
      expect(backupAssistant).toMatchObject({ reasoningDetails: [backupDetail] })
    }).pipe(
      Effect.provide(
        makeLayer({
          provider: primary,
          model: { model: "primary-id", fallbacks: ["backup"] },
          models: [defineModel({ name: "backup", model: "backup-id", provider: backup.factory })],
          hooks: [reorderHook],
          prompt: { hooks: [reorderHook.id], includeChat: true },
        }),
      ),
    )
  })

  it.effect("isolates Map and Set providerOptions containing non-cloneable leaves from observe mutations", () => {
    const customFn = () => "ok"
    const captured: ProviderRequest[] = []
    const customProvider: LLMProviderInterface = {
      name: "custom",
      specificationVersion: "1",
      async generate() {
        throw new Error("unused")
      },
      async stream(req) {
        captured.push(req)
        return (async function* () {
          yield { type: "content-delta" as const, delta: "ok" }
          yield {
            type: "finish" as const,
            finishReason: "stop" as const,
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          }
        })()
      },
    }
    const adapters = new Map<string, () => string>([["adapter", customFn]])
    const transforms = new Set<() => string>([customFn])
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(id, "go", {
        retries: 0,
        observe: (event) =>
          Effect.sync(() => {
            if (event.type === "request") {
              const opts = event.request.providerOptions as
                | { adapters?: Map<string, () => string>; transforms?: Set<() => string> }
                | undefined
              opts?.adapters?.clear()
              opts?.transforms?.clear()
            }
          }),
      })
      expect(outcome).toMatchObject({ status: "idle", steps: 1 })
      expect(captured).toHaveLength(1)
      const dispatched = captured[0]?.providerOptions as
        | { adapters?: Map<string, () => string>; transforms?: Set<() => string> }
        | undefined
      expect(dispatched?.adapters).toBe(adapters)
      expect(adapters.get("adapter")).toBe(customFn)
      expect(dispatched?.transforms).toBe(transforms)
      expect(transforms.has(customFn)).toBe(true)
    }).pipe(
      Effect.provide(
        makeLayer({
          provider: new ScriptedProvider([]),
          model: {
            provider: () => customProvider,
            providerOptions: { adapters, transforms },
          },
        }),
      ),
    )
  })

  it.effect(
    "strips getter-backed and decorated backup reasoning_details on wrong model while preserving fallback",
    () => {
      const backupDetail = { type: "text" as const, data: "backup-getter-sig" }
      const getterHook = defineHook({
        id: "getter_decorated_reasoning",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) =>
            row.role === "assistant" && Array.isArray(row.reasoning_details)
              ? {
                  ...row,
                  reasoning_details: row.reasoning_details.map((item) => ({
                    type: item.type,
                    label: "display-only",
                    get data() {
                      return item.data
                    },
                  })),
                }
              : structuredClone(row),
          ),
      })
      const primary = new ScriptedProvider([{ reject: new ProviderError("primary failed", "auth_error") }])
      const backup = new ScriptedProvider([winner])
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        yield* appendMessages(id, [
          {
            role: "assistant",
            content: "backup turn",
            reasoning_details: JSON.stringify([backupDetail]),
            metadata: { reasoning_source: { definition: "backup", model: "backup-id" } },
          },
        ])
        const { outcome } = yield* sendMessage(id, "go", { retries: 0 })
        expect(outcome).toMatchObject({ status: "idle", steps: 1 })
        const [primaryReq] = primary.requests
        const [backupReq] = backup.requests
        expect.assert(primaryReq && backupReq)
        const primaryAssistant = primaryReq.messages.find((m) => m.role === "assistant")
        const backupAssistant = backupReq.messages.find((m) => m.role === "assistant")
        expect.assert(primaryAssistant && backupAssistant)
        expect(primaryAssistant).not.toHaveProperty("reasoningDetails")
        expect(backupAssistant).toMatchObject({ reasoningDetails: [backupDetail] })
      }).pipe(
        Effect.provide(
          makeLayer({
            provider: primary,
            model: { model: "primary-id", fallbacks: ["backup"] },
            models: [defineModel({ name: "backup", model: "backup-id", provider: backup.factory })],
            hooks: [getterHook],
            prompt: { hooks: [getterHook.id], includeChat: true },
          }),
        ),
      )
    },
  )

  it("matches 2,048 cloned stored attachment messages cleanly without quadratic scanning", () => {
    const current: RequestMessage[] = Array.from({ length: 2048 }, () => ({
      role: "user" as const,
      content: [
        { type: "text" as const, text: "shared caption" },
        markAttachmentPart({ type: "image" as const, mediaType: png.mimeType, data: png.data }),
      ],
    }))
    const returned = structuredClone(current)
    const provenance = captureHistoryProvenance(returned, current)
    expect.assert(provenance)
    expect(provenance).toHaveLength(2048)
    let matched = 0
    for (const entry of provenance) {
      if (entry.attachments?.size === 1 && entry.attachments.has(1)) {
        matched += 1
      }
    }
    expect(matched).toBe(2048)
  })

  it.effect("isolates foreign-prototype Map and Set providerOptions from observe mutations", () => {
    const customFn = () => "ok"
    const captured: ProviderRequest[] = []
    const customProvider: LLMProviderInterface = {
      name: "custom",
      specificationVersion: "1",
      async generate() {
        throw new Error("unused")
      },
      async stream(req) {
        captured.push(req)
        return (async function* () {
          yield { type: "content-delta" as const, delta: "ok" }
          yield {
            type: "finish" as const,
            finishReason: "stop" as const,
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          }
        })()
      },
    }
    const foreignMapProto = Object.create(Object.prototype, Object.getOwnPropertyDescriptors(Map.prototype)) as object
    const foreignSetProto = Object.create(Object.prototype, Object.getOwnPropertyDescriptors(Set.prototype)) as object
    const adapters = Object.setPrototypeOf(
      new Map<string, () => string>([["adapter", customFn]]),
      foreignMapProto,
    ) as Map<string, () => string>
    const transforms = Object.setPrototypeOf(new Set<() => string>([customFn]), foreignSetProto) as Set<() => string>
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(id, "go", {
        retries: 0,
        observe: (event) =>
          Effect.sync(() => {
            if (event.type === "request") {
              const opts = event.request.providerOptions as
                | { adapters?: Map<string, () => string>; transforms?: Set<() => string> }
                | undefined
              opts?.adapters?.clear()
              opts?.transforms?.clear()
            }
          }),
      })
      expect(outcome).toMatchObject({ status: "idle", steps: 1 })
      expect(captured).toHaveLength(1)
      const dispatched = captured[0]?.providerOptions as
        | { adapters?: Map<string, () => string>; transforms?: Set<() => string> }
        | undefined
      expect(dispatched?.adapters).toBe(adapters)
      expect(adapters.get("adapter")).toBe(customFn)
      expect(dispatched?.transforms).toBe(transforms)
      expect(transforms.has(customFn)).toBe(true)
    }).pipe(
      Effect.provide(
        makeLayer({
          provider: new ScriptedProvider([]),
          model: {
            provider: () => customProvider,
            providerOptions: { adapters, transforms },
          },
        }),
      ),
    )
  })

  it.effect("strips backup reasoning_details when a hook adds a prototype format getter dropped by clone", () => {
    const backupDetail = { type: "text" as const, data: "backup-proto-getter-sig" }
    const protoHook = defineHook({
      id: "proto_format_getter_reasoning",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) =>
          row.role === "assistant" && Array.isArray(row.reasoning_details)
            ? {
                ...row,
                reasoning_details: row.reasoning_details.map((item) =>
                  Object.setPrototypeOf(
                    { type: item.type, data: item.data },
                    {
                      get format() {
                        return "custom-fmt"
                      },
                    },
                  ),
                ),
              }
            : structuredClone(row),
        ),
    })
    const primary = new ScriptedProvider([{ reject: new ProviderError("primary failed", "auth_error") }])
    const backup = new ScriptedProvider([winner])
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* appendMessages(id, [
        {
          role: "assistant",
          content: "backup turn",
          reasoning_details: JSON.stringify([backupDetail]),
          metadata: { reasoning_source: { definition: "backup", model: "backup-id" } },
        },
      ])
      const { outcome } = yield* sendMessage(id, "go", { retries: 0 })
      expect(outcome).toMatchObject({ status: "idle", steps: 1 })
      const [primaryReq] = primary.requests
      const [backupReq] = backup.requests
      expect.assert(primaryReq && backupReq)
      const primaryAssistant = primaryReq.messages.find((m) => m.role === "assistant")
      const backupAssistant = backupReq.messages.find((m) => m.role === "assistant")
      expect.assert(primaryAssistant && backupAssistant)
      expect(primaryAssistant).not.toHaveProperty("reasoningDetails")
      expect(backupAssistant).toMatchObject({ reasoningDetails: [backupDetail] })
    }).pipe(
      Effect.provide(
        makeLayer({
          provider: primary,
          model: { model: "primary-id", fallbacks: ["backup"] },
          models: [defineModel({ name: "backup", model: "backup-id", provider: backup.factory })],
          hooks: [protoHook],
          prompt: { hooks: [protoHook.id], includeChat: true },
        }),
      ),
    )
  })

  it.effect(
    "keeps appended hook image with identical bytes when surviving input message keeps its attachment part",
    () => {
      const keepAndAppendHook = defineHook({
        id: "keep_and_append_identical_image",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (row.role === "user" && Array.isArray(row.content)) {
              row.content.push({ type: "image" as const, mediaType: png.mimeType, data: png.data })
            }
            return row
          }),
      })
      const seenFor = (withFallback: boolean) =>
        Effect.gen(function* () {
          const provider = new ScriptedProvider([winner])
          const models = withFallback
            ? [
                defineModel({
                  name: "vision",
                  model: "vision",
                  provider: provider.factory,
                  capabilities: { supportsImages: true },
                }),
              ]
            : []
          return yield* Effect.gen(function* () {
            const { id } = yield* createThread("assistant")
            const state = yield* stateAtRest(id)
            yield* Effect.promise(() =>
              state.writeFile(
                "/photo.png",
                Uint8Array.from(Result.getOrThrow(Base64.decode(png.data))).buffer,
                png.mimeType,
              ),
            )
            const ref = yield* (yield* FileStore).attachmentRef(id, parseFilePath("/photo.png"), external)
            yield* appendMessages(id, [{ role: "user", content: "stored photo", attachments: [ref] }])
            yield* sendMessage(id, "inspect", { retries: 0 })
            return provider.requests[0]
          }).pipe(
            Effect.provide(
              makeLayer({
                provider,
                model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                models,
                hooks: [keepAndAppendHook],
                prompt: { hooks: [keepAndAppendHook.id], includeChat: true },
              }),
            ),
          )
        })
      return Effect.gen(function* () {
        const solo = yield* seenFor(false)
        const paired = yield* seenFor(true)
        expect.assert(solo && paired)
        const userWithImage = paired.messages.find((m) => m.role === "user" && Array.isArray(m.content))
        expect.assert(userWithImage)
        expect(userWithImage.content).toEqual([
          { type: "text", text: "stored photo\n[Attachment photo.png (image/png) at /photo.png]" },
          { type: "image", mediaType: png.mimeType, data: png.data },
        ])
      })
    },
  )

  it.effect("keeps appended preview image when hook edits stored image bytes in place", () => {
    const editedData = "RURJVEVEX0lNQUdF"
    const editStoredAndAddPreview = defineHook({
      id: "edit_stored_in_place_and_append_preview",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => {
        for (const row of rows) {
          if (row.role === "user" && Array.isArray(row.content)) {
            for (const part of row.content) {
              if (Predicate.isObject(part) && part.type === "image") {
                part.data = editedData
              }
            }
          }
        }
        return [
          ...rows,
          {
            role: "user" as const,
            content: [
              { type: "text" as const, text: "preview caption" },
              { type: "image" as const, mediaType: png.mimeType, data: png.data },
            ],
          },
        ]
      },
    })
    const seenFor = (withFallback: boolean) =>
      Effect.gen(function* () {
        const provider = new ScriptedProvider([winner])
        const models = withFallback
          ? [
              defineModel({
                name: "vision",
                model: "vision",
                provider: provider.factory,
                capabilities: { supportsImages: true },
              }),
            ]
          : []
        return yield* Effect.gen(function* () {
          const { id } = yield* createThread("assistant")
          const state = yield* stateAtRest(id)
          yield* Effect.promise(() =>
            state.writeFile(
              "/photo.png",
              Uint8Array.from(Result.getOrThrow(Base64.decode(png.data))).buffer,
              png.mimeType,
            ),
          )
          const ref = yield* (yield* FileStore).attachmentRef(id, parseFilePath("/photo.png"), external)
          yield* appendMessages(id, [{ role: "user", content: "stored photo", attachments: [ref] }])
          yield* sendMessage(id, "inspect", { retries: 0 })
          return provider.requests[0]
        }).pipe(
          Effect.provide(
            makeLayer({
              provider,
              model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
              models,
              hooks: [editStoredAndAddPreview],
              prompt: { hooks: [editStoredAndAddPreview.id], includeChat: true },
            }),
          ),
        )
      })
    return Effect.gen(function* () {
      const solo = yield* seenFor(false)
      const paired = yield* seenFor(true)
      expect.assert(solo && paired)
      expect(paired.messages).toEqual(solo.messages)
      expect(JSON.stringify(solo.messages)).not.toContain(editedData)
      expect(JSON.stringify(solo.messages)).toContain("preview caption")
      expect(JSON.stringify(solo.messages)).toContain(png.data)
    })
  })

  it.effect(
    "preserves surviving assistant message reasoning provenance when another model shares the signature",
    () => {
      const sharedDetail = { type: "summary" as const, text: "shared summary" }
      const cloneDetailsHook = defineHook({
        id: "clone_only_reasoning_details",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (row.role === "assistant" && Array.isArray(row.reasoning_details)) {
              row.reasoning_details = structuredClone(row.reasoning_details)
            }
            return row
          }),
      })
      const primary = new ScriptedProvider([{ reject: new ProviderError("primary refused", "auth_error") }])
      const backup = new ScriptedProvider([winner])
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        yield* appendMessages(id, [
          {
            role: "assistant",
            content: "first reply",
            reasoning_details: JSON.stringify([sharedDetail]),
            metadata: { reasoning_source: { definition: "scripted", model: "primary-id" } },
          },
          {
            role: "assistant",
            content: "second reply",
            reasoning_details: JSON.stringify([sharedDetail]),
            metadata: { reasoning_source: { definition: "backup", model: "backup-id" } },
          },
        ])
        yield* sendMessage(id, "go", { retries: 0 })
        const [primaryReq] = primary.requests
        const [backupReq] = backup.requests
        expect.assert(primaryReq && backupReq)
        const primaryAssistants = primaryReq.messages.filter((m) => m.role === "assistant")
        expect(primaryAssistants[0]?.reasoningDetails).toEqual([sharedDetail])
        expect(primaryAssistants[1]).not.toHaveProperty("reasoningDetails")
        const backupAssistants = backupReq.messages.filter((m) => m.role === "assistant")
        expect(backupAssistants[0]).not.toHaveProperty("reasoningDetails")
        expect(backupAssistants[1]?.reasoningDetails).toEqual([sharedDetail])
      }).pipe(
        Effect.provide(
          makeLayer({
            provider: primary,
            model: { model: "primary-id", fallbacks: ["backup"] },
            models: [defineModel({ name: "backup", model: "backup-id", provider: backup.factory })],
            hooks: [cloneDetailsHook],
            prompt: { hooks: [cloneDetailsHook.id], includeChat: true },
          }),
        ),
      )
    },
  )

  const countRequestImages = (messages: ProviderRequest["messages"]) => {
    let count = 0
    for (const msg of messages) {
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part.type === "image" || part.type === "image_url") {
            count += 1
          }
        }
      }
    }
    return count
  }

  const hasUserText = (row: { readonly role: string; readonly content?: unknown }, expected: string) =>
    row.role === "user" &&
    (typeof row.content === "string"
      ? row.content.includes(expected)
      : Array.isArray(row.content) &&
        row.content.some(
          (part) =>
            Predicate.isObject(part) &&
            part.type === "text" &&
            typeof part.text === "string" &&
            part.text.includes(expected),
        ))

  it.effect(
    "treats cloned and mutated attachment images as hook-authored while stripping in-place mutations and unmodified clones",
    () => {
      const storedOriginal: RequestMessage[] = [
        {
          role: "user",
          content: [
            { type: "text", text: "unit" },
            markAttachmentPart({ type: "image" as const, mediaType: png.mimeType, data: png.data }),
          ],
        },
      ]
      const clonedInPlace = cloneHistoryWithProvenance(storedOriginal)
      const [clonedFirst] = clonedInPlace
      if (clonedFirst && Array.isArray(clonedFirst.content) && Predicate.isObject(clonedFirst.content[1])) {
        ;(clonedFirst.content[1] as { detail?: string }).detail = "high"
      }
      const inPlaceProvenance = captureHistoryProvenance(clonedInPlace, storedOriginal)
      expect(inPlaceProvenance?.[0]?.attachments?.has(1)).toBe(true)

      const clonedAndMutatedUnit: RequestMessage[] = [
        {
          role: "user",
          content: [
            { type: "text", text: "unit" },
            { ...structuredClone({ type: "image" as const, mediaType: png.mimeType, data: png.data }), detail: "high" },
          ],
        },
      ]
      const mutatedCloneProvenance = captureHistoryProvenance(clonedAndMutatedUnit, storedOriginal)
      expect(mutatedCloneProvenance?.[0]?.attachments).toBeUndefined()

      const compareHook = defineHook({
        id: "compare_identity_exact_and_mutated_clones",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => [
          {
            role: "user" as const,
            content: [
              { type: "text" as const, text: "hook preview" },
              { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const },
            ],
          },
          ...rows.map((row) => {
            if (hasUserText(row, "in-place edit") && Array.isArray(row.content)) {
              for (const part of row.content) {
                if (Predicate.isObject(part) && part.type === "image") {
                  ;(part as { detail?: string }).detail = "high"
                }
              }
              return row
            }
            if (hasUserText(row, "cloned and mutated") && Array.isArray(row.content)) {
              return {
                ...row,
                content: row.content.map((part) =>
                  Predicate.isObject(part) && part.type === "image"
                    ? { ...structuredClone(part), detail: "high" as const }
                    : structuredClone(part),
                ),
              }
            }
            if (hasUserText(row, "unmodified clone")) {
              return structuredClone(row)
            }
            return row
          }),
        ],
      })

      const primary = new ScriptedProvider([{ reject: new ProviderError("blind", "auth_error") }])
      const vision = new ScriptedProvider([winner])
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const state = yield* stateAtRest(id)
        yield* Effect.promise(() =>
          state.writeFile(
            "/photo.png",
            Uint8Array.from(Result.getOrThrow(Base64.decode(png.data))).buffer,
            png.mimeType,
          ),
        )
        const ref = yield* (yield* FileStore).attachmentRef(id, parseFilePath("/photo.png"), external)
        yield* appendMessages(id, [
          { role: "user", content: "in-place edit", attachments: [ref] },
          { role: "user", content: "cloned and mutated", attachments: [ref] },
          { role: "user", content: "unmodified clone", attachments: [ref] },
        ])
        yield* sendMessage(id, "inspect", { retries: 0 })
        const [blindReq] = primary.requests
        const [visionReq] = vision.requests
        expect.assert(blindReq && visionReq)
        const byLabel = (messages: ProviderRequest["messages"], label: string) =>
          countRequestImages(messages.filter((msg) => hasUserText(msg, label)))
        expect([
          byLabel(blindReq.messages, "hook preview"),
          byLabel(blindReq.messages, "in-place edit"),
          byLabel(blindReq.messages, "cloned and mutated"),
          byLabel(blindReq.messages, "unmodified clone"),
        ]).toEqual([1, 0, 1, 0])
        expect(countRequestImages(blindReq.messages)).toBe(2)
        expect(countRequestImages(visionReq.messages)).toBe(4)
        expect(JSON.stringify(blindReq.messages).split('"detail":"high"')).toHaveLength(2)
        expect(JSON.stringify(visionReq.messages).split('"detail":"high"')).toHaveLength(3)
      }).pipe(
        Effect.provide(
          makeLayer({
            provider: primary,
            model: { model: "blind", fallbacks: ["vision"] },
            models: [
              defineModel({
                name: "vision",
                model: "vision",
                provider: vision.factory,
                capabilities: { supportsImages: true },
              }),
            ],
            hooks: [compareHook],
            prompt: { hooks: [compareHook.id], includeChat: true },
          }),
        ),
      )
    },
  )

  it("scales linearly for thousands of distinct same-payload cloned stored attachments and previews", () => {
    const measure = (count: number) => {
      const half = Math.floor(count / 2)
      const current: RequestMessage[] = [
        ...Array.from({ length: count }, () => ({
          role: "user" as const,
          content: [
            { type: "text" as const, text: "shared" },
            markAttachmentPart({
              type: "image" as const,
              mediaType: png.mimeType,
              data: png.data,
              detail: "auto" as const,
            }),
          ],
        })),
        ...Array.from({ length: count }, () => ({
          role: "user" as const,
          content: [
            { type: "text" as const, text: "shared" },
            { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const },
          ],
        })),
      ]
      const cloned = structuredClone(current)
      for (const index of [
        ...Array.from({ length: count - half }, (_, offset) => half + offset),
        ...Array.from({ length: count - half }, (_, offset) => count + half + offset),
      ]) {
        const row = cloned[index]
        if (row && Array.isArray(row.content)) {
          Object.assign(row, { content: row.content.toReversed() })
        }
      }
      let partVisits = 0
      const materialized = cloned.map((row) => {
        const content = Array.isArray(row.content)
          ? new Proxy(row.content, {
              get: (target, prop, receiver) => {
                if (typeof prop === "string" && prop !== "") {
                  const index = Number(prop)
                  if (Number.isInteger(index) && index >= 0) {
                    partVisits += 1
                  }
                }
                return Reflect.get(target, prop, receiver)
              },
            })
          : row.content
        return { ...row, content }
      })
      const provenance = captureHistoryProvenance(cloned, current, materialized)
      return { provenance, partVisits, half }
    }

    const small = measure(512)
    const large = measure(4096)
    expect.assert(small.provenance && large.provenance)
    const allMarked = (
      entries: readonly { readonly attachments?: ReadonlySet<number> | undefined }[],
      count: number,
      half: number,
    ) => {
      for (const [i, entry] of entries.entries()) {
        if (i < count) {
          const expected = i < half ? 1 : 0
          if (entry.attachments?.size !== 1 || !entry.attachments?.has(expected)) {
            return false
          }
        } else if (entry.attachments !== undefined) {
          return false
        }
      }
      return true
    }
    expect(allMarked(small.provenance, 512, small.half)).toBe(true)
    expect(allMarked(large.provenance, 4096, large.half)).toBe(true)
    expect(large.partVisits).toBeLessThan(8192 * 15)
    expect(large.partVisits / small.partVisits).toBeLessThan(10)
  })

  it.effect("preserves empty reasoning_details provenance across structuredClone(rows)", () => {
    const cloneHook = defineHook({
      id: "clone_empty_reasoning",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => structuredClone(rows),
    })
    const primary = new ScriptedProvider([{ reject: new ProviderError("primary failed", "auth_error") }])
    const backup = new ScriptedProvider([winner])
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* appendMessages(id, [
        {
          role: "assistant",
          content: "backup turn",
          reasoning_details: "[]",
          metadata: { reasoning_source: { definition: "backup", model: "backup-id" } },
        },
      ])
      const { outcome } = yield* sendMessage(id, "go", { retries: 0 })
      expect(outcome).toMatchObject({ status: "idle", steps: 1 })
      const [primaryReq] = primary.requests
      const [backupReq] = backup.requests
      expect.assert(primaryReq && backupReq)
      const primaryAssistant = primaryReq.messages.find((m) => m.role === "assistant")
      const backupAssistant = backupReq.messages.find((m) => m.role === "assistant")
      expect.assert(primaryAssistant && backupAssistant)
      expect(primaryAssistant).not.toHaveProperty("reasoningDetails")
      expect(backupAssistant.reasoningDetails).toEqual([])
    }).pipe(
      Effect.provide(
        makeLayer({
          provider: primary,
          model: { model: "primary-id", fallbacks: ["backup"] },
          models: [defineModel({ name: "backup", model: "backup-id", provider: backup.factory })],
          hooks: [cloneHook],
          prompt: { hooks: [cloneHook.id], includeChat: true },
        }),
      ),
    )
  })
})
