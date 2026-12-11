import { describe, expect, it } from "@effect/vitest"
import { defineHook, defineModel, defineProvider, defineTool, ProviderError } from "@standardagents/spec"
import type { LLMProviderInterface, ProviderRequest } from "@standardagents/spec"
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

  it.effect("keeps hook image prepended with identical bytes to a cloned stored attachment on blind models", () => {
    const prependedAndClonedHook = defineHook({
      id: "prepend_identical_image_and_clone",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => [
        {
          role: "user" as const,
          content: [
            { type: "text" as const, text: "hook injected identical bytes" },
            { type: "image" as const, mediaType: png.mimeType, data: png.data },
          ],
        },
        ...structuredClone(rows),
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
              hooks: [prependedAndClonedHook],
              prompt: { hooks: [prependedAndClonedHook.id], includeChat: true },
            }),
          ),
        )
      })
    return Effect.gen(function* () {
      const solo = yield* seenFor(false)
      const paired = yield* seenFor(true)
      expect.assert(solo && paired)
      expect(paired.messages).toEqual(solo.messages)
      const userMessages = solo.messages.filter((m) => m.role === "user")
      // Index 0 is the hook's prepended message (image kept), index 1 is the cloned stored attachment (image stripped).
      expect(userMessages[0]?.content).toEqual([
        { type: "text", text: "hook injected identical bytes" },
        { type: "image", mediaType: png.mimeType, data: png.data },
      ])
      expect(userMessages[1]?.content).toBe("stored photo\n[Attachment photo.png (image/png) at /photo.png]")
    })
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

  it.effect(
    "keeps prepended identical hook image when hook mutates caption on surviving input message and clones parts",
    () => {
      const editCaptionAndCloneParts = defineHook({
        id: "edit_caption_and_clone_parts",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => [
          {
            role: "user" as const,
            content: [
              { type: "text" as const, text: "hook injected identical bytes" },
              { type: "image" as const, mediaType: png.mimeType, data: png.data },
            ],
          },
          ...rows.map((row) => {
            if (row.role === "user") {
              if (typeof row.content === "string") {
                row.content = "edited stored caption"
              } else if (Array.isArray(row.content)) {
                row.content = row.content.map((part) =>
                  Predicate.isObject(part) && "type" in part && part.type === "text"
                    ? { type: "text" as const, text: "edited stored caption" }
                    : structuredClone(part),
                )
              }
            }
            return row
          }),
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
                hooks: [editCaptionAndCloneParts],
                prompt: { hooks: [editCaptionAndCloneParts.id], includeChat: true },
              }),
            ),
          )
        })
      return Effect.gen(function* () {
        const solo = yield* seenFor(false)
        const paired = yield* seenFor(true)
        expect.assert(solo && paired)
        expect(paired.messages).toEqual(solo.messages)
        const userMessages = solo.messages.filter((m) => m.role === "user")
        expect(userMessages[0]?.content).toEqual([
          { type: "text", text: "hook injected identical bytes" },
          { type: "image", mediaType: png.mimeType, data: png.data },
        ])
        expect(userMessages[1]?.content).toBe("edited stored caption")
      })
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

  it.effect("preserves attachment and reasoning provenance when hook returns enumerable one-shot getters", () => {
    const backupDetail = { type: "text" as const, data: "one-shot-backup-sig" }
    let contentReads = 0
    let detailReads = 0
    const oneShotHook = defineHook({
      id: "one_shot_getters",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) => {
          if (row.role === "user" && Array.isArray(row.content)) {
            const snapshot = row.content
            Object.defineProperty(row, "content", {
              enumerable: true,
              configurable: true,
              get: () => {
                contentReads += 1
                return contentReads === 1 ? snapshot : undefined
              },
            })
          }
          if (row.role === "assistant" && Array.isArray(row.reasoning_details)) {
            const details = row.reasoning_details
            Object.defineProperty(row, "reasoning_details", {
              enumerable: true,
              configurable: true,
              get: () => {
                detailReads += 1
                return detailReads === 1 ? details : undefined
              },
            })
          }
          return row
        }),
    })
    const primary = new ScriptedProvider([{ reject: new ProviderError("primary failed", "auth_error") }])
    const backup = new ScriptedProvider([winner])
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const state = yield* stateAtRest(id)
      yield* Effect.promise(() =>
        state.writeFile("/photo.png", Uint8Array.from(Result.getOrThrow(Base64.decode(png.data))).buffer, png.mimeType),
      )
      const ref = yield* (yield* FileStore).attachmentRef(id, parseFilePath("/photo.png"), external)
      yield* appendMessages(id, [
        { role: "user", content: "stored photo", attachments: [ref] },
        {
          role: "assistant",
          content: "backup prior turn",
          reasoning_details: JSON.stringify([backupDetail]),
          metadata: { reasoning_source: { definition: "vision", model: "vision" } },
        },
      ])
      yield* sendMessage(id, "inspect", { retries: 0 })
      expect(contentReads).toBe(1)
      expect(detailReads).toBe(1)
      const [primaryReq] = primary.requests
      const [backupReq] = backup.requests
      expect.assert(primaryReq && backupReq)
      expect(JSON.stringify(primaryReq.messages)).not.toContain(png.data)
      expect(JSON.stringify(backupReq.messages)).toContain(png.data)
      const backupAssistant = backupReq.messages.find((m) => m.role === "assistant")
      expect.assert(backupAssistant)
      expect(backupAssistant.reasoningDetails).toEqual([backupDetail])
    }).pipe(
      Effect.provide(
        makeLayer({
          provider: primary,
          model: { model: "blind", fallbacks: ["vision"] },
          models: [
            defineModel({
              name: "vision",
              model: "vision",
              provider: backup.factory,
              capabilities: { supportsImages: true },
            }),
          ],
          hooks: [oneShotHook],
          prompt: { hooks: [oneShotHook.id], includeChat: true },
        }),
      ),
    )
  })

  it.effect("preserves hook-created preview images even when a second hook removes the stored attachment row", () => {
    const addPreviewHook = defineHook({
      id: "add_preview_image",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => [
        ...rows,
        {
          role: "user" as const,
          content: [
            { type: "text" as const, text: "preview caption" },
            { type: "image" as const, mediaType: png.mimeType, data: png.data },
          ],
        },
      ],
    })
    const removeStoredFor = (cloneRemaining: boolean) =>
      defineHook({
        id: `remove_stored_${cloneRemaining}`,
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          const kept = rows.filter((row) => {
            if (row.role !== "user") {
              return true
            }
            if (typeof row.content === "string") {
              return !row.content.includes("stored photo")
            }
            return !(
              Array.isArray(row.content) &&
              row.content.some(
                (part) =>
                  Predicate.isObject(part) &&
                  part.type === "text" &&
                  typeof part.text === "string" &&
                  part.text.includes("stored photo"),
              )
            )
          })
          return cloneRemaining ? structuredClone(kept) : kept
        },
      })
    return Effect.gen(function* () {
      for (const cloneRemaining of [false, true]) {
        const removeHook = removeStoredFor(cloneRemaining)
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
                  hooks: [addPreviewHook, removeHook],
                  prompt: { hooks: [addPreviewHook.id, removeHook.id], includeChat: true },
                }),
              ),
            )
          })
        const solo = yield* seenFor(false)
        const paired = yield* seenFor(true)
        expect.assert(solo && paired)
        expect(paired.messages).toEqual(solo.messages)
        expect(JSON.stringify(solo.messages)).toContain("preview caption")
        expect(JSON.stringify(solo.messages)).toContain(png.data)
      }
    })
  })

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

  it.effect(
    "strips copied stored image moved into an earlier text-only hook message while protecting co-located preview parts",
    () => {
      const addDestHook = defineHook({
        id: "add_text_dest",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => [
          ...rows,
          { role: "user" as const, content: [{ type: "text" as const, text: "destination row" }] },
        ],
      })
      const moveCloneHook = defineHook({
        id: "move_clone_and_drop_source",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          let storedImg: (typeof rows)[number]["content"] extends infer C
            ? C extends readonly (infer P)[]
              ? P | undefined
              : never
            : never
          const remaining: typeof rows = []
          for (const row of rows) {
            const isStored =
              row.role === "user" &&
              (typeof row.content === "string"
                ? row.content.includes("stored photo")
                : Array.isArray(row.content) &&
                  row.content.some(
                    (part) =>
                      Predicate.isObject(part) &&
                      part.type === "text" &&
                      typeof part.text === "string" &&
                      part.text.includes("stored photo"),
                  ))
            if (isStored) {
              if (Array.isArray(row.content)) {
                storedImg = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
              }
              continue
            }
            remaining.push(row)
          }
          for (const row of remaining) {
            if (
              row.role === "user" &&
              Array.isArray(row.content) &&
              row.content.some(
                (part) => Predicate.isObject(part) && part.type === "text" && part.text === "destination row",
              ) &&
              storedImg !== undefined
            ) {
              row.content.push(structuredClone(storedImg))
            }
          }
          return remaining
        },
      })

      const addPreviewHook = defineHook({
        id: "add_colocated_preview",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => [
          ...rows,
          {
            role: "user" as const,
            content: [
              { type: "text" as const, text: "preview row" },
              { type: "image" as const, mediaType: png.mimeType, data: png.data },
            ],
          },
        ],
      })
      const moveAlongsidePreviewHook = defineHook({
        id: "move_clone_next_to_preview",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          let storedImg: (typeof rows)[number]["content"] extends infer C
            ? C extends readonly (infer P)[]
              ? P | undefined
              : never
            : never
          const remaining: typeof rows = []
          for (const row of rows) {
            if (
              row.role === "user" &&
              Array.isArray(row.content) &&
              row.content.some(
                (part) =>
                  Predicate.isObject(part) &&
                  part.type === "text" &&
                  typeof part.text === "string" &&
                  part.text.includes("stored photo"),
              )
            ) {
              storedImg = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
              continue
            }
            remaining.push(row)
          }
          for (const row of remaining) {
            if (
              row.role === "user" &&
              Array.isArray(row.content) &&
              row.content.some(
                (part) => Predicate.isObject(part) && part.type === "text" && part.text === "preview row",
              ) &&
              storedImg !== undefined
            ) {
              row.content.push(structuredClone(storedImg))
            }
          }
          return remaining
        },
      })

      return Effect.gen(function* () {
        // Case A: Destination was a text-only multipart hook row; copied stored image moved into it is stripped on blind primary.
        const primaryA = new ScriptedProvider([{ reject: new ProviderError("blind", "auth_error") }])
        const visionA = new ScriptedProvider([winner])
        yield* Effect.gen(function* () {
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
        }).pipe(
          Effect.provide(
            makeLayer({
              provider: primaryA,
              model: { model: "blind", fallbacks: ["vision"] },
              models: [
                defineModel({
                  name: "vision",
                  model: "vision",
                  provider: visionA.factory,
                  capabilities: { supportsImages: true },
                }),
              ],
              hooks: [addDestHook, moveCloneHook],
              prompt: { hooks: [addDestHook.id, moveCloneHook.id], includeChat: true },
            }),
          ),
        )
        const [reqBlindA] = primaryA.requests
        const [reqVisionA] = visionA.requests
        expect.assert(reqBlindA && reqVisionA)
        expect(JSON.stringify(reqBlindA.messages)).not.toContain(png.data)
        expect(JSON.stringify(reqVisionA.messages)).toContain(png.data)

        // Case B: Co-located preview part on destination stays unstripped while moved stored copy is stripped on blind primary.
        const primaryB = new ScriptedProvider([{ reject: new ProviderError("blind", "auth_error") }])
        const visionB = new ScriptedProvider([winner])
        yield* Effect.gen(function* () {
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
        }).pipe(
          Effect.provide(
            makeLayer({
              provider: primaryB,
              model: { model: "blind", fallbacks: ["vision"] },
              models: [
                defineModel({
                  name: "vision",
                  model: "vision",
                  provider: visionB.factory,
                  capabilities: { supportsImages: true },
                }),
              ],
              hooks: [addPreviewHook, moveAlongsidePreviewHook],
              prompt: { hooks: [addPreviewHook.id, moveAlongsidePreviewHook.id], includeChat: true },
            }),
          ),
        )
        const [reqBlindB] = primaryB.requests
        const [reqVisionB] = visionB.requests
        expect.assert(reqBlindB && reqVisionB)
        expect(JSON.stringify(reqBlindB.messages).split(png.data)).toHaveLength(2)
        expect(JSON.stringify(reqVisionB.messages).split(png.data)).toHaveLength(3)
      })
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

  it.effect("protects only one preview when a new row shares a surviving preview row's caption and image bytes", () => {
    const addPreviewHook = defineHook({
      id: "add_shared_caption_preview",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => [
        ...rows,
        {
          role: "user" as const,
          content: [
            { type: "text" as const, text: "shared caption" },
            { type: "image" as const, mediaType: png.mimeType, data: png.data },
          ],
        },
      ],
    })
    const moveWithOrder = (newFirst: boolean) =>
      defineHook({
        id: newFirst ? "move_shared_caption_new_first" : "move_shared_caption_preview_first",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          let storedImg: { readonly type: "image"; readonly mediaType: string; readonly data: string } | undefined
          let previewRow: (typeof rows)[number] | undefined
          const others: (typeof rows)[number][] = []
          for (const row of rows) {
            if (hasUserText(row, "stored photo")) {
              if (Array.isArray(row.content)) {
                const found = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
                if (
                  Predicate.isObject(found) &&
                  found.type === "image" &&
                  typeof found.mediaType === "string" &&
                  typeof found.data === "string"
                ) {
                  storedImg = { type: "image", mediaType: found.mediaType, data: found.data }
                }
              }
              continue
            }
            if (hasUserText(row, "shared caption")) {
              if (Array.isArray(row.content)) {
                row.content = structuredClone(row.content)
              }
              previewRow = row
              continue
            }
            others.push(row)
          }
          const moved = [
            {
              role: "user" as const,
              content:
                storedImg === undefined
                  ? "shared caption"
                  : [{ type: "text" as const, text: "shared caption" }, structuredClone(storedImg)],
            },
          ]
          const surviving = previewRow === undefined ? [] : [previewRow]
          return newFirst ? [...others, ...moved, ...surviving] : [...others, ...surviving, ...moved]
        },
      })

    return Effect.gen(function* () {
      for (const newFirst of [true, false]) {
        const reorderHook = moveWithOrder(newFirst)
        const runCase = (withFallback: boolean, blindFails: boolean) =>
          Effect.gen(function* () {
            const primary = new ScriptedProvider([
              blindFails ? { reject: new ProviderError("blind", "auth_error") } : winner,
            ])
            const vision = new ScriptedProvider([winner])
            const models = withFallback
              ? [
                  defineModel({
                    name: "vision",
                    model: "vision",
                    provider: vision.factory,
                    capabilities: { supportsImages: true },
                  }),
                ]
              : []
            yield* Effect.gen(function* () {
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
            }).pipe(
              Effect.provide(
                makeLayer({
                  provider: primary,
                  model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                  models,
                  hooks: [addPreviewHook, reorderHook],
                  prompt: { hooks: [addPreviewHook.id, reorderHook.id], includeChat: true },
                }),
              ),
            )
            return { blind: primary.requests[0], vision: vision.requests[0] }
          })

        const solo = yield* runCase(false, false)
        const paired = yield* runCase(true, true)
        expect.assert(solo.blind && paired.blind && paired.vision)
        expect(paired.blind.messages).toEqual(solo.blind.messages)
        expect(countRequestImages(paired.blind.messages)).toBe(1)
        expect(countRequestImages(paired.vision.messages)).toBe(2)
      }
    })
  })

  it.effect(
    "preserves a deep-cloned mixed row's preview when another stored row with the same image is dropped",
    () => {
      const altPng = {
        mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZU0AAAAASUVORK5CYII=",
      }
      const addMixedPreview = (previewFirst: boolean) =>
        defineHook({
          id: previewFirst ? "add_mixed_preview_first" : "add_mixed_preview_last",
          hook: "prefilter_llm_history",
          execute: async (_, rows) =>
            rows.map((row) => {
              if (!hasUserText(row, "mixed row")) {
                return row
              }
              const preview = { type: "image" as const, mediaType: altPng.mimeType, data: altPng.data }
              if (typeof row.content === "string") {
                const textPart = { type: "text" as const, text: row.content }
                return { ...row, content: [textPart, preview] }
              }
              if (!Array.isArray(row.content)) {
                return row
              }
              if (previewFirst) {
                const [first, ...rest] = row.content
                return { ...row, content: first === undefined ? [preview] : [first, preview, ...rest] }
              }
              return { ...row, content: [...row.content, preview] }
            }),
        })
      const dropOtherAndClone = defineHook({
        id: "drop_other_stored_and_clone",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => structuredClone(rows.filter((row) => !hasUserText(row, "other stored"))),
      })

      return Effect.gen(function* () {
        for (const previewFirst of [false, true]) {
          const previewHook = addMixedPreview(previewFirst)
          const runCase = (withFallback: boolean, blindFails: boolean) =>
            Effect.gen(function* () {
              const primary = new ScriptedProvider([
                blindFails ? { reject: new ProviderError("blind", "auth_error") } : winner,
              ])
              const vision = new ScriptedProvider([winner])
              const models = withFallback
                ? [
                    defineModel({
                      name: "vision",
                      model: "vision",
                      provider: vision.factory,
                      capabilities: { supportsImages: true },
                    }),
                  ]
                : []
              yield* Effect.gen(function* () {
                const { id } = yield* createThread("assistant")
                const state = yield* stateAtRest(id)
                yield* Effect.promise(() =>
                  state.writeFile(
                    "/photo-a.png",
                    Uint8Array.from(Result.getOrThrow(Base64.decode(png.data))).buffer,
                    png.mimeType,
                  ),
                )
                yield* Effect.promise(() =>
                  state.writeFile(
                    "/photo-b.png",
                    Uint8Array.from(Result.getOrThrow(Base64.decode(altPng.data))).buffer,
                    altPng.mimeType,
                  ),
                )
                const refA = yield* (yield* FileStore).attachmentRef(id, parseFilePath("/photo-a.png"), external)
                const refB = yield* (yield* FileStore).attachmentRef(id, parseFilePath("/photo-b.png"), external)
                yield* appendMessages(id, [
                  { role: "user", content: "mixed row", attachments: [refA] },
                  { role: "user", content: "other stored", attachments: [refB] },
                ])
                yield* sendMessage(id, "inspect", { retries: 0 })
              }).pipe(
                Effect.provide(
                  makeLayer({
                    provider: primary,
                    model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                    models,
                    hooks: [previewHook, dropOtherAndClone],
                    prompt: { hooks: [previewHook.id, dropOtherAndClone.id], includeChat: true },
                  }),
                ),
              )
              return { blind: primary.requests[0], vision: vision.requests[0] }
            })

          const solo = yield* runCase(false, false)
          const paired = yield* runCase(true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          expect(countRequestImages(paired.blind.messages)).toBe(1)
          const serializedBlind = JSON.stringify(paired.blind.messages)
          expect(serializedBlind).toContain(altPng.data)
          expect(serializedBlind).not.toContain(png.data)
          expect(countRequestImages(paired.vision.messages)).toBe(2)
          const serializedVision = JSON.stringify(paired.vision.messages)
          expect(serializedVision).toContain(png.data)
          expect(serializedVision).toContain(altPng.data)
        }
      })
    },
  )

  it.effect(
    "retires removed preview counts from a surviving mixed row so a copied stored image is still stripped",
    () => {
      const altPng = {
        mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZU0AAAAASUVORK5CYII=",
      }
      const addPreviewHook = defineHook({
        id: "add_removable_mixed_preview",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (!hasUserText(row, "shared caption")) {
              return row
            }
            const preview = { type: "image" as const, mediaType: altPng.mimeType, data: altPng.data }
            const images = Array.isArray(row.content)
              ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
              : []
            return { ...row, content: [{ type: "text" as const, text: "shared caption" }, ...images, preview] }
          }),
      })
      const removeAndCopyHook = (collapseToString: boolean) =>
        defineHook({
          id: collapseToString ? "remove_preview_collapse_copy_stored" : "remove_preview_filter_copy_stored",
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            let storedB: { readonly type: "image"; readonly mediaType: string; readonly data: string } | undefined
            const kept: (typeof rows)[number][] = []
            for (const row of rows) {
              if (hasUserText(row, "other stored")) {
                if (Array.isArray(row.content)) {
                  const found = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
                  if (
                    Predicate.isObject(found) &&
                    found.type === "image" &&
                    typeof found.mediaType === "string" &&
                    typeof found.data === "string"
                  ) {
                    storedB = { type: "image", mediaType: found.mediaType, data: found.data }
                  }
                }
                continue
              }
              if (hasUserText(row, "shared caption")) {
                if (collapseToString) {
                  row.content = "shared caption"
                } else if (Array.isArray(row.content)) {
                  const next = row.content.filter(
                    (part) => !(Predicate.isObject(part) && part.type === "image" && part.data === altPng.data),
                  )
                  row.content =
                    next.length === 1 &&
                    Predicate.isObject(next[0]) &&
                    next[0].type === "text" &&
                    typeof next[0].text === "string"
                      ? next[0].text
                      : next
                }
              }
              kept.push(row)
            }
            const copied =
              storedB === undefined
                ? { role: "user" as const, content: "shared caption" }
                : {
                    role: "user" as const,
                    content: [{ type: "text" as const, text: "shared caption" }, structuredClone(storedB)],
                  }
            return [...kept, copied]
          },
        })

      return Effect.gen(function* () {
        for (const collapseToString of [false, true]) {
          const rewriteHook = removeAndCopyHook(collapseToString)
          const runCase = (withFallback: boolean, blindFails: boolean) =>
            Effect.gen(function* () {
              const primary = new ScriptedProvider([
                blindFails ? { reject: new ProviderError("blind", "auth_error") } : winner,
              ])
              const vision = new ScriptedProvider([winner])
              const models = withFallback
                ? [
                    defineModel({
                      name: "vision",
                      model: "vision",
                      provider: vision.factory,
                      capabilities: { supportsImages: true },
                    }),
                  ]
                : []
              yield* Effect.gen(function* () {
                const { id } = yield* createThread("assistant")
                const state = yield* stateAtRest(id)
                yield* Effect.promise(() =>
                  state.writeFile(
                    "/photo-a.png",
                    Uint8Array.from(Result.getOrThrow(Base64.decode(png.data))).buffer,
                    png.mimeType,
                  ),
                )
                yield* Effect.promise(() =>
                  state.writeFile(
                    "/photo-b.png",
                    Uint8Array.from(Result.getOrThrow(Base64.decode(altPng.data))).buffer,
                    altPng.mimeType,
                  ),
                )
                const refA = yield* (yield* FileStore).attachmentRef(id, parseFilePath("/photo-a.png"), external)
                const refB = yield* (yield* FileStore).attachmentRef(id, parseFilePath("/photo-b.png"), external)
                yield* appendMessages(id, [
                  { role: "user", content: "shared caption", attachments: [refA] },
                  { role: "user", content: "other stored", attachments: [refB] },
                ])
                yield* sendMessage(id, "inspect", { retries: 0 })
              }).pipe(
                Effect.provide(
                  makeLayer({
                    provider: primary,
                    model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                    models,
                    hooks: [addPreviewHook, rewriteHook],
                    prompt: { hooks: [addPreviewHook.id, rewriteHook.id], includeChat: true },
                  }),
                ),
              )
              return { blind: primary.requests[0], vision: vision.requests[0] }
            })

          const solo = yield* runCase(false, false)
          const paired = yield* runCase(true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          expect(countRequestImages(paired.blind.messages)).toBe(0)
          expect(countRequestImages(paired.vision.messages)).toBe(collapseToString ? 1 : 2)
        }
      })
    },
  )

  it.effect(
    "prefers an exact row match when a deep-cloned mixed row shares a caption and image with a dropped stored row",
    () => {
      const altPng = {
        mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZU0AAAAASUVORK5CYII=",
      }
      const normalizeAndPreviewHook = defineHook({
        id: "normalize_shared_caption_and_add_preview",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "row one")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return { ...row, content: [{ type: "text" as const, text: "shared caption" }, ...images] }
            }
            if (hasUserText(row, "row two")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content: [
                  { type: "text" as const, text: "shared caption" },
                  ...images,
                  { type: "image" as const, mediaType: altPng.mimeType, data: altPng.data },
                ],
              }
            }
            return row
          }),
      })
      const dropFirstAndCloneHook = defineHook({
        id: "drop_first_shared_caption_and_clone",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          let dropped = false
          const kept = rows.filter((row) => {
            if (!dropped && hasUserText(row, "shared caption")) {
              dropped = true
              return false
            }
            return true
          })
          return structuredClone(kept)
        },
      })

      return Effect.gen(function* () {
        const runCase = (withFallback: boolean, blindFails: boolean) =>
          Effect.gen(function* () {
            const primary = new ScriptedProvider([
              blindFails ? { reject: new ProviderError("blind", "auth_error") } : winner,
            ])
            const vision = new ScriptedProvider([winner])
            const models = withFallback
              ? [
                  defineModel({
                    name: "vision",
                    model: "vision",
                    provider: vision.factory,
                    capabilities: { supportsImages: true },
                  }),
                ]
              : []
            yield* Effect.gen(function* () {
              const { id } = yield* createThread("assistant")
              const state = yield* stateAtRest(id)
              yield* Effect.promise(() =>
                state.writeFile(
                  "/photo-a.png",
                  Uint8Array.from(Result.getOrThrow(Base64.decode(png.data))).buffer,
                  png.mimeType,
                ),
              )
              yield* Effect.promise(() =>
                state.writeFile(
                  "/photo-b.png",
                  Uint8Array.from(Result.getOrThrow(Base64.decode(altPng.data))).buffer,
                  altPng.mimeType,
                ),
              )
              const refA = yield* (yield* FileStore).attachmentRef(id, parseFilePath("/photo-a.png"), external)
              const refB = yield* (yield* FileStore).attachmentRef(id, parseFilePath("/photo-b.png"), external)
              yield* appendMessages(id, [
                { role: "user", content: "row one", attachments: [refA, refB, refA] },
                { role: "user", content: "row two", attachments: [refA] },
              ])
              yield* sendMessage(id, "inspect", { retries: 0 })
            }).pipe(
              Effect.provide(
                makeLayer({
                  provider: primary,
                  model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                  models,
                  hooks: [normalizeAndPreviewHook, dropFirstAndCloneHook],
                  prompt: { hooks: [normalizeAndPreviewHook.id, dropFirstAndCloneHook.id], includeChat: true },
                }),
              ),
            )
            return { blind: primary.requests[0], vision: vision.requests[0] }
          })

        const solo = yield* runCase(false, false)
        const paired = yield* runCase(true, true)
        expect.assert(solo.blind && paired.blind && paired.vision)
        expect(paired.blind.messages).toEqual(solo.blind.messages)
        expect(countRequestImages(paired.blind.messages)).toBe(1)
        const serializedBlind = JSON.stringify(paired.blind.messages)
        expect(serializedBlind).toContain(altPng.data)
        expect(serializedBlind).not.toContain(png.data)
        expect(countRequestImages(paired.vision.messages)).toBe(2)
        const serializedVision = JSON.stringify(paired.vision.messages)
        expect(serializedVision).toContain(png.data)
        expect(serializedVision).toContain(altPng.data)
      })
    },
  )

  it.effect(
    "strips a deep-cloned stored image row when a dropped preview row had the same caption and image in reverse part order",
    () => {
      const addReversedPreviewHook = defineHook({
        id: "add_reversed_preview_row",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => [
          {
            role: "user" as const,
            content: [
              { type: "image" as const, mediaType: png.mimeType, data: png.data },
              { type: "text" as const, text: "same caption" },
            ],
          },
          ...rows.map((row) => {
            if (!hasUserText(row, "stored photo")) {
              return row
            }
            const images = Array.isArray(row.content)
              ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
              : []
            return {
              ...row,
              content:
                images.length === 0 ? "same caption" : [{ type: "text" as const, text: "same caption" }, ...images],
            }
          }),
        ],
      })
      const dropReversedAndCloneHook = defineHook({
        id: "drop_reversed_preview_and_clone",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          structuredClone(
            rows.filter(
              (row) =>
                !(
                  row.role === "user" &&
                  Array.isArray(row.content) &&
                  Predicate.isObject(row.content[0]) &&
                  row.content[0].type === "image"
                ),
            ),
          ),
      })

      return Effect.gen(function* () {
        const runCase = (withFallback: boolean, blindFails: boolean) =>
          Effect.gen(function* () {
            const primary = new ScriptedProvider([
              blindFails ? { reject: new ProviderError("blind", "auth_error") } : winner,
            ])
            const vision = new ScriptedProvider([winner])
            const models = withFallback
              ? [
                  defineModel({
                    name: "vision",
                    model: "vision",
                    provider: vision.factory,
                    capabilities: { supportsImages: true },
                  }),
                ]
              : []
            yield* Effect.gen(function* () {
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
            }).pipe(
              Effect.provide(
                makeLayer({
                  provider: primary,
                  model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                  models,
                  hooks: [addReversedPreviewHook, dropReversedAndCloneHook],
                  prompt: { hooks: [addReversedPreviewHook.id, dropReversedAndCloneHook.id], includeChat: true },
                }),
              ),
            )
            return { blind: primary.requests[0], vision: vision.requests[0] }
          })

        const solo = yield* runCase(false, false)
        const paired = yield* runCase(true, true)
        expect.assert(solo.blind && paired.blind && paired.vision)
        expect(paired.blind.messages).toEqual(solo.blind.messages)
        expect(countRequestImages(paired.blind.messages)).toBe(0)
        expect(countRequestImages(paired.vision.messages)).toBe(1)
        expect(JSON.stringify(paired.vision.messages)).toContain(png.data)
      })
    },
  )

  it.effect(
    "strips a deep-cloned default-detail stored image when a dropped preview row had detail low with the same caption and bytes",
    () => {
      const addLowDetailPreviewHook = defineHook({
        id: "add_low_detail_preview_row",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => [
          {
            role: "user" as const,
            content: [
              { type: "text" as const, text: "same caption" },
              { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const },
            ],
          },
          ...rows.map((row) => {
            if (!hasUserText(row, "stored photo")) {
              return row
            }
            const images = Array.isArray(row.content)
              ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
              : []
            return {
              ...row,
              content:
                images.length === 0 ? "same caption" : [{ type: "text" as const, text: "same caption" }, ...images],
            }
          }),
        ],
      })
      const dropLowDetailAndCloneHook = defineHook({
        id: "drop_low_detail_preview_and_clone",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          structuredClone(
            rows.filter(
              (row) =>
                !(
                  row.role === "user" &&
                  Array.isArray(row.content) &&
                  row.content.some((part) => Predicate.isObject(part) && part.detail === "low")
                ),
            ),
          ),
      })

      return Effect.gen(function* () {
        const runCase = (withFallback: boolean, blindFails: boolean) =>
          Effect.gen(function* () {
            const primary = new ScriptedProvider([
              blindFails ? { reject: new ProviderError("blind", "auth_error") } : winner,
            ])
            const vision = new ScriptedProvider([winner])
            const models = withFallback
              ? [
                  defineModel({
                    name: "vision",
                    model: "vision",
                    provider: vision.factory,
                    capabilities: { supportsImages: true },
                  }),
                ]
              : []
            yield* Effect.gen(function* () {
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
            }).pipe(
              Effect.provide(
                makeLayer({
                  provider: primary,
                  model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                  models,
                  hooks: [addLowDetailPreviewHook, dropLowDetailAndCloneHook],
                  prompt: { hooks: [addLowDetailPreviewHook.id, dropLowDetailAndCloneHook.id], includeChat: true },
                }),
              ),
            )
            return { blind: primary.requests[0], vision: vision.requests[0] }
          })

        const solo = yield* runCase(false, false)
        const paired = yield* runCase(true, true)
        expect.assert(solo.blind && paired.blind && paired.vision)
        expect(paired.blind.messages).toEqual(solo.blind.messages)
        expect(countRequestImages(paired.blind.messages)).toBe(0)
        expect(countRequestImages(paired.vision.messages)).toBe(1)
        expect(JSON.stringify(paired.vision.messages)).toContain(png.data)
      })
    },
  )

  it("scales linearly when merging thousands of identity-reused stored parts", () => {
    const measure = (count: number) => {
      const reusedStoredParts = Array.from({ length: count }, () =>
        markAttachmentPart({ type: "image" as const, mediaType: png.mimeType, data: png.data }),
      )
      const current: RequestMessage[] = [
        ...reusedStoredParts.map((storedPart) => ({
          role: "user" as const,
          content: [
            { type: "text" as const, text: "shared caption" },
            { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const },
            storedPart,
          ],
        })),
        {
          role: "user" as const,
          content: [
            { type: "text" as const, text: "extra" },
            markAttachmentPart({ type: "image" as const, mediaType: png.mimeType, data: png.data }),
          ],
        },
      ]
      const combinedContent = [
        ...reusedStoredParts,
        { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } },
      ]
      const extraRow = {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "extra" },
          { type: "image" as const, mediaType: png.mimeType, data: png.data },
        ],
      }
      const returned = [{ role: "user" as const, content: combinedContent }, extraRow]
      let partVisits = 0
      const proxiedContent = new Proxy(combinedContent, {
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
      const materialized = [{ role: "user" as const, content: proxiedContent }, extraRow]
      const provenance = captureHistoryProvenance(returned, current, materialized)
      return { provenance, partVisits }
    }

    const small = measure(511)
    const large = measure(4095)
    expect.assert(small.provenance && large.provenance)
    expect(small.provenance[0]?.attachments?.size).toBe(511)
    expect(small.provenance[0]?.attachments?.has(511)).toBe(false)
    expect(small.provenance[1]?.attachments?.has(1)).toBe(true)
    expect(large.provenance[0]?.attachments?.size).toBe(4095)
    expect(large.provenance[0]?.attachments?.has(4095)).toBe(false)
    expect(large.provenance[1]?.attachments?.has(1)).toBe(true)
    expect(large.partVisits).toBeLessThan(4096 * 20)
    expect(large.partVisits / small.partVisits).toBeLessThan(10)
  })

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

  const runDispatchProbe = (
    hooks: ReturnType<typeof defineHook>[],
    mode: "original" | "empty" | "twins" | "empty-twins" = "original",
  ) => {
    const blind = new ScriptedProvider([{ reject: new ProviderError("advance", "auth_error") }])
    const vision = new ScriptedProvider([winner])
    const isEmptyMode = mode === "empty" || mode === "empty-twins"
    const isTwinsMode = mode === "twins" || mode === "empty-twins"
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const state = yield* stateAtRest(id)
      yield* Effect.promise(() =>
        state.writeFile("/p.png", Uint8Array.from(Result.getOrThrow(Base64.decode(png.data))).buffer, png.mimeType),
      )
      const ref = yield* (yield* FileStore).attachmentRef(id, parseFilePath("/p.png"), external)
      yield* appendMessages(id, [
        { role: "user", content: "photo", attachments: [ref] },
        ...(isTwinsMode
          ? [
              {
                role: "assistant" as const,
                content: "first response",
                reasoning_details: JSON.stringify(isEmptyMode ? [] : [{ type: "encrypted", data: "opaque-backup" }]),
                metadata: { reasoning_source: { definition: "scripted", model: "blind" } },
              },
            ]
          : []),
        {
          role: "assistant",
          content: "backup response",
          reasoning_details: JSON.stringify(isEmptyMode ? [] : [{ type: "encrypted", data: "opaque-backup" }]),
          metadata: { reasoning_source: { definition: "vision", model: "vision" } },
        },
      ])
      yield* sendMessage(id, "inspect", { retries: 0 })
      const [blindReq] = blind.requests
      const [visionReq] = vision.requests
      expect.assert(blindReq && visionReq)
      const renderParts = (req: ProviderRequest) =>
        req.messages
          .filter((msg) => msg.role === "user")
          .flatMap((msg) =>
            Array.isArray(msg.content)
              ? msg.content.map((part) => {
                  if (part.type === "text") {
                    return part.text
                  }
                  return part.type === "image" ? (part.detail ?? part.type) : part.type
                })
              : [msg.content],
          )
          .filter((token) => token === "divider" || token === "image" || token === "high" || token === "low")
      const rowsWithDetails = (req: ProviderRequest) =>
        req.messages
          .filter((msg) => msg.role === "assistant" && msg.reasoningDetails !== undefined)
          .map((msg) => msg.content)
      const imageRows = (req: ProviderRequest) =>
        req.messages
          .filter(
            (msg) =>
              msg.role === "user" && Array.isArray(msg.content) && msg.content.some((part) => part.type === "image"),
          )
          .map((msg) => {
            if (!Array.isArray(msg.content)) {
              return undefined
            }
            const firstText = msg.content.find((part) => part.type === "text")
            return firstText?.type === "text" ? firstText.text : undefined
          })
      return {
        blindParts: renderParts(blindReq),
        visionParts: renderParts(visionReq),
        blindDetails: blindReq.messages.find((msg) => msg.role === "assistant")?.reasoningDetails,
        visionDetails: visionReq.messages.find((msg) => msg.role === "assistant")?.reasoningDetails,
        blindRowsWithDetails: rowsWithDetails(blindReq),
        visionRowsWithDetails: rowsWithDetails(visionReq),
        blindImageRows: imageRows(blindReq),
        visionImageRows: imageRows(visionReq),
        blindImageCount: countRequestImages(blindReq.messages),
        visionImageCount: countRequestImages(visionReq.messages),
      }
    }).pipe(
      Effect.provide(
        makeLayer({
          provider: blind,
          model: { model: "blind", fallbacks: ["vision"] },
          models: [
            defineModel({
              name: "vision",
              model: "vision",
              provider: vision.factory,
              capabilities: { supportsImages: true },
            }),
          ],
          hooks,
          prompt: { hooks: hooks.map((hook) => hook.id), includeChat: true },
        }),
      ),
    )
  }

  it.effect(
    "preserves identity for in-place edited image and backup reasoning returned behind one-shot getters",
    () => {
      let contentReads = 0
      let detailsReads = 0
      const oneShot = (obj: object, key: string, value: unknown, counter: () => void) => {
        Object.defineProperty(obj, key, {
          enumerable: true,
          configurable: true,
          get: () => {
            counter()
            if (key === "content" && contentReads !== 1) {
              throw new Error("unexpected second content read")
            }
            if (key === "reasoning_details" && detailsReads !== 1) {
              throw new Error("unexpected second reasoning read")
            }
            return value
          },
        })
      }
      const hook = defineHook({
        id: "one_shot_in_place_mutation_probe",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (row.role === "user" && Array.isArray(row.content)) {
              const image = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
              if (Predicate.isObject(image)) {
                ;(image as { detail?: string }).detail = "high"
                const content = [{ type: "text" as const, text: "divider" }, image]
                oneShot(row, "content", content, () => {
                  contentReads += 1
                })
              }
            }
            if (row.role === "assistant" && Array.isArray(row.reasoning_details)) {
              const [first] = row.reasoning_details
              if (Predicate.isObject(first)) {
                first.format = "edited"
              }
              oneShot(row, "reasoning_details", row.reasoning_details, () => {
                detailsReads += 1
              })
            }
            return row
          }),
      })
      return Effect.gen(function* () {
        const result = yield* runDispatchProbe([hook])
        expect(contentReads).toBe(1)
        expect(detailsReads).toBe(1)
        expect(result.blindParts).toEqual(["divider"])
        expect(result.visionParts).toEqual(["divider", "high"])
        expect(result.blindDetails).toBeUndefined()
        expect(result.visionDetails).toMatchObject([{ type: "encrypted", data: "opaque-backup", format: "edited" }])
      })
    },
  )

  it.effect(
    "preserves ordered attachment and preview positions across surviving content clones and identity-anchored partial clones",
    () => {
      const divider = { type: "text" as const, text: "divider" }
      const layout = defineHook({
        id: "ordered_layout_setup",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (row.role !== "user" || !Array.isArray(row.content)) {
              return row
            }
            const img = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
            if (img === undefined) {
              return row
            }
            Object.assign(row, { content: [img, divider, structuredClone(img)] })
            return row
          }),
      })
      const cloneContentOnly = defineHook({
        id: "ordered_surviving_row_clone_content",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) =>
            row.role === "user" && Array.isArray(row.content)
              ? Object.assign(row, { content: structuredClone(row.content) })
              : row,
          ),
      })
      const fourPartLayout = defineHook({
        id: "ordered_four_part_setup",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (row.role !== "user" || !Array.isArray(row.content)) {
              return row
            }
            const img = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
            if (img === undefined) {
              return row
            }
            Object.assign(row, {
              content: [img, divider, structuredClone(img), { ...structuredClone(img), detail: "low" as const }],
            })
            return row
          }),
      })
      const clonePrefixKeepIdentityTail = defineHook({
        id: "ordered_partial_clone_identity_tail",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) =>
            row.role === "user" && Array.isArray(row.content) && row.content.length >= 4
              ? { ...row, content: [...structuredClone(row.content.slice(0, 3)), row.content[3]] }
              : row,
          ),
      })

      return Effect.gen(function* () {
        const surviving = yield* runDispatchProbe([layout, cloneContentOnly])
        expect(surviving.blindParts).toEqual(["divider", "image"])
        expect(surviving.visionParts).toEqual(["image", "divider", "image"])
        const anchored = yield* runDispatchProbe([fourPartLayout, clonePrefixKeepIdentityTail])
        expect(anchored.blindParts).toEqual(["divider", "image", "low"])
        expect(anchored.visionParts).toEqual(["image", "divider", "image", "low"])
      })
    },
  )

  it.effect(
    "conserves attachment credits across aliased part and message references without stripping appended previews",
    () => {
      const divider = { type: "text" as const, text: "divider" }
      const aliasParts = defineHook({
        id: "alias_same_part_twice",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (row.role !== "user" || !Array.isArray(row.content)) {
              return row
            }
            const img = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
            return img === undefined ? row : Object.assign(row, { content: [img, img, divider] })
          }),
      })
      const appendPreview = defineHook({
        id: "append_identical_preview_part",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (row.role !== "user" || !Array.isArray(row.content)) {
              return row
            }
            const img = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
            if (img !== undefined) {
              row.content.push(structuredClone(img))
            }
            return row
          }),
      })
      const aliasMessage = defineHook({
        id: "alias_stored_message_twice",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          const photo = rows.find(
            (row) =>
              row.role === "user" &&
              Array.isArray(row.content) &&
              row.content.some((part) => Predicate.isObject(part) && part.type === "image"),
          )
          return photo === undefined ? rows : [photo, ...rows]
        },
      })
      const appendPreviewRow = defineHook({
        id: "append_preview_after_aliased_message",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => [
          ...rows,
          {
            role: "user" as const,
            content: [divider, { type: "image" as const, mediaType: png.mimeType, data: png.data }],
          },
        ],
      })

      return Effect.gen(function* () {
        const partAliased = yield* runDispatchProbe([aliasParts, appendPreview])
        expect(partAliased.blindParts).toEqual(["divider", "image"])
        expect(partAliased.visionParts).toEqual(["image", "image", "divider", "image"])
        const msgAliased = yield* runDispatchProbe([aliasMessage, appendPreviewRow])
        expect(msgAliased.blindImageCount).toBe(1)
        expect(msgAliased.visionImageCount).toBe(3)
      })
    },
  )

  it.effect("distinguishes empty arrays from sparse arrays in canonical attachment descriptors", () => {
    const divider = { type: "text" as const, text: "divider" }
    const sparse = (): unknown[] => {
      const arr: unknown[] = []
      arr.length = 1
      return arr
    }
    const addEmptyExt = defineHook({
      id: "add_empty_array_extension",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) => {
          if (row.role !== "user" || !Array.isArray(row.content)) {
            return row
          }
          const img = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
          if (Predicate.isObject(img)) {
            ;(img as Record<string, unknown>).extension = []
            Object.assign(row, { content: [divider, img] })
          }
          return row
        }),
    })
    const cloneToSparse = defineHook({
      id: "clone_and_mutate_to_sparse_array",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) => {
          if (row.role !== "user" || !Array.isArray(row.content)) {
            return row
          }
          const copy = structuredClone(row)
          const img = Array.isArray(copy.content)
            ? copy.content.find((part) => Predicate.isObject(part) && part.type === "image")
            : undefined
          if (Predicate.isObject(img)) {
            ;(img as Record<string, unknown>).extension = sparse()
          }
          return copy
        }),
    })
    const addSparseExt = defineHook({
      id: "add_sparse_array_extension",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) => {
          if (row.role !== "user" || !Array.isArray(row.content)) {
            return row
          }
          const img = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
          if (Predicate.isObject(img)) {
            ;(img as Record<string, unknown>).extension = sparse()
            Object.assign(row, { content: [divider, img] })
          }
          return row
        }),
    })
    const unmodifiedClone = defineHook({
      id: "clone_sparse_array_unmodified",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => structuredClone(rows),
    })

    return Effect.gen(function* () {
      const mutatedSparse = yield* runDispatchProbe([addEmptyExt, cloneToSparse])
      expect(mutatedSparse.blindParts).toEqual(["divider", "image"])
      expect(mutatedSparse.visionParts).toEqual(["divider", "image"])
      const exactSparse = yield* runDispatchProbe([addSparseExt, unmodifiedClone])
      expect(exactSparse.blindParts).toEqual(["divider"])
      expect(exactSparse.visionParts).toEqual(["divider", "image"])
    })
  })

  it.effect("isolates moved or swapped preview references from unrelated message row records", () => {
    const divider = { type: "text" as const, text: "divider" }
    const setupMovedSource = defineHook({
      id: "setup_moved_preview_source",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) => {
          if (row.role !== "user" || !Array.isArray(row.content)) {
            return row
          }
          const img = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
          if (img === undefined) {
            return row
          }
          return Object.assign(row, {
            content: [structuredClone(img), divider, img, { ...structuredClone(img), detail: "low" as const }],
          })
        }),
    })
    const copyWithMovedPreview = (anchorFirst: boolean) =>
      defineHook({
        id: anchorFirst ? "copy_with_moved_preview_first" : "copy_with_moved_preview_last",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.flatMap((row) => {
            if (row.role !== "user" || !Array.isArray(row.content) || row.content.length < 4) {
              return [row]
            }
            const copy = structuredClone(row)
            const tail = row.content.at(3)
            if (tail === undefined) {
              return [row]
            }
            const moved = { role: "user" as const, content: [tail] }
            return anchorFirst ? [moved, copy] : [copy, moved]
          }),
      })
    const setupTwoRows = defineHook({
      id: "setup_two_rows_for_preview_swap",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.flatMap((row) => {
          if (row.role !== "user" || !Array.isArray(row.content)) {
            return [row]
          }
          const img = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
          if (img === undefined) {
            return [row]
          }
          const low = { ...structuredClone(img), detail: "low" as const }
          return [
            { ...row, content: [img, divider, structuredClone(img), low] },
            { ...row, content: [structuredClone(img), divider, img, { ...low }] },
          ]
        }),
    })
    const swapPreviewsBetweenRows = defineHook({
      id: "swap_previews_between_known_rows",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => {
        const users = rows.filter((row) => row.role === "user" && Array.isArray(row.content))
        const [left, right] = users
        if (!left || !right || !Array.isArray(left.content) || !Array.isArray(right.content)) {
          return rows
        }
        const leftPreview = left.content.at(3)
        const rightPreview = right.content.at(3)
        if (leftPreview === undefined || rightPreview === undefined) {
          return rows
        }
        Object.assign(left, { content: [...structuredClone(left.content.slice(0, 3)), rightPreview] })
        Object.assign(right, { content: [...structuredClone(right.content.slice(0, 3)), leftPreview] })
        return rows
      },
    })

    return Effect.gen(function* () {
      const movedFirst = yield* runDispatchProbe([setupMovedSource, copyWithMovedPreview(true)])
      expect(movedFirst.visionParts).toEqual(["low", "image", "divider", "image", "low"])
      expect(movedFirst.blindParts).toEqual(["low", "image", "divider", "low"])
      const movedLast = yield* runDispatchProbe([setupMovedSource, copyWithMovedPreview(false)])
      expect(movedLast.visionParts).toEqual(["image", "divider", "image", "low", "low"])
      expect(movedLast.blindParts).toEqual(["image", "divider", "low", "low"])
      const swapped = yield* runDispatchProbe([setupTwoRows, swapPreviewsBetweenRows])
      expect(swapped.visionParts).toEqual(["image", "divider", "image", "low", "image", "divider", "image", "low"])
      expect(swapped.blindParts).toEqual(["divider", "image", "low", "image", "divider", "low"])
    })
  })

  it.effect("evaluates shared one-shot content element getters once across message and tool_calls arguments", () => {
    const divider = { type: "text" as const, text: "divider" }
    let reads = 0
    const sharedGetterHook = defineHook({
      id: "shared_content_one_shot_getter",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.flatMap((row) => {
          if (row.role !== "user" || !Array.isArray(row.content)) {
            return [row]
          }
          const img = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
          if (!Predicate.isObject(img) || img.type !== "image") {
            return [row]
          }
          const preview = { ...img, detail: "high" as const }
          const sharedContent = [divider, preview]
          Object.defineProperty(sharedContent, "1", {
            enumerable: true,
            configurable: true,
            get() {
              reads += 1
              if (reads > 1) {
                throw new Error("unexpected second shared element read")
              }
              return preview
            },
          })
          return [
            { ...row, content: sharedContent },
            {
              role: "assistant" as const,
              content: "shared",
              tool_calls: [{ id: "call", function: { name: "inspect", arguments: { parts: sharedContent } } }],
            },
            { role: "tool" as const, tool_call_id: "call", name: "inspect", content: "done" },
          ]
        }),
    })

    return Effect.gen(function* () {
      const result = yield* runDispatchProbe([sharedGetterHook])
      expect(reads).toBe(1)
      expect(result.visionParts).toEqual(["divider", "high"])
      expect(result.blindParts).toEqual(["divider", "high"])
    })
  })

  it.effect("keeps independent provenance when identical image parts or reasoning details are interned", () => {
    const divider = { type: "text" as const, text: "divider" }
    const layout = defineHook({
      id: "layout_for_interned_image",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) => {
          if (row.role !== "user" || !Array.isArray(row.content)) {
            return row
          }
          const img = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
          return img === undefined ? row : Object.assign(row, { content: [img, divider, { ...img }] })
        }),
    })
    const internImage = defineHook({
      id: "intern_identical_image_parts",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) => {
          if (row.role !== "user" || !Array.isArray(row.content)) {
            return row
          }
          const img = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
          if (img === undefined) {
            return row
          }
          const interned = structuredClone(img)
          return Object.assign(row, { content: [interned, divider, interned] })
        }),
    })
    const internReasoning = defineHook({
      id: "intern_identical_reasoning_twins",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => {
        const src = rows.find(
          (row) => row.role === "assistant" && Array.isArray(row.reasoning_details) && row.reasoning_details.length > 0,
        )
        const first =
          src?.role === "assistant" && Array.isArray(src.reasoning_details) ? src.reasoning_details[0] : undefined
        if (first === undefined) {
          return rows
        }
        const shared = structuredClone(first)
        return rows.map((row) =>
          row.role === "assistant" && row.reasoning_details !== undefined
            ? Object.assign(row, { reasoning_details: [shared] })
            : row,
        )
      },
    })

    return Effect.gen(function* () {
      const internedImages = yield* runDispatchProbe([layout, internImage])
      expect(internedImages.visionParts).toEqual(["image", "divider", "image"])
      expect(internedImages.blindParts).toEqual(["divider", "image"])
      const internedDetails = yield* runDispatchProbe([internReasoning], "twins")
      expect(internedDetails.blindRowsWithDetails).toEqual(["first response"])
      expect(internedDetails.visionRowsWithDetails).toEqual(["backup response"])
    })
  })

  it.effect("preserves source on moved empty reasoning_details arrays including behind getters", () => {
    const moveEmptyDirect = defineHook({
      id: "move_empty_reasoning_array_direct",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) =>
          row.role === "assistant"
            ? { role: "assistant" as const, content: row.content ?? null, reasoning_details: row.reasoning_details }
            : row,
        ),
    })
    const moveEmptyViaGetter = defineHook({
      id: "move_empty_reasoning_array_getter",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) => {
          if (row.role !== "assistant") {
            return row
          }
          return {
            role: "assistant" as const,
            content: row.content ?? null,
            get reasoning_details() {
              return row.reasoning_details
            },
          }
        }),
    })

    return Effect.gen(function* () {
      const direct = yield* runDispatchProbe([moveEmptyDirect], "empty")
      expect(direct.blindDetails).toBeUndefined()
      expect(direct.visionDetails).toEqual([])
      const viaGetter = yield* runDispatchProbe([moveEmptyViaGetter], "empty")
      expect(viaGetter.blindDetails).toBeUndefined()
      expect(viaGetter.visionDetails).toEqual([])
    })
  })

  it.effect("keeps exact ordered-row matching when cloned rows swap foreign preview identities", () => {
    const divider = { type: "text" as const, text: "divider" }
    const twoCaptionedRows = defineHook({
      id: "two_captioned_rows_for_clone_swap",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.flatMap((row) => {
          if (row.role !== "user" || !Array.isArray(row.content)) {
            return [row]
          }
          const img = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
          if (img === undefined) {
            return [row]
          }
          const low = { ...structuredClone(img), detail: "low" as const }
          return [
            { ...row, content: [img, divider, structuredClone(img), low, { type: "text" as const, text: "left" }] },
            {
              ...row,
              content: [structuredClone(img), divider, img, { ...low }, { type: "text" as const, text: "right" }],
            },
          ]
        }),
    })
    const cloneWithSwappedPreview = (swapForeign: boolean) =>
      defineHook({
        id: swapForeign ? "clone_rows_swapping_foreign_previews" : "clone_rows_keeping_own_previews",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          const users = rows.filter((row) => row.role === "user" && Array.isArray(row.content))
          const [left, right] = users
          if (!left || !right || !Array.isArray(left.content) || !Array.isArray(right.content)) {
            return rows
          }
          return rows.map((row) => {
            if (row !== left && row !== right) {
              return row
            }
            const copy = structuredClone(row)
            const peer = row === left ? right : left
            const source = swapForeign ? peer : row
            const preview = Array.isArray(source.content) ? source.content.at(3) : undefined
            if (Array.isArray(copy.content) && preview !== undefined) {
              copy.content[3] = preview
            }
            return copy
          })
        },
      })

    return Effect.gen(function* () {
      const own = yield* runDispatchProbe([twoCaptionedRows, cloneWithSwappedPreview(false)])
      expect(own.visionParts).toEqual(["image", "divider", "image", "low", "image", "divider", "image", "low"])
      expect(own.blindParts).toEqual(["divider", "image", "low", "image", "divider", "low"])
      const foreign = yield* runDispatchProbe([twoCaptionedRows, cloneWithSwappedPreview(true)])
      expect(foreign.visionParts).toEqual(["image", "divider", "image", "low", "image", "divider", "image", "low"])
      expect(foreign.blindParts).toEqual(["divider", "image", "low", "image", "divider", "low"])
    })
  })

  it.effect("protects an intact cloned preview-only row even after its preview identity is moved out", () => {
    const divider = { type: "text" as const, text: "divider" }
    const splitStoredAndPreview = defineHook({
      id: "split_stored_and_preview_only_rows",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.flatMap((row) => {
          if (row.role !== "user" || !Array.isArray(row.content)) {
            return [row]
          }
          const img = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
          if (img === undefined) {
            return [row]
          }
          return [
            { ...row, content: [img, { type: "text" as const, text: "original stored" }] },
            { role: "user" as const, content: [divider, structuredClone(img)] },
          ]
        }),
    })
    const cloneIntactAndMove = defineHook({
      id: "clone_intact_preview_row_and_move_preview",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => {
        const users = rows.filter((row) => row.role === "user" && Array.isArray(row.content))
        const [stored, preview] = users
        const storedImg = Array.isArray(stored?.content) ? stored.content.at(0) : undefined
        const previewImg = Array.isArray(preview?.content) ? preview.content.at(1) : undefined
        if (!stored || !preview || storedImg === undefined || previewImg === undefined) {
          return rows
        }
        const rest = rows.filter((row) => row !== stored && row !== preview)
        return [
          structuredClone(preview),
          { role: "user" as const, content: [{ type: "text" as const, text: "extra copy" }, previewImg] },
          {
            role: "user" as const,
            content: [{ type: "text" as const, text: "moved stored" }, structuredClone(storedImg)],
          },
          ...rest,
        ]
      },
    })

    return Effect.gen(function* () {
      const result = yield* runDispatchProbe([splitStoredAndPreview, cloneIntactAndMove])
      expect(result.visionParts).toEqual(["divider", "image", "image", "image"])
      expect(result.blindImageRows).toEqual(["divider", "extra copy"])
    })
  })

  it.effect("evaluates shared collection getters once across Map and Set aliases", () => {
    const divider = { type: "text" as const, text: "divider" }
    const runCollectionKind = (kind: "map" | "set") => {
      let reads = 0
      const hook = defineHook({
        id: `shared_collection_getter_${kind}`,
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (row.role !== "user" || !Array.isArray(row.content)) {
              return row
            }
            const img = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
            if (!Predicate.isObject(img) || img.type !== "image") {
              return row
            }
            const parts = [divider, { ...img, detail: "high" as const }]
            const preview = parts.at(1)
            Object.defineProperty(parts, "1", {
              enumerable: true,
              configurable: true,
              get() {
                reads += 1
                if (reads > 1) {
                  throw new Error("unexpected second collection element read")
                }
                return preview
              },
            })
            const collection = kind === "map" ? new Map([["content", parts]]) : new Set([parts])
            return Object.assign(row, { content: parts, collection })
          }),
      })
      return Effect.map(runDispatchProbe([hook]), (res) => ({ reads, res }))
    }

    return Effect.gen(function* () {
      const mapRun = yield* runCollectionKind("map")
      expect(mapRun.reads).toBe(1)
      expect(mapRun.res.blindParts).toEqual(["divider", "high"])
      expect(mapRun.res.visionParts).toEqual(["divider", "high"])
      const setRun = yield* runCollectionKind("set")
      expect(setRun.reads).toBe(1)
      expect(setRun.res.blindParts).toEqual(["divider", "high"])
      expect(setRun.res.visionParts).toEqual(["divider", "high"])
    })
  })

  it.effect("preserves empty reasoning_details provenance across structuredClone(rows) and twin rows", () => {
    const fullHistoryClone = defineHook({
      id: "clone_entire_history_empty_reasoning",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => structuredClone(rows),
    })
    const internEmptyArray = defineHook({
      id: "intern_empty_reasoning_array_twins",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => {
        const src = rows.find((row) => row.role === "assistant" && Array.isArray(row.reasoning_details))
        const shared = src?.role === "assistant" ? structuredClone(src.reasoning_details) : undefined
        if (!Array.isArray(shared)) {
          return rows
        }
        return rows.map((row) => (row.role === "assistant" ? Object.assign(row, { reasoning_details: shared }) : row))
      },
    })

    return Effect.gen(function* () {
      const cloned = yield* runDispatchProbe([fullHistoryClone], "empty")
      expect(cloned.blindDetails).toBeUndefined()
      expect(cloned.visionDetails).toEqual([])
      const twins = yield* runDispatchProbe([internEmptyArray], "empty-twins")
      expect(twins.blindRowsWithDetails).toEqual(["first response"])
      expect(twins.visionRowsWithDetails).toEqual(["backup response"])
    })
  })

  it.effect("matches native structuredClone for pre-getter typed-array bytes and deleted array slots", () => {
    const divider = { type: "text" as const, text: "divider" }
    const makeViewExt = () => {
      const view = new Uint8Array([0, 1, 0]).subarray(1, 2)
      return {
        view,
        get later() {
          view[0] = 2
          return "done"
        },
      }
    }
    const makeDeletedSlotExt = () => {
      const arr = [0, 1]
      Object.defineProperty(arr, "0", {
        enumerable: true,
        configurable: true,
        get() {
          delete arr[1]
          return 0
        },
      })
      return arr
    }
    const expectedByte = structuredClone(makeViewExt()).view.at(0)
    const expectedHasSlot = Object.hasOwn(structuredClone(makeDeletedSlotExt()), 1)
    let observedByte: number | undefined
    let observedHasSlot: boolean | undefined

    const writeHook = defineHook({
      id: "write_typed_view_and_deleted_slot",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) => {
          if (row.role !== "user" || !Array.isArray(row.content)) {
            return row
          }
          const img = row.content.find((part) => Predicate.isObject(part) && part.type === "image")
          if (!Predicate.isObject(img) || img.type !== "image") {
            return row
          }
          return Object.assign(row, {
            content: [
              divider,
              { ...img, detail: "high" as const, extView: makeViewExt(), extArr: makeDeletedSlotExt() },
            ],
          })
        }),
    })
    const readHook = defineHook({
      id: "read_typed_view_and_deleted_slot",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => {
        for (const row of rows) {
          if (row.role !== "user" || !Array.isArray(row.content)) {
            continue
          }
          const part = row.content.find((p) => Predicate.isObject(p) && p.type === "image")
          if (Predicate.isObject(part) && Predicate.isObject(part.extView) && ArrayBuffer.isView(part.extView.view)) {
            observedByte = (part.extView.view as Uint8Array).at(0)
          }
          if (Predicate.isObject(part) && Array.isArray(part.extArr)) {
            observedHasSlot = Object.hasOwn(part.extArr, 1)
          }
        }
        return rows
      },
    })

    return Effect.gen(function* () {
      const result = yield* runDispatchProbe([writeHook, readHook])
      expect(observedByte).toBe(expectedByte)
      expect(observedHasSlot).toBe(expectedHasSlot)
      expect(result.visionParts).toEqual(["divider", "high"])
      expect(result.blindParts).toEqual(["divider", "high"])
    })
  })
})
