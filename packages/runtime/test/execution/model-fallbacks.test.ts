import { describe, expect, it } from "@effect/vitest"
import { defineHook, defineModel, defineProvider, defineTool, ProviderError } from "@standardagents/spec"
import type { LLMMessage, LLMProviderInterface, ProviderRequest } from "@standardagents/spec"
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
import type { ProvenanceStats } from "#runtime/execution/request-provenance.ts"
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

  it("matches fitting context buckets past an oversized head without leaving consumed buckets behind", () => {
    const oversized: RequestMessage = {
      role: "user",
      content: [
        { type: "text", text: "same" },
        markAttachmentPart({ type: "image" as const, mediaType: png.mimeType, data: png.data }),
        markAttachmentPart({ type: "image" as const, mediaType: png.mimeType, data: png.data }),
        markAttachmentPart({ type: "image" as const, mediaType: "image/png", data: "oversizedExtra" }),
      ],
    }
    const singles: RequestMessage[] = Array.from({ length: 256 }, () => ({
      role: "user",
      content: [
        { type: "text", text: "same" },
        markAttachmentPart({ type: "image" as const, mediaType: png.mimeType, data: png.data }),
      ],
    }))
    const current: RequestMessage[] = [oversized, ...singles]
    const returned = Array.from({ length: 256 }, () => ({
      role: "user" as const,
      content: [
        { type: "text" as const, text: "same" },
        { type: "image" as const, mediaType: png.mimeType, data: png.data },
        { type: "image" as const, mediaType: "image/png", data: "brandNewHookImage" },
      ],
    }))
    const stats: ProvenanceStats = { queueVisits: 0, fitChecks: 0 }
    const provenance = captureHistoryProvenance(returned, current, undefined, stats)
    expect.assert(provenance)
    expect(provenance).toHaveLength(256)
    expect(provenance.every((entry) => entry.attachments?.size === 1 && entry.attachments.has(1))).toBe(true)
    expect(stats.queueVisits).toBe(767)
  })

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

  it("caches per-row bucket fit checks and deletes exhausted bucket keys in linear work", () => {
    const current: RequestMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "same" },
          ...Array.from({ length: 256 }, (_, index) =>
            markAttachmentPart({ type: "image" as const, mediaType: "image/png", data: `img-${index}` }),
          ),
        ],
      },
    ]
    const returned = [
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "same" },
          ...Array.from({ length: 255 }, (_, index) => ({
            type: "image" as const,
            mediaType: "image/png",
            data: `img-${index}`,
          })),
          { type: "image" as const, mediaType: "image/png", data: "newImg" },
        ],
      },
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "same" },
          { type: "image" as const, mediaType: "image/png", data: "img-255" },
          { type: "image" as const, mediaType: "image/png", data: "newImg" },
        ],
      },
    ]
    const stats: ProvenanceStats = { queueVisits: 0, fitChecks: 0 }
    const provenance = captureHistoryProvenance(returned, current, undefined, stats)
    expect.assert(provenance)
    expect(provenance[0]?.attachments?.size).toBe(255)
    expect(provenance[0]?.attachments?.has(256)).toBe(false)
    expect(provenance[1]?.attachments?.size).toBe(1)
    expect(provenance[1]?.attachments?.has(1)).toBe(true)
    expect(provenance[1]?.attachments?.has(2)).toBe(false)
    expect(stats.fitChecks).toBe(257)
  })

  it.effect(
    "preserves a deep-cloned preview edited from low to high detail ahead of an unchanged same-byte stored image",
    () => {
      const addLowPreviewAhead = defineHook({
        id: "add_low_preview_before_same_byte_stored",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (!hasUserText(row, "stored photo")) {
              return row
            }
            const preview = {
              type: "image" as const,
              mediaType: png.mimeType,
              data: png.data,
              detail: "low" as const,
            }
            const images = Array.isArray(row.content)
              ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
              : []
            return { ...row, content: [{ type: "text" as const, text: "stored photo" }, preview, ...images] }
          }),
      })
      const promotePreviewDetailAndClone = defineHook({
        id: "promote_preview_detail_high_and_clone",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          structuredClone(
            rows.map((row) => {
              if (!hasUserText(row, "stored photo") || !Array.isArray(row.content)) {
                return row
              }
              return {
                ...row,
                content: row.content.map((part) =>
                  Predicate.isObject(part) && part.type === "image" && part.detail === "low"
                    ? { ...part, detail: "high" as const }
                    : part,
                ),
              }
            }),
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
                  hooks: [addLowPreviewAhead, promotePreviewDetailAndClone],
                  prompt: { hooks: [addLowPreviewAhead.id, promotePreviewDetailAndClone.id], includeChat: true },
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
        expect(JSON.stringify(paired.blind.messages)).toContain('"detail":"high"')
        expect(countRequestImages(paired.vision.messages)).toBe(2)
        const serializedVision = JSON.stringify(paired.vision.messages)
        expect(serializedVision).toContain('"detail":"high"')
        expect(serializedVision.split('"detail":')).toHaveLength(2)
      })
    },
  )

  it.effect(
    "strips a deep-cloned stored image edited to high detail behind an unchanged same-byte low-detail preview",
    () => {
      const addLowPreviewFirst = defineHook({
        id: "add_low_preview_before_edited_stored",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (!hasUserText(row, "stored photo")) {
              return row
            }
            const preview = {
              type: "image" as const,
              mediaType: png.mimeType,
              data: png.data,
              detail: "low" as const,
            }
            const images = Array.isArray(row.content)
              ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
              : []
            return { ...row, content: [{ type: "text" as const, text: "stored photo" }, preview, ...images] }
          }),
      })
      const promoteStoredDetailAndClone = defineHook({
        id: "promote_stored_detail_high_and_clone",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          structuredClone(
            rows.map((row) => {
              if (!hasUserText(row, "stored photo") || !Array.isArray(row.content)) {
                return row
              }
              return {
                ...row,
                content: row.content.map((part) =>
                  Predicate.isObject(part) && part.type === "image" && part.detail === undefined
                    ? { ...part, detail: "high" as const }
                    : part,
                ),
              }
            }),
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
                  hooks: [addLowPreviewFirst, promoteStoredDetailAndClone],
                  prompt: { hooks: [addLowPreviewFirst.id, promoteStoredDetailAndClone.id], includeChat: true },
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
        expect(serializedBlind).toContain('"detail":"low"')
        expect(serializedBlind).not.toContain('"detail":"high"')
        expect(countRequestImages(paired.vision.messages)).toBe(2)
        const serializedVision = JSON.stringify(paired.vision.messages)
        expect(serializedVision).toContain('"detail":"low"')
        expect(serializedVision).toContain('"detail":"high"')
      })
    },
  )

  it.effect(
    "preserves a moved row's default-detail preview when another row's default stored image is promoted to high detail",
    () => {
      const promoteRowBStoredHook = defineHook({
        id: "r13_promote_row_b_stored_high",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (!hasUserText(row, "row b") || !Array.isArray(row.content)) {
              return row
            }
            return {
              ...row,
              content: row.content.map((part) =>
                Predicate.isObject(part) && part.type === "image" ? { ...part, detail: "high" as const } : part,
              ),
            }
          }),
      })
      const appendDefaultPreviewToRowBHook = defineHook({
        id: "r13_append_default_preview_row_b",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (!hasUserText(row, "row b")) {
              return row
            }
            const existing = Array.isArray(row.content) ? row.content : [{ type: "text" as const, text: "row b" }]
            return {
              ...row,
              content: [...existing, { type: "image" as const, mediaType: png.mimeType, data: png.data }],
            }
          }),
      })
      const promoteRowAAndRecaptionRowBHook = defineHook({
        id: "r13_promote_row_a_and_recaption_b",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "row a") && Array.isArray(row.content)) {
              return structuredClone({
                ...row,
                content: row.content.map((part) =>
                  Predicate.isObject(part) && part.type === "image" ? { ...part, detail: "high" as const } : part,
                ),
              })
            }
            if (hasUserText(row, "row b") && Array.isArray(row.content)) {
              return structuredClone({
                ...row,
                content: row.content.map((part) =>
                  Predicate.isObject(part) && part.type === "text" ? { ...part, text: "renamed b" } : part,
                ),
              })
            }
            return row
          }),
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
              yield* appendMessages(id, [
                { role: "user", content: "row a", attachments: [ref] },
                { role: "user", content: "row b", attachments: [ref] },
              ])
              yield* sendMessage(id, "inspect", { retries: 0 })
            }).pipe(
              Effect.provide(
                makeLayer({
                  provider: primary,
                  model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                  models,
                  hooks: [promoteRowBStoredHook, appendDefaultPreviewToRowBHook, promoteRowAAndRecaptionRowBHook],
                  prompt: {
                    hooks: [
                      promoteRowBStoredHook.id,
                      appendDefaultPreviewToRowBHook.id,
                      promoteRowAAndRecaptionRowBHook.id,
                    ],
                    includeChat: true,
                  },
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
        expect(serializedBlind).not.toContain('"detail":"high"')
        expect(serializedBlind).toContain(png.data)
        expect(countRequestImages(paired.vision.messages)).toBe(3)
        expect(JSON.stringify(paired.vision.messages).split('"detail":"high"')).toHaveLength(3)
      })
    },
  )

  it.effect(
    "preserves a second shared-caption row's low-detail preview when a surviving row changes its own cloned preview from high to low detail",
    () => {
      const addSharedCaptionPreviewsHook = defineHook({
        id: "r13_add_shared_caption_previews",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "first shared")) {
              return {
                ...row,
                content: [
                  { type: "text" as const, text: "shared caption" },
                  { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "high" as const },
                ],
              }
            }
            if (hasUserText(row, "second shared")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content: [
                  { type: "text" as const, text: "shared caption" },
                  { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const },
                  ...images,
                ],
              }
            }
            return row
          }),
      })
      const editSurvivingFirstAndCloneSecondHook = defineHook({
        id: "r13_edit_surviving_first_clone_second",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (!Array.isArray(row.content)) {
              return row
            }
            const hasHighPreview = row.content.some((part) => Predicate.isObject(part) && part.detail === "high")
            if (hasHighPreview) {
              row.content = structuredClone([
                { type: "text" as const, text: "shared caption" },
                { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const },
              ])
              return row
            }
            const hasLowPreview = row.content.some((part) => Predicate.isObject(part) && part.detail === "low")
            if (!hasLowPreview) {
              return row
            }
            return structuredClone({
              ...row,
              content: row.content.map((part) =>
                Predicate.isObject(part) && part.type === "image" && part.detail === undefined
                  ? { ...part, detail: "high" as const }
                  : part,
              ),
            })
          }),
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
              yield* appendMessages(id, [
                { role: "user", content: "first shared" },
                { role: "user", content: "second shared", attachments: [ref] },
              ])
              yield* sendMessage(id, "inspect", { retries: 0 })
            }).pipe(
              Effect.provide(
                makeLayer({
                  provider: primary,
                  model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                  models,
                  hooks: [addSharedCaptionPreviewsHook, editSurvivingFirstAndCloneSecondHook],
                  prompt: {
                    hooks: [addSharedCaptionPreviewsHook.id, editSurvivingFirstAndCloneSecondHook.id],
                    includeChat: true,
                  },
                }),
              ),
            )
            return { blind: primary.requests[0], vision: vision.requests[0] }
          })

        const solo = yield* runCase(false, false)
        const paired = yield* runCase(true, true)
        expect.assert(solo.blind && paired.blind && paired.vision)
        expect(paired.blind.messages).toEqual(solo.blind.messages)
        expect(countRequestImages(paired.blind.messages)).toBe(2)
        const serializedBlind = JSON.stringify(paired.blind.messages)
        expect(serializedBlind.split('"detail":"low"')).toHaveLength(3)
        expect(serializedBlind).not.toContain('"detail":"high"')
        expect(countRequestImages(paired.vision.messages)).toBe(3)
        expect(JSON.stringify(paired.vision.messages)).toContain('"detail":"high"')
      })
    },
  )

  it.effect(
    "preserves a promoted high-detail preview when split ahead of an unchanged same-byte stored image sharing the caption",
    () => {
      const addLowPreviewAheadHook = defineHook({
        id: "r13_add_low_preview_for_split_a",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (!hasUserText(row, "stored photo")) {
              return row
            }
            const images = Array.isArray(row.content)
              ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
              : []
            return {
              ...row,
              content: [
                { type: "text" as const, text: "stored photo" },
                { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const },
                ...images,
              ],
            }
          }),
      })
      const splitPromotedPreviewAheadHook = defineHook({
        id: "r13_split_promoted_preview_then_stored",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.flatMap((row) => {
            if (!hasUserText(row, "stored photo") || !Array.isArray(row.content)) {
              return [row]
            }
            const previewPart = row.content.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "low",
            )
            const storedPart = row.content.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === undefined,
            )
            if (previewPart === undefined) {
              return [row]
            }
            return [
              structuredClone({
                role: "user" as const,
                content: [
                  { type: "text" as const, text: "stored photo" },
                  { ...previewPart, detail: "high" as const },
                ],
              }),
              structuredClone({
                role: "user" as const,
                content:
                  storedPart === undefined
                    ? "stored photo"
                    : [{ type: "text" as const, text: "stored photo" }, storedPart],
              }),
            ]
          }),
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
                  hooks: [addLowPreviewAheadHook, splitPromotedPreviewAheadHook],
                  prompt: { hooks: [addLowPreviewAheadHook.id, splitPromotedPreviewAheadHook.id], includeChat: true },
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
        expect(JSON.stringify(paired.blind.messages)).toContain('"detail":"high"')
        expect(countRequestImages(paired.vision.messages)).toBe(2)
        const serializedVision = JSON.stringify(paired.vision.messages)
        expect(serializedVision).toContain('"detail":"high"')
        expect(serializedVision.split('"detail":')).toHaveLength(2)
      })
    },
  )

  it.effect(
    "preserves an unchanged low-detail preview when split ahead of a promoted high-detail stored image sharing the caption",
    () => {
      const addLowPreviewHook = defineHook({
        id: "r13_add_low_preview_for_split_b",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (!hasUserText(row, "stored photo")) {
              return row
            }
            const images = Array.isArray(row.content)
              ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
              : []
            return {
              ...row,
              content: [
                { type: "text" as const, text: "stored photo" },
                { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const },
                ...images,
              ],
            }
          }),
      })
      const splitPreviewThenPromotedStoredHook = defineHook({
        id: "r13_split_low_preview_then_promoted_stored",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.flatMap((row) => {
            if (!hasUserText(row, "stored photo") || !Array.isArray(row.content)) {
              return [row]
            }
            const previewPart = row.content.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "low",
            )
            const storedPart = row.content.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === undefined,
            )
            if (previewPart === undefined) {
              return [row]
            }
            return [
              structuredClone({
                role: "user" as const,
                content: [{ type: "text" as const, text: "stored photo" }, previewPart],
              }),
              structuredClone({
                role: "user" as const,
                content:
                  storedPart === undefined
                    ? "stored photo"
                    : [
                        { type: "text" as const, text: "stored photo" },
                        { ...storedPart, detail: "high" as const },
                      ],
              }),
            ]
          }),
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
                  hooks: [addLowPreviewHook, splitPreviewThenPromotedStoredHook],
                  prompt: {
                    hooks: [addLowPreviewHook.id, splitPreviewThenPromotedStoredHook.id],
                    includeChat: true,
                  },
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
        expect(serializedBlind).toContain('"detail":"low"')
        expect(serializedBlind).not.toContain('"detail":"high"')
        expect(countRequestImages(paired.vision.messages)).toBe(2)
        const serializedVision = JSON.stringify(paired.vision.messages)
        expect(serializedVision).toContain('"detail":"low"')
        expect(serializedVision).toContain('"detail":"high"')
      })
    },
  )

  it.effect(
    "strips stored attachments combined from two source rows in either row order ahead of or behind a promoted preview",
    () => {
      const normalizeSharedSourcesHook = defineHook({
        id: "r14_normalize_shared_sources_reordered",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "source one")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content: [
                  { type: "text" as const, text: "shared caption" },
                  { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const },
                  ...images,
                ],
              }
            }
            if (hasUserText(row, "source two")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [{ type: "text" as const, text: "shared caption" }, ...images],
              }
            }
            return row
          }),
      })
      const combineWithOrder = (previewFirst: boolean) =>
        defineHook({
          id: previewFirst ? "r14_combine_preview_first" : "r14_combine_stored_first",
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            const parts = rows
              .filter((row) => hasUserText(row, "shared caption") && Array.isArray(row.content))
              .flatMap((row) => (Array.isArray(row.content) ? row.content : []))
            const previewPart = parts.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "low",
            )
            const storedParts = parts.filter(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === undefined,
            )
            const previewRow = structuredClone({
              role: "user" as const,
              content:
                previewPart === undefined
                  ? "shared caption"
                  : [
                      { type: "text" as const, text: "shared caption" },
                      { ...previewPart, detail: "high" as const },
                    ],
            })
            const combinedStoredRow = structuredClone({
              role: "user" as const,
              content:
                storedParts.length === 0
                  ? "shared caption"
                  : [{ type: "text" as const, text: "shared caption" }, ...storedParts],
            })
            const pair = previewFirst ? [previewRow, combinedStoredRow] : [combinedStoredRow, previewRow]
            let inserted = false
            return rows.flatMap((row) => {
              if (!hasUserText(row, "shared caption")) {
                return [row]
              }
              if (inserted) {
                return []
              }
              inserted = true
              return pair
            })
          },
        })

      return Effect.gen(function* () {
        for (const previewFirst of [true, false]) {
          const combineHook = combineWithOrder(previewFirst)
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
                yield* appendMessages(id, [
                  { role: "user", content: "source one", attachments: [ref] },
                  { role: "user", content: "source two", attachments: [ref] },
                ])
                yield* sendMessage(id, "inspect", { retries: 0 })
              }).pipe(
                Effect.provide(
                  makeLayer({
                    provider: primary,
                    model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                    models,
                    hooks: [normalizeSharedSourcesHook, combineHook],
                    prompt: {
                      hooks: [normalizeSharedSourcesHook.id, combineHook.id],
                      includeChat: true,
                    },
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
          expect(JSON.stringify(paired.blind.messages)).toContain('"detail":"high"')
          expect(countRequestImages(paired.vision.messages)).toBe(3)
          const serializedVision = JSON.stringify(paired.vision.messages)
          expect(serializedVision).toContain('"detail":"high"')
          expect(serializedVision.split('"detail":')).toHaveLength(2)
        }
      })
    },
  )

  it.effect(
    "strips stored attachments combined into a surviving source row ahead of a promoted high-detail preview",
    () => {
      const normalizeSharedSourcesHook = defineHook({
        id: "r14_normalize_shared_sources_surviving",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "source one")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content: [
                  { type: "text" as const, text: "shared caption" },
                  { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const },
                  ...images,
                ],
              }
            }
            if (hasUserText(row, "source two")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [{ type: "text" as const, text: "shared caption" }, ...images],
              }
            }
            return row
          }),
      })
      const combineIntoSurvivingHook = defineHook({
        id: "r14_combine_into_surviving_row",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          const sharedRows = rows.filter((row) => hasUserText(row, "shared caption"))
          const [, survivingSecond] = sharedRows
          const parts = sharedRows.flatMap((row) => (Array.isArray(row.content) ? row.content : []))
          const previewPart = parts.find(
            (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "low",
          )
          const storedParts = parts.filter(
            (part) => Predicate.isObject(part) && part.type === "image" && part.detail === undefined,
          )
          const previewRow = structuredClone({
            role: "user" as const,
            content:
              previewPart === undefined
                ? "shared caption"
                : [
                    { type: "text" as const, text: "shared caption" },
                    { ...previewPart, detail: "high" as const },
                  ],
          })
          const secondRow =
            survivingSecond === undefined
              ? undefined
              : Object.assign(survivingSecond, {
                  content: structuredClone(
                    storedParts.length === 0
                      ? "shared caption"
                      : [{ type: "text" as const, text: "shared caption" }, ...storedParts],
                  ),
                })
          const replacement = secondRow === undefined ? [previewRow] : [previewRow, secondRow]
          let inserted = false
          return rows.flatMap((row) => {
            if (!hasUserText(row, "shared caption")) {
              return [row]
            }
            if (inserted) {
              return []
            }
            inserted = true
            return replacement
          })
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
                  "/photo.png",
                  Uint8Array.from(Result.getOrThrow(Base64.decode(png.data))).buffer,
                  png.mimeType,
                ),
              )
              const ref = yield* (yield* FileStore).attachmentRef(id, parseFilePath("/photo.png"), external)
              yield* appendMessages(id, [
                { role: "user", content: "source one", attachments: [ref] },
                { role: "user", content: "source two", attachments: [ref] },
              ])
              yield* sendMessage(id, "inspect", { retries: 0 })
            }).pipe(
              Effect.provide(
                makeLayer({
                  provider: primary,
                  model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                  models,
                  hooks: [normalizeSharedSourcesHook, combineIntoSurvivingHook],
                  prompt: {
                    hooks: [normalizeSharedSourcesHook.id, combineIntoSurvivingHook.id],
                    includeChat: true,
                  },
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
        expect(JSON.stringify(paired.blind.messages)).toContain('"detail":"high"')
        expect(countRequestImages(paired.vision.messages)).toBe(3)
        const serializedVision = JSON.stringify(paired.vision.messages)
        expect(serializedVision).toContain('"detail":"high"')
        expect(serializedVision.split('"detail":')).toHaveLength(2)
      })
    },
  )

  it.effect(
    "reserves a matched row's same-partKey preview ahead of a combined two-source row across all order and survival modes",
    () => {
      const prepareRowsHook = defineHook({
        id: "r15_prepare_three_shared_rows_modes",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "source preview row")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [
                        { type: "text" as const, text: "shared caption" },
                        ...images.map((part) =>
                          Predicate.isObject(part) ? { ...part, detail: "low" as const } : part,
                        ),
                      ],
              }
            }
            if (hasUserText(row, "source stored a") || hasUserText(row, "source stored b")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [{ type: "text" as const, text: "shared caption" }, ...images],
              }
            }
            return row
          }),
      })
      const prependDefaultPreviewHook = defineHook({
        id: "r15_prepend_default_preview_modes",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          let prepended = false
          return rows.map((row) => {
            if (prepended || !hasUserText(row, "shared caption")) {
              return row
            }
            prepended = true
            const preview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
            if (!Array.isArray(row.content)) {
              return { ...row, content: [{ type: "text" as const, text: "shared caption" }, preview] }
            }
            const [first, ...rest] = row.content
            return { ...row, content: first === undefined ? [preview] : [first, preview, ...rest] }
          })
        },
      })
      const combineForMode = (mode: "surviving_first" | "cloned_first" | "surviving_second" | "cloned_second") =>
        defineHook({
          id: `r15_combine_and_append_url_${mode}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            const sharedRows = rows.filter((row) => hasUserText(row, "shared caption"))
            const [previewSourceRow, storedSourceA, storedSourceB] = sharedRows
            const storedParts = [storedSourceA, storedSourceB].flatMap((row) =>
              row !== undefined && Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : [],
            )
            const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
            const previewRow = structuredClone({
              role: "user" as const,
              content:
                previewSourceRow !== undefined && Array.isArray(previewSourceRow.content)
                  ? [...previewSourceRow.content, urlPart]
                  : [{ type: "text" as const, text: "shared caption" }, urlPart],
            })
            const combinedContent =
              storedParts.length === 0
                ? "shared caption"
                : [{ type: "text" as const, text: "shared caption" }, ...storedParts]
            const surviving = mode === "surviving_first" || mode === "surviving_second"
            const combinedRow =
              surviving && storedSourceA !== undefined
                ? Object.assign(storedSourceA, { content: structuredClone(combinedContent) })
                : structuredClone({ role: "user" as const, content: combinedContent })
            const combinedFirst = mode === "surviving_first" || mode === "cloned_first"
            const pair = combinedFirst ? [combinedRow, previewRow] : [previewRow, combinedRow]
            let inserted = false
            return rows.flatMap((row) => {
              if (!hasUserText(row, "shared caption")) {
                return [row]
              }
              if (inserted) {
                return []
              }
              inserted = true
              return pair
            })
          },
        })

      return Effect.gen(function* () {
        for (const mode of ["surviving_first", "cloned_first", "surviving_second", "cloned_second"] as const) {
          const combineHook = combineForMode(mode)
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
                yield* appendMessages(id, [
                  { role: "user", content: "source preview row", attachments: [ref] },
                  { role: "user", content: "source stored a", attachments: [ref] },
                  { role: "user", content: "source stored b", attachments: [ref] },
                ])
                yield* sendMessage(id, "inspect", { retries: 0 })
              }).pipe(
                Effect.provide(
                  makeLayer({
                    provider: primary,
                    model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                    models,
                    hooks: [prepareRowsHook, prependDefaultPreviewHook, combineHook],
                    prompt: {
                      hooks: [prepareRowsHook.id, prependDefaultPreviewHook.id, combineHook.id],
                      includeChat: true,
                    },
                  }),
                ),
              )
              return { blind: primary.requests[0], vision: vision.requests[0] }
            })

          const solo = yield* runCase(false, false)
          const paired = yield* runCase(true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          expect(countRequestImages(paired.blind.messages)).toBe(2)
          const serializedBlind = JSON.stringify(paired.blind.messages)
          expect(serializedBlind).toContain("https://example.com/hook-added.png")
          expect(serializedBlind.split(png.data)).toHaveLength(2)
          expect(countRequestImages(paired.vision.messages)).toBe(5)
          const serializedVision = JSON.stringify(paired.vision.messages)
          expect(serializedVision).toContain('"detail":"low"')
          expect(serializedVision).toContain("https://example.com/hook-added.png")
        }
      })
    },
  )

  it.effect("reserves a matched row's promoted high-detail preview ahead of a combined two-source row", () => {
    const prepareRowsHook = defineHook({
      id: "r15_prepare_three_shared_rows_promoted",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) => {
          if (hasUserText(row, "source preview row")) {
            const images = Array.isArray(row.content)
              ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
              : []
            return {
              ...row,
              content:
                images.length === 0
                  ? "shared caption"
                  : [
                      { type: "text" as const, text: "shared caption" },
                      ...images.map((part) => (Predicate.isObject(part) ? { ...part, detail: "low" as const } : part)),
                    ],
            }
          }
          if (hasUserText(row, "source stored a") || hasUserText(row, "source stored b")) {
            const images = Array.isArray(row.content)
              ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
              : []
            return {
              ...row,
              content:
                images.length === 0 ? "shared caption" : [{ type: "text" as const, text: "shared caption" }, ...images],
            }
          }
          return row
        }),
    })
    const prependDefaultPreviewHook = defineHook({
      id: "r15_prepend_default_preview_promoted",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => {
        let prepended = false
        return rows.map((row) => {
          if (prepended || !hasUserText(row, "shared caption")) {
            return row
          }
          prepended = true
          const preview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
          if (!Array.isArray(row.content)) {
            return { ...row, content: [{ type: "text" as const, text: "shared caption" }, preview] }
          }
          const [first, ...rest] = row.content
          return { ...row, content: first === undefined ? [preview] : [first, preview, ...rest] }
        })
      },
    })
    const combineAndPromoteHook = defineHook({
      id: "r15_combine_and_promote_preview",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => {
        const sharedRows = rows.filter((row) => hasUserText(row, "shared caption"))
        const [previewSourceRow, storedSourceA, storedSourceB] = sharedRows
        const storedParts = [storedSourceA, storedSourceB].flatMap((row) =>
          row !== undefined && Array.isArray(row.content)
            ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
            : [],
        )
        const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
        const previewContent =
          previewSourceRow !== undefined && Array.isArray(previewSourceRow.content)
            ? previewSourceRow.content.map((part) =>
                Predicate.isObject(part) && part.type === "image" && part.detail === undefined
                  ? { ...part, detail: "high" as const }
                  : part,
              )
            : [{ type: "text" as const, text: "shared caption" }]
        const previewRow = structuredClone({ role: "user" as const, content: [...previewContent, urlPart] })
        const combinedRow = structuredClone({
          role: "user" as const,
          content:
            storedParts.length === 0
              ? "shared caption"
              : [{ type: "text" as const, text: "shared caption" }, ...storedParts],
        })
        let inserted = false
        return rows.flatMap((row) => {
          if (!hasUserText(row, "shared caption")) {
            return [row]
          }
          if (inserted) {
            return []
          }
          inserted = true
          return [combinedRow, previewRow]
        })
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
                "/photo.png",
                Uint8Array.from(Result.getOrThrow(Base64.decode(png.data))).buffer,
                png.mimeType,
              ),
            )
            const ref = yield* (yield* FileStore).attachmentRef(id, parseFilePath("/photo.png"), external)
            yield* appendMessages(id, [
              { role: "user", content: "source preview row", attachments: [ref] },
              { role: "user", content: "source stored a", attachments: [ref] },
              { role: "user", content: "source stored b", attachments: [ref] },
            ])
            yield* sendMessage(id, "inspect", { retries: 0 })
          }).pipe(
            Effect.provide(
              makeLayer({
                provider: primary,
                model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                models,
                hooks: [prepareRowsHook, prependDefaultPreviewHook, combineAndPromoteHook],
                prompt: {
                  hooks: [prepareRowsHook.id, prependDefaultPreviewHook.id, combineAndPromoteHook.id],
                  includeChat: true,
                },
              }),
            ),
          )
          return { blind: primary.requests[0], vision: vision.requests[0] }
        })

      const solo = yield* runCase(false, false)
      const paired = yield* runCase(true, true)
      expect.assert(solo.blind && paired.blind && paired.vision)
      expect(paired.blind.messages).toEqual(solo.blind.messages)
      expect(countRequestImages(paired.blind.messages)).toBe(2)
      const serializedBlind = JSON.stringify(paired.blind.messages)
      expect(serializedBlind).toContain('"detail":"high"')
      expect(serializedBlind.split(png.data)).toHaveLength(2)
      expect(countRequestImages(paired.vision.messages)).toBe(5)
      expect(JSON.stringify(paired.vision.messages)).toContain('"detail":"low"')
    })
  })

  it.effect(
    "reserves an exact low-detail sibling preview before spending its count on a promoted combined row in either order",
    () => {
      const prepareRowsHook = defineHook({
        id: "r16_prepare_two_shared_rows_split",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "source a")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [
                        { type: "text" as const, text: "shared caption" },
                        ...images.map((part) =>
                          Predicate.isObject(part) ? { ...part, detail: "high" as const } : part,
                        ),
                      ],
              }
            }
            if (hasUserText(row, "source b")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [{ type: "text" as const, text: "shared caption" }, ...images],
              }
            }
            return row
          }),
      })
      const prependLowPreviewHook = defineHook({
        id: "r16_prepend_low_preview_split",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          let prepended = false
          return rows.map((row) => {
            if (prepended || !hasUserText(row, "shared caption")) {
              return row
            }
            prepended = true
            const preview = {
              type: "image" as const,
              mediaType: png.mimeType,
              data: png.data,
              detail: "low" as const,
            }
            if (!Array.isArray(row.content)) {
              return { ...row, content: [{ type: "text" as const, text: "shared caption" }, preview] }
            }
            const [first, ...rest] = row.content
            return { ...row, content: first === undefined ? [preview] : [first, preview, ...rest] }
          })
        },
      })
      const splitAndCombine = (combinedFirst: boolean) =>
        defineHook({
          id: combinedFirst ? "r16_split_and_combine_first" : "r16_split_and_combine_second",
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            const sharedRows = rows.filter((row) => hasUserText(row, "shared caption"))
            const [rowA, rowB] = sharedRows
            const lowPreviewPart =
              rowA !== undefined && Array.isArray(rowA.content)
                ? rowA.content.find(
                    (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "low",
                  )
                : undefined
            const highStoredFromA =
              rowA !== undefined && Array.isArray(rowA.content)
                ? rowA.content.filter(
                    (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "high",
                  )
                : []
            const highStoredFromB =
              rowB !== undefined && Array.isArray(rowB.content)
                ? rowB.content
                    .filter((part) => Predicate.isObject(part) && part.type === "image")
                    .map((part) => (Predicate.isObject(part) ? { ...part, detail: "high" as const } : part))
                : []
            const highStoredParts = [...highStoredFromA, ...highStoredFromB]
            const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
            const siblingPreviewRow = structuredClone({
              role: "user" as const,
              content:
                lowPreviewPart === undefined
                  ? [{ type: "text" as const, text: "shared caption" }, urlPart]
                  : [{ type: "text" as const, text: "shared caption" }, lowPreviewPart, urlPart],
            })
            const combinedRow = structuredClone({
              role: "user" as const,
              content:
                highStoredParts.length === 0
                  ? "shared caption"
                  : [{ type: "text" as const, text: "shared caption" }, ...highStoredParts],
            })
            const pair = combinedFirst ? [combinedRow, siblingPreviewRow] : [siblingPreviewRow, combinedRow]
            let inserted = false
            return rows.flatMap((row) => {
              if (!hasUserText(row, "shared caption")) {
                return [row]
              }
              if (inserted) {
                return []
              }
              inserted = true
              return pair
            })
          },
        })

      return Effect.gen(function* () {
        for (const combinedFirst of [true, false]) {
          const combineHook = splitAndCombine(combinedFirst)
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
                yield* appendMessages(id, [
                  { role: "user", content: "source a", attachments: [ref] },
                  { role: "user", content: "source b", attachments: [ref] },
                ])
                yield* sendMessage(id, "inspect", { retries: 0 })
              }).pipe(
                Effect.provide(
                  makeLayer({
                    provider: primary,
                    model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                    models,
                    hooks: [prepareRowsHook, prependLowPreviewHook, combineHook],
                    prompt: {
                      hooks: [prepareRowsHook.id, prependLowPreviewHook.id, combineHook.id],
                      includeChat: true,
                    },
                  }),
                ),
              )
              return { blind: primary.requests[0], vision: vision.requests[0] }
            })

          const solo = yield* runCase(false, false)
          const paired = yield* runCase(true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          expect(countRequestImages(paired.blind.messages)).toBe(2)
          const serializedBlind = JSON.stringify(paired.blind.messages)
          expect(serializedBlind).toContain('"detail":"low"')
          expect(serializedBlind).not.toContain('"detail":"high"')
          expect(countRequestImages(paired.vision.messages)).toBe(4)
          expect(JSON.stringify(paired.vision.messages).split('"detail":"high"')).toHaveLength(3)
        }
      })
    },
  )

  it.effect(
    "reserves a paired preview when an identity-reused stored part enters a new row across default, reversed, and promoted modes",
    () => {
      const prepareRowsHook = defineHook({
        id: "r16_prepare_three_shared_rows_reused",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "source preview row")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [
                        { type: "text" as const, text: "shared caption" },
                        ...images.map((part) =>
                          Predicate.isObject(part) ? { ...part, detail: "low" as const } : part,
                        ),
                      ],
              }
            }
            if (hasUserText(row, "source stored a") || hasUserText(row, "source stored b")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [{ type: "text" as const, text: "shared caption" }, ...images],
              }
            }
            return row
          }),
      })
      const prependDefaultPreviewHook = defineHook({
        id: "r16_prepend_default_preview_reused",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          let prepended = false
          return rows.map((row) => {
            if (prepended || !hasUserText(row, "shared caption")) {
              return row
            }
            prepended = true
            const preview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
            if (!Array.isArray(row.content)) {
              return { ...row, content: [{ type: "text" as const, text: "shared caption" }, preview] }
            }
            const [first, ...rest] = row.content
            return { ...row, content: first === undefined ? [preview] : [first, preview, ...rest] }
          })
        },
      })
      const combineWithReusedStored = (
        mode: "default_combined_first" | "default_preview_first" | "promoted_combined_first",
      ) =>
        defineHook({
          id: `r16_combine_reused_${mode}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            const sharedRows = rows.filter((row) => hasUserText(row, "shared caption"))
            const [previewSourceRow, storedSourceA, storedSourceB] = sharedRows
            const storedParts = [storedSourceA, storedSourceB].flatMap((row) =>
              row !== undefined && Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : [],
            )
            const sourceParts =
              previewSourceRow !== undefined && Array.isArray(previewSourceRow.content) ? previewSourceRow.content : []
            const defaultPreviewPart = sourceParts.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === undefined,
            )
            const lowStoredPart = sourceParts.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "low",
            )
            const basePreview = Predicate.isObject(defaultPreviewPart) ? structuredClone(defaultPreviewPart) : undefined
            const clonedPreview =
              basePreview !== undefined && mode === "promoted_combined_first"
                ? { ...basePreview, detail: "high" as const }
                : basePreview
            const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
            const previewRow = {
              role: "user" as const,
              content: [
                { type: "text" as const, text: "shared caption" },
                ...(clonedPreview === undefined ? [] : [clonedPreview]),
                ...(lowStoredPart === undefined ? [] : [lowStoredPart]),
                urlPart,
              ],
            }
            const combinedRow = structuredClone({
              role: "user" as const,
              content:
                storedParts.length === 0
                  ? "shared caption"
                  : [{ type: "text" as const, text: "shared caption" }, ...storedParts],
            })
            const pair = mode === "default_preview_first" ? [previewRow, combinedRow] : [combinedRow, previewRow]
            let inserted = false
            return rows.flatMap((row) => {
              if (!hasUserText(row, "shared caption")) {
                return [row]
              }
              if (inserted) {
                return []
              }
              inserted = true
              return pair
            })
          },
        })

      return Effect.gen(function* () {
        for (const mode of ["default_combined_first", "default_preview_first", "promoted_combined_first"] as const) {
          const combineHook = combineWithReusedStored(mode)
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
                yield* appendMessages(id, [
                  { role: "user", content: "source preview row", attachments: [ref] },
                  { role: "user", content: "source stored a", attachments: [ref] },
                  { role: "user", content: "source stored b", attachments: [ref] },
                ])
                yield* sendMessage(id, "inspect", { retries: 0 })
              }).pipe(
                Effect.provide(
                  makeLayer({
                    provider: primary,
                    model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                    models,
                    hooks: [prepareRowsHook, prependDefaultPreviewHook, combineHook],
                    prompt: {
                      hooks: [prepareRowsHook.id, prependDefaultPreviewHook.id, combineHook.id],
                      includeChat: true,
                    },
                  }),
                ),
              )
              return { blind: primary.requests[0], vision: vision.requests[0] }
            })

          const solo = yield* runCase(false, false)
          const paired = yield* runCase(true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          expect(countRequestImages(paired.blind.messages)).toBe(2)
          const serializedBlind = JSON.stringify(paired.blind.messages)
          expect(serializedBlind).toContain("https://example.com/hook-added.png")
          expect(serializedBlind.split(png.data)).toHaveLength(2)
          expect(countRequestImages(paired.vision.messages)).toBe(5)
          expect(JSON.stringify(paired.vision.messages)).toContain('"detail":"low"')
        }
      })
    },
  )

  it.effect("reserves a split low preview on a sibling row when its caption is edited across ordering modes", () => {
    const prepareRowsHook = defineHook({
      id: "r17_prepare_split_rows_edited",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) => {
          if (hasUserText(row, "source a")) {
            const images = Array.isArray(row.content)
              ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
              : []
            return {
              ...row,
              content:
                images.length === 0
                  ? "shared caption"
                  : [
                      { type: "text" as const, text: "shared caption" },
                      ...images.map((part) => (Predicate.isObject(part) ? { ...part, detail: "high" as const } : part)),
                    ],
            }
          }
          if (hasUserText(row, "source b")) {
            const images = Array.isArray(row.content)
              ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
              : []
            return {
              ...row,
              content:
                images.length === 0 ? "shared caption" : [{ type: "text" as const, text: "shared caption" }, ...images],
            }
          }
          return row
        }),
    })
    const prependLowPreviewHook = defineHook({
      id: "r17_prepend_low_preview_edited",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => {
        let prepended = false
        return rows.map((row) => {
          if (prepended || !hasUserText(row, "shared caption")) {
            return row
          }
          prepended = true
          const preview = {
            type: "image" as const,
            mediaType: png.mimeType,
            data: png.data,
            detail: "low" as const,
          }
          if (!Array.isArray(row.content)) {
            return { ...row, content: [{ type: "text" as const, text: "shared caption" }, preview] }
          }
          const [first, ...rest] = row.content
          return { ...row, content: first === undefined ? [preview] : [first, preview, ...rest] }
        })
      },
    })
    const splitAndEditCaption = (mode: "sibling_first" | "combined_first" | "both_captions_edited") =>
      defineHook({
        id: `r17_split_edit_${mode}`,
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          const sharedRows = rows.filter((row) => hasUserText(row, "shared caption"))
          const [rowA, rowB] = sharedRows
          const lowPreviewPart =
            rowA !== undefined && Array.isArray(rowA.content)
              ? rowA.content.find((part) => Predicate.isObject(part) && part.type === "image" && part.detail === "low")
              : undefined
          const highStoredFromA =
            rowA !== undefined && Array.isArray(rowA.content)
              ? rowA.content.filter(
                  (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "high",
                )
              : []
          const highStoredFromB =
            rowB !== undefined && Array.isArray(rowB.content)
              ? rowB.content
                  .filter((part) => Predicate.isObject(part) && part.type === "image")
                  .map((part) => (Predicate.isObject(part) ? { ...part, detail: "high" as const } : part))
              : []
          const highStoredParts = [...highStoredFromA, ...highStoredFromB]
          const combinedCaption = mode === "both_captions_edited" ? "edited combined caption" : "shared caption"
          const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
          const siblingPreviewRow = structuredClone({
            role: "user" as const,
            content:
              lowPreviewPart === undefined
                ? [{ type: "text" as const, text: "edited preview caption" }, urlPart]
                : [{ type: "text" as const, text: "edited preview caption" }, lowPreviewPart, urlPart],
          })
          const combinedRow = structuredClone({
            role: "user" as const,
            content:
              highStoredParts.length === 0
                ? combinedCaption
                : [{ type: "text" as const, text: combinedCaption }, ...highStoredParts],
          })
          const pair = mode === "sibling_first" ? [siblingPreviewRow, combinedRow] : [combinedRow, siblingPreviewRow]
          let inserted = false
          return rows.flatMap((row) => {
            if (!hasUserText(row, "shared caption")) {
              return [row]
            }
            if (inserted) {
              return []
            }
            inserted = true
            return pair
          })
        },
      })

    return Effect.gen(function* () {
      for (const mode of ["sibling_first", "combined_first", "both_captions_edited"] as const) {
        const combineHook = splitAndEditCaption(mode)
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
              yield* appendMessages(id, [
                { role: "user", content: "source a", attachments: [ref] },
                { role: "user", content: "source b", attachments: [ref] },
              ])
              yield* sendMessage(id, "inspect", { retries: 0 })
            }).pipe(
              Effect.provide(
                makeLayer({
                  provider: primary,
                  model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                  models,
                  hooks: [prepareRowsHook, prependLowPreviewHook, combineHook],
                  prompt: {
                    hooks: [prepareRowsHook.id, prependLowPreviewHook.id, combineHook.id],
                    includeChat: true,
                  },
                }),
              ),
            )
            return { blind: primary.requests[0], vision: vision.requests[0] }
          })

        const solo = yield* runCase(false, false)
        const paired = yield* runCase(true, true)
        expect.assert(solo.blind && paired.blind && paired.vision)
        expect(paired.blind.messages).toEqual(solo.blind.messages)
        expect(countRequestImages(paired.blind.messages)).toBe(2)
        const serializedBlind = JSON.stringify(paired.blind.messages)
        expect(serializedBlind).toContain('"detail":"low"')
        expect(serializedBlind).not.toContain('"detail":"high"')
        expect(countRequestImages(paired.vision.messages)).toBe(4)
        expect(JSON.stringify(paired.vision.messages).split('"detail":"high"')).toHaveLength(3)
      }
    })
  })

  it.effect("reserves a paired preview when an identity-reused stored part enters a row with an edited caption", () => {
    const prepareRowsHook = defineHook({
      id: "r17_prepare_three_shared_edited",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) => {
          if (hasUserText(row, "source preview row")) {
            const images = Array.isArray(row.content)
              ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
              : []
            return {
              ...row,
              content:
                images.length === 0
                  ? "shared caption"
                  : [
                      { type: "text" as const, text: "shared caption" },
                      ...images.map((part) => (Predicate.isObject(part) ? { ...part, detail: "low" as const } : part)),
                    ],
            }
          }
          if (hasUserText(row, "source stored a") || hasUserText(row, "source stored b")) {
            const images = Array.isArray(row.content)
              ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
              : []
            return {
              ...row,
              content:
                images.length === 0 ? "shared caption" : [{ type: "text" as const, text: "shared caption" }, ...images],
            }
          }
          return row
        }),
    })
    const prependDefaultPreviewHook = defineHook({
      id: "r17_prepend_default_preview_edited",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => {
        let prepended = false
        return rows.map((row) => {
          if (prepended || !hasUserText(row, "shared caption")) {
            return row
          }
          prepended = true
          const preview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
          if (!Array.isArray(row.content)) {
            return { ...row, content: [{ type: "text" as const, text: "shared caption" }, preview] }
          }
          const [first, ...rest] = row.content
          return { ...row, content: first === undefined ? [preview] : [first, preview, ...rest] }
        })
      },
    })
    const combineWithEditedPreviewRow = (
      mode: "promoted_combined_first" | "promoted_preview_first" | "default_combined_first" | "promoted_both_edited",
    ) =>
      defineHook({
        id: `r17_combine_edited_${mode}`,
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          const sharedRows = rows.filter((row) => hasUserText(row, "shared caption"))
          const [previewSourceRow, storedSourceA, storedSourceB] = sharedRows
          const storedParts = [storedSourceA, storedSourceB].flatMap((row) =>
            row !== undefined && Array.isArray(row.content)
              ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
              : [],
          )
          const sourceParts =
            previewSourceRow !== undefined && Array.isArray(previewSourceRow.content) ? previewSourceRow.content : []
          const defaultPreviewPart = sourceParts.find(
            (part) => Predicate.isObject(part) && part.type === "image" && part.detail === undefined,
          )
          const lowStoredPart = sourceParts.find(
            (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "low",
          )
          const basePreview = Predicate.isObject(defaultPreviewPart) ? structuredClone(defaultPreviewPart) : undefined
          const clonedPreview =
            basePreview !== undefined && mode !== "default_combined_first"
              ? { ...basePreview, detail: "high" as const }
              : basePreview
          const combinedCaption = mode === "promoted_both_edited" ? "edited combined caption" : "shared caption"
          const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
          const previewRow = {
            role: "user" as const,
            content: [
              { type: "text" as const, text: "edited preview caption" },
              ...(clonedPreview === undefined ? [] : [clonedPreview]),
              ...(lowStoredPart === undefined ? [] : [lowStoredPart]),
              urlPart,
            ],
          }
          const combinedRow = structuredClone({
            role: "user" as const,
            content:
              storedParts.length === 0
                ? combinedCaption
                : [{ type: "text" as const, text: combinedCaption }, ...storedParts],
          })
          const pair = mode === "promoted_preview_first" ? [previewRow, combinedRow] : [combinedRow, previewRow]
          let inserted = false
          return rows.flatMap((row) => {
            if (!hasUserText(row, "shared caption")) {
              return [row]
            }
            if (inserted) {
              return []
            }
            inserted = true
            return pair
          })
        },
      })

    return Effect.gen(function* () {
      for (const mode of [
        "promoted_combined_first",
        "promoted_preview_first",
        "default_combined_first",
        "promoted_both_edited",
      ] as const) {
        const combineHook = combineWithEditedPreviewRow(mode)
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
              yield* appendMessages(id, [
                { role: "user", content: "source preview row", attachments: [ref] },
                { role: "user", content: "source stored a", attachments: [ref] },
                { role: "user", content: "source stored b", attachments: [ref] },
              ])
              yield* sendMessage(id, "inspect", { retries: 0 })
            }).pipe(
              Effect.provide(
                makeLayer({
                  provider: primary,
                  model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                  models,
                  hooks: [prepareRowsHook, prependDefaultPreviewHook, combineHook],
                  prompt: {
                    hooks: [prepareRowsHook.id, prependDefaultPreviewHook.id, combineHook.id],
                    includeChat: true,
                  },
                }),
              ),
            )
            return { blind: primary.requests[0], vision: vision.requests[0] }
          })

        const solo = yield* runCase(false, false)
        const paired = yield* runCase(true, true)
        expect.assert(solo.blind && paired.blind && paired.vision)
        expect(paired.blind.messages).toEqual(solo.blind.messages)
        expect(countRequestImages(paired.blind.messages)).toBe(2)
        const serializedBlind = JSON.stringify(paired.blind.messages)
        expect(serializedBlind).toContain("https://example.com/hook-added.png")
        expect(serializedBlind.split(png.data)).toHaveLength(2)
        expect(serializedBlind).not.toContain('"detail":"low"')
        expect(serializedBlind.includes('"detail":"high"')).toBe(mode !== "default_combined_first")
        expect(countRequestImages(paired.vision.messages)).toBe(5)
        expect(JSON.stringify(paired.vision.messages)).toContain('"detail":"low"')
      }
    })
  })

  it.effect(
    "preserves the second row preview reservation when the same stored object is reused across two returned rows",
    () => {
      const prepareRowsHook = defineHook({
        id: "r17_prepare_three_shared_dup_ref",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "source preview row")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [
                        { type: "text" as const, text: "shared caption" },
                        ...images.map((part) =>
                          Predicate.isObject(part) ? { ...part, detail: "low" as const } : part,
                        ),
                      ],
              }
            }
            if (hasUserText(row, "source stored a") || hasUserText(row, "source stored b")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [{ type: "text" as const, text: "shared caption" }, ...images],
              }
            }
            return row
          }),
      })
      const prependDefaultPreviewHook = defineHook({
        id: "r17_prepend_default_preview_dup_ref",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          let prepended = false
          return rows.map((row) => {
            if (prepended || !hasUserText(row, "shared caption")) {
              return row
            }
            prepended = true
            const preview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
            if (!Array.isArray(row.content)) {
              return { ...row, content: [{ type: "text" as const, text: "shared caption" }, preview] }
            }
            const [first, ...rest] = row.content
            return { ...row, content: first === undefined ? [preview] : [first, preview, ...rest] }
          })
        },
      })
      const combineWithDuplicateRef = (
        mode:
          | "default_combined_first"
          | "default_preview_first"
          | "promoted_combined_first"
          | "promoted_preview_first"
          | "promoted_edited_caption",
      ) =>
        defineHook({
          id: `r17_combine_dup_ref_${mode}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            const sharedRows = rows.filter((row) => hasUserText(row, "shared caption"))
            const [previewSourceRow, storedSourceA, storedSourceB] = sharedRows
            const storedParts = [storedSourceA, storedSourceB].flatMap((row) =>
              row !== undefined && Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : [],
            )
            const sourceParts =
              previewSourceRow !== undefined && Array.isArray(previewSourceRow.content) ? previewSourceRow.content : []
            const defaultPreviewPart = sourceParts.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === undefined,
            )
            const lowStoredPart = sourceParts.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "low",
            )
            const basePreview = Predicate.isObject(defaultPreviewPart) ? structuredClone(defaultPreviewPart) : undefined
            const promoted = mode.startsWith("promoted_")
            const clonedPreview =
              basePreview !== undefined && promoted ? { ...basePreview, detail: "high" as const } : basePreview
            const previewCaption = mode === "promoted_edited_caption" ? "edited preview caption" : "shared caption"
            const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
            const reusedOnlyRow = {
              role: "user" as const,
              content:
                lowStoredPart === undefined
                  ? "reused only"
                  : [{ type: "text" as const, text: "reused only" }, lowStoredPart],
            }
            const previewRow = {
              role: "user" as const,
              content: [
                { type: "text" as const, text: previewCaption },
                ...(clonedPreview === undefined ? [] : [clonedPreview]),
                ...(lowStoredPart === undefined ? [] : [lowStoredPart]),
                urlPart,
              ],
            }
            const combinedRow = structuredClone({
              role: "user" as const,
              content:
                storedParts.length === 0
                  ? "shared caption"
                  : [{ type: "text" as const, text: "shared caption" }, ...storedParts],
            })
            const previewFirst = mode === "default_preview_first" || mode === "promoted_preview_first"
            const orderedPair = previewFirst ? [previewRow, combinedRow] : [combinedRow, previewRow]
            const replacement = [reusedOnlyRow, ...orderedPair]
            let inserted = false
            return rows.flatMap((row) => {
              if (!hasUserText(row, "shared caption")) {
                return [row]
              }
              if (inserted) {
                return []
              }
              inserted = true
              return replacement
            })
          },
        })

      return Effect.gen(function* () {
        for (const mode of [
          "default_combined_first",
          "default_preview_first",
          "promoted_combined_first",
          "promoted_preview_first",
          "promoted_edited_caption",
        ] as const) {
          const combineHook = combineWithDuplicateRef(mode)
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
                yield* appendMessages(id, [
                  { role: "user", content: "source preview row", attachments: [ref] },
                  { role: "user", content: "source stored a", attachments: [ref] },
                  { role: "user", content: "source stored b", attachments: [ref] },
                ])
                yield* sendMessage(id, "inspect", { retries: 0 })
              }).pipe(
                Effect.provide(
                  makeLayer({
                    provider: primary,
                    model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                    models,
                    hooks: [prepareRowsHook, prependDefaultPreviewHook, combineHook],
                    prompt: {
                      hooks: [prepareRowsHook.id, prependDefaultPreviewHook.id, combineHook.id],
                      includeChat: true,
                    },
                  }),
                ),
              )
              return { blind: primary.requests[0], vision: vision.requests[0] }
            })

          const solo = yield* runCase(false, false)
          const paired = yield* runCase(true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          expect(countRequestImages(paired.blind.messages)).toBe(2)
          const serializedBlind = JSON.stringify(paired.blind.messages)
          expect(serializedBlind).toContain("https://example.com/hook-added.png")
          expect(serializedBlind.split(png.data)).toHaveLength(2)
          expect(serializedBlind).not.toContain('"detail":"low"')
          expect(serializedBlind.includes('"detail":"high"')).toBe(mode.startsWith("promoted_"))
          expect(countRequestImages(paired.vision.messages)).toBe(6)
          expect(JSON.stringify(paired.vision.messages).split('"detail":"low"')).toHaveLength(3)
        }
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
    "defers exact context preview reservation while an exact stored part still matches a split row across ordering and caption modes",
    () => {
      const prepareRowsHook = defineHook({
        id: "r18_prepare_split_rows_finding1",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "source preview row")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              const [firstImage, secondImage] = images
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [
                        { type: "text" as const, text: "shared caption" },
                        ...(Predicate.isObject(firstImage) ? [{ ...firstImage, detail: "low" as const }] : []),
                        ...(Predicate.isObject(secondImage) ? [{ ...secondImage, detail: "auto" as const }] : []),
                      ],
              }
            }
            if (hasUserText(row, "source stored a") || hasUserText(row, "source stored b")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [{ type: "text" as const, text: "shared caption" }, ...images],
              }
            }
            return row
          }),
      })
      const prependDefaultPreviewHook = defineHook({
        id: "r18_prepend_default_preview_finding1",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          let prepended = false
          return rows.map((row) => {
            if (prepended || !hasUserText(row, "shared caption")) {
              return row
            }
            prepended = true
            const preview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
            if (!Array.isArray(row.content)) {
              return { ...row, content: [{ type: "text" as const, text: "shared caption" }, preview] }
            }
            const [first, ...rest] = row.content
            return { ...row, content: first === undefined ? [preview] : [first, preview, ...rest] }
          })
        },
      })
      const splitAutoAndLow = (
        mode:
          | "same_caption_combined_first"
          | "same_caption_preview_first"
          | "edited_preview_combined_first"
          | "edited_preview_preview_first"
          | "same_caption_promoted_c_combined_first",
      ) =>
        defineHook({
          id: `r18_split_auto_and_low_${mode}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            const sharedRows = rows.filter((row) => hasUserText(row, "shared caption"))
            const [previewSourceRow, storedSourceA, storedSourceB] = sharedRows
            const storedFromB =
              storedSourceA !== undefined && Array.isArray(storedSourceA.content)
                ? storedSourceA.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
            const storedFromC =
              storedSourceB !== undefined && Array.isArray(storedSourceB.content)
                ? storedSourceB.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
            const promotedFromC =
              mode === "same_caption_promoted_c_combined_first"
                ? storedFromC.map((part) => (Predicate.isObject(part) ? { ...part, detail: "high" as const } : part))
                : storedFromC
            const sourceParts =
              previewSourceRow !== undefined && Array.isArray(previewSourceRow.content) ? previewSourceRow.content : []
            const defaultPreviewPart = sourceParts.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === undefined,
            )
            const lowStoredPart = sourceParts.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "low",
            )
            const autoStoredPart = sourceParts.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "auto",
            )
            const basePreview = Predicate.isObject(defaultPreviewPart) ? structuredClone(defaultPreviewPart) : undefined
            const promotedPreview = basePreview === undefined ? undefined : { ...basePreview, detail: "high" as const }
            const previewCaption =
              mode === "edited_preview_combined_first" || mode === "edited_preview_preview_first"
                ? "edited preview caption"
                : "shared caption"
            const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
            const previewRow = {
              role: "user" as const,
              content: [
                { type: "text" as const, text: previewCaption },
                ...(promotedPreview === undefined ? [] : [promotedPreview]),
                ...(lowStoredPart === undefined ? [] : [lowStoredPart]),
                urlPart,
              ],
            }
            const clonedAuto = Predicate.isObject(autoStoredPart) ? [structuredClone(autoStoredPart)] : []
            const combinedStoredParts = [...clonedAuto, ...storedFromB, ...promotedFromC]
            const combinedRow = structuredClone({
              role: "user" as const,
              content:
                combinedStoredParts.length === 0
                  ? "shared caption"
                  : [{ type: "text" as const, text: "shared caption" }, ...combinedStoredParts],
            })
            const previewFirst = mode === "same_caption_preview_first" || mode === "edited_preview_preview_first"
            const pair = previewFirst ? [previewRow, combinedRow] : [combinedRow, previewRow]
            let inserted = false
            return rows.flatMap((row) => {
              if (!hasUserText(row, "shared caption")) {
                return [row]
              }
              if (inserted) {
                return []
              }
              inserted = true
              return pair
            })
          },
        })

      return Effect.gen(function* () {
        for (const mode of [
          "same_caption_combined_first",
          "same_caption_preview_first",
          "edited_preview_combined_first",
          "edited_preview_preview_first",
          "same_caption_promoted_c_combined_first",
        ] as const) {
          const combineHook = splitAutoAndLow(mode)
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
                yield* appendMessages(id, [
                  { role: "user", content: "source preview row", attachments: [ref, ref] },
                  { role: "user", content: "source stored a", attachments: [ref] },
                  { role: "user", content: "source stored b", attachments: [ref] },
                ])
                yield* sendMessage(id, "inspect", { retries: 0 })
              }).pipe(
                Effect.provide(
                  makeLayer({
                    provider: primary,
                    model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                    models,
                    hooks: [prepareRowsHook, prependDefaultPreviewHook, combineHook],
                    prompt: {
                      hooks: [prepareRowsHook.id, prependDefaultPreviewHook.id, combineHook.id],
                      includeChat: true,
                    },
                  }),
                ),
              )
              return { blind: primary.requests[0], vision: vision.requests[0] }
            })

          const solo = yield* runCase(false, false)
          const paired = yield* runCase(true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          expect(countRequestImages(paired.blind.messages)).toBe(2)
          const serializedBlind = JSON.stringify(paired.blind.messages)
          expect(serializedBlind).toContain("https://example.com/hook-added.png")
          expect(serializedBlind).toContain('"detail":"high"')
          expect(serializedBlind).not.toContain('"detail":"low"')
          expect(serializedBlind).not.toContain('"detail":"auto"')
          expect(countRequestImages(paired.vision.messages)).toBe(6)
        }
      })
    },
  )

  it.effect(
    "retries identity preview reservation after global exact matching accounts for split auto stored parts across caption edits",
    () => {
      const prepareRowsHook = defineHook({
        id: "r18_prepare_split_rows_finding2",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "source preview row")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              const [firstImage, secondImage] = images
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [
                        { type: "text" as const, text: "shared caption" },
                        ...(Predicate.isObject(firstImage) ? [{ ...firstImage, detail: "low" as const }] : []),
                        ...(Predicate.isObject(secondImage) ? [{ ...secondImage, detail: "auto" as const }] : []),
                      ],
              }
            }
            if (hasUserText(row, "source stored a") || hasUserText(row, "source stored b")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [{ type: "text" as const, text: "shared caption" }, ...images],
              }
            }
            return row
          }),
      })
      const prependDefaultPreviewHook = defineHook({
        id: "r18_prepend_default_preview_finding2",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          let prepended = false
          return rows.map((row) => {
            if (prepended || !hasUserText(row, "shared caption")) {
              return row
            }
            prepended = true
            const preview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
            if (!Array.isArray(row.content)) {
              return { ...row, content: [{ type: "text" as const, text: "shared caption" }, preview] }
            }
            const [first, ...rest] = row.content
            return { ...row, content: first === undefined ? [preview] : [first, preview, ...rest] }
          })
        },
      })
      const splitEditedWithPromotedC = (
        mode:
          | "both_edited_no_dup"
          | "both_edited_with_dup"
          | "combined_edited_shared_preview_no_dup"
          | "both_edited_combined_first_with_dup",
      ) =>
        defineHook({
          id: `r18_split_edited_finding2_${mode}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            const sharedRows = rows.filter((row) => hasUserText(row, "shared caption"))
            const [previewSourceRow, storedSourceA, storedSourceB] = sharedRows
            const storedFromB =
              storedSourceA !== undefined && Array.isArray(storedSourceA.content)
                ? storedSourceA.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
            const promotedFromC =
              storedSourceB !== undefined && Array.isArray(storedSourceB.content)
                ? storedSourceB.content
                    .filter((part) => Predicate.isObject(part) && part.type === "image")
                    .map((part) => (Predicate.isObject(part) ? { ...part, detail: "high" as const } : part))
                : []
            const sourceParts =
              previewSourceRow !== undefined && Array.isArray(previewSourceRow.content) ? previewSourceRow.content : []
            const defaultPreviewPart = sourceParts.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === undefined,
            )
            const lowStoredPart = sourceParts.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "low",
            )
            const autoStoredPart = sourceParts.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "auto",
            )
            const basePreview = Predicate.isObject(defaultPreviewPart) ? structuredClone(defaultPreviewPart) : undefined
            const promotedPreview = basePreview === undefined ? undefined : { ...basePreview, detail: "high" as const }
            const previewCaption =
              mode === "combined_edited_shared_preview_no_dup" ? "shared caption" : "edited preview caption"
            const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
            const withDup = mode === "both_edited_with_dup" || mode === "both_edited_combined_first_with_dup"
            const reusedOnlyRow = {
              role: "user" as const,
              content:
                lowStoredPart === undefined
                  ? "reused only"
                  : [{ type: "text" as const, text: "reused only" }, lowStoredPart],
            }
            const previewRow = {
              role: "user" as const,
              content: [
                { type: "text" as const, text: previewCaption },
                ...(promotedPreview === undefined ? [] : [promotedPreview]),
                ...(lowStoredPart === undefined ? [] : [lowStoredPart]),
                urlPart,
              ],
            }
            const clonedAuto = Predicate.isObject(autoStoredPart) ? [structuredClone(autoStoredPart)] : []
            const combinedStoredParts = [...clonedAuto, ...storedFromB, ...promotedFromC]
            const combinedRow = structuredClone({
              role: "user" as const,
              content:
                combinedStoredParts.length === 0
                  ? "edited combined caption"
                  : [{ type: "text" as const, text: "edited combined caption" }, ...combinedStoredParts],
            })
            const orderedPair =
              mode === "both_edited_combined_first_with_dup" ? [combinedRow, previewRow] : [previewRow, combinedRow]
            const replacement = withDup ? [reusedOnlyRow, ...orderedPair] : orderedPair
            let inserted = false
            return rows.flatMap((row) => {
              if (!hasUserText(row, "shared caption")) {
                return [row]
              }
              if (inserted) {
                return []
              }
              inserted = true
              return replacement
            })
          },
        })

      return Effect.gen(function* () {
        for (const mode of [
          "both_edited_no_dup",
          "both_edited_with_dup",
          "combined_edited_shared_preview_no_dup",
          "both_edited_combined_first_with_dup",
        ] as const) {
          const combineHook = splitEditedWithPromotedC(mode)
          const withDup = mode === "both_edited_with_dup" || mode === "both_edited_combined_first_with_dup"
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
                yield* appendMessages(id, [
                  { role: "user", content: "source preview row", attachments: [ref, ref] },
                  { role: "user", content: "source stored a", attachments: [ref] },
                  { role: "user", content: "source stored b", attachments: [ref] },
                ])
                yield* sendMessage(id, "inspect", { retries: 0 })
              }).pipe(
                Effect.provide(
                  makeLayer({
                    provider: primary,
                    model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                    models,
                    hooks: [prepareRowsHook, prependDefaultPreviewHook, combineHook],
                    prompt: {
                      hooks: [prepareRowsHook.id, prependDefaultPreviewHook.id, combineHook.id],
                      includeChat: true,
                    },
                  }),
                ),
              )
              return { blind: primary.requests[0], vision: vision.requests[0] }
            })

          const solo = yield* runCase(false, false)
          const paired = yield* runCase(true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          expect(countRequestImages(paired.blind.messages)).toBe(2)
          const serializedBlind = JSON.stringify(paired.blind.messages)
          expect(serializedBlind).toContain("https://example.com/hook-added.png")
          expect(serializedBlind).toContain('"detail":"high"')
          expect(serializedBlind).not.toContain('"detail":"low"')
          expect(serializedBlind).not.toContain('"detail":"auto"')
          expect(serializedBlind.split(png.data)).toHaveLength(2)
          expect(countRequestImages(paired.vision.messages)).toBe(withDup ? 7 : 6)
        }
      })
    },
  )

  it.effect(
    "reserves an exact preview before a payload match when a combined cloned row promotes another stored image in both part orders",
    () => {
      const prepareRowsHook = defineHook({
        id: "r19_prepare_split_promoted_rows",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "source a")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [
                        { type: "text" as const, text: "shared caption" },
                        ...images.map((part) =>
                          Predicate.isObject(part) ? { ...part, detail: "low" as const } : part,
                        ),
                      ],
              }
            }
            if (hasUserText(row, "source b")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [{ type: "text" as const, text: "shared caption" }, ...images],
              }
            }
            return row
          }),
      })
      const prependDefaultPreviewHook = defineHook({
        id: "r19_prepend_default_preview_cloned",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          let prepended = false
          return rows.map((row) => {
            if (prepended || !hasUserText(row, "shared caption")) {
              return row
            }
            prepended = true
            const preview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
            if (!Array.isArray(row.content)) {
              return { ...row, content: [{ type: "text" as const, text: "shared caption" }, preview] }
            }
            const [first, ...rest] = row.content
            return { ...row, content: first === undefined ? [preview] : [first, preview, ...rest] }
          })
        },
      })
      const combineClonedParts = (order: "preview_before_promoted" | "promoted_before_preview") =>
        defineHook({
          id: `r19_combine_cloned_${order}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            const sharedRows = rows.filter((row) => hasUserText(row, "shared caption"))
            const [rowA, rowB] = sharedRows
            const partsA = rowA !== undefined && Array.isArray(rowA.content) ? rowA.content : []
            const defaultPreviewPart = partsA.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === undefined,
            )
            const lowStoredPart = partsA.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "low",
            )
            const promotedFromB =
              rowB !== undefined && Array.isArray(rowB.content)
                ? rowB.content
                    .filter((part) => Predicate.isObject(part) && part.type === "image")
                    .map((part) => (Predicate.isObject(part) ? { ...part, detail: "high" as const } : part))
                : []
            const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
            const previewAndLow = [
              ...(defaultPreviewPart === undefined ? [] : [defaultPreviewPart]),
              ...(lowStoredPart === undefined ? [] : [lowStoredPart]),
            ]
            const orderedImages =
              order === "promoted_before_preview"
                ? [...promotedFromB, ...previewAndLow]
                : [...previewAndLow, ...promotedFromB]
            const combinedRow = structuredClone({
              role: "user" as const,
              content: [{ type: "text" as const, text: "shared caption" }, ...orderedImages, urlPart],
            })
            let inserted = false
            return rows.flatMap((row) => {
              if (!hasUserText(row, "shared caption")) {
                return [row]
              }
              if (inserted) {
                return []
              }
              inserted = true
              return [combinedRow]
            })
          },
        })

      return Effect.gen(function* () {
        for (const order of ["preview_before_promoted", "promoted_before_preview"] as const) {
          const combineHook = combineClonedParts(order)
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
                yield* appendMessages(id, [
                  { role: "user", content: "source a", attachments: [ref] },
                  { role: "user", content: "source b", attachments: [ref] },
                ])
                yield* sendMessage(id, "inspect", { retries: 0 })
              }).pipe(
                Effect.provide(
                  makeLayer({
                    provider: primary,
                    model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                    models,
                    hooks: [prepareRowsHook, prependDefaultPreviewHook, combineHook],
                    prompt: {
                      hooks: [prepareRowsHook.id, prependDefaultPreviewHook.id, combineHook.id],
                      includeChat: true,
                    },
                  }),
                ),
              )
              return { blind: primary.requests[0], vision: vision.requests[0] }
            })

          const solo = yield* runCase(false, false)
          const paired = yield* runCase(true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          expect(countRequestImages(paired.blind.messages)).toBe(2)
          const serializedBlind = JSON.stringify(paired.blind.messages)
          expect(serializedBlind).toContain("https://example.com/hook-added.png")
          expect(serializedBlind).not.toContain('"detail":"high"')
          expect(serializedBlind).not.toContain('"detail":"low"')
          expect(serializedBlind.split(png.data)).toHaveLength(2)
          expect(countRequestImages(paired.vision.messages)).toBe(4)
        }
      })
    },
  )

  it.effect(
    "matches split auto parts globally even when an unrelated unchanged row shares the combined row's edited caption",
    () => {
      const prepareRowsHook = defineHook({
        id: "r19_prepare_unrelated_edited_caption",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "source unrelated")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content:
                  images.length === 0
                    ? "edited combined caption"
                    : [{ type: "text" as const, text: "edited combined caption" }, ...images],
              }
            }
            if (hasUserText(row, "source preview row")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              const [firstImage, secondImage] = images
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [
                        { type: "text" as const, text: "shared caption" },
                        ...(Predicate.isObject(firstImage) ? [{ ...firstImage, detail: "low" as const }] : []),
                        ...(Predicate.isObject(secondImage) ? [{ ...secondImage, detail: "auto" as const }] : []),
                      ],
              }
            }
            if (hasUserText(row, "source stored a") || hasUserText(row, "source stored b")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content:
                  images.length === 0
                    ? "shared caption"
                    : [{ type: "text" as const, text: "shared caption" }, ...images],
              }
            }
            return row
          }),
      })
      const prependDefaultPreviewHook = defineHook({
        id: "r19_prepend_default_preview_unrelated",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          let prepended = false
          return rows.map((row) => {
            if (prepended || !hasUserText(row, "shared caption")) {
              return row
            }
            prepended = true
            const preview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
            if (!Array.isArray(row.content)) {
              return { ...row, content: [{ type: "text" as const, text: "shared caption" }, preview] }
            }
            const [first, ...rest] = row.content
            return { ...row, content: first === undefined ? [preview] : [first, preview, ...rest] }
          })
        },
      })
      const combineWithUnrelatedMatch = (
        mode:
          | "preview_first_default_c"
          | "combined_first_default_c"
          | "preview_first_promoted_c"
          | "combined_first_promoted_c",
      ) =>
        defineHook({
          id: `r19_combine_unrelated_${mode}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            const sharedRows = rows.filter((row) => hasUserText(row, "shared caption"))
            const [previewSourceRow, storedSourceA, storedSourceB] = sharedRows
            const storedFromB =
              storedSourceA !== undefined && Array.isArray(storedSourceA.content)
                ? storedSourceA.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
            const storedFromC =
              storedSourceB !== undefined && Array.isArray(storedSourceB.content)
                ? storedSourceB.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
            const promotedC = mode === "preview_first_promoted_c" || mode === "combined_first_promoted_c"
            const partsFromC = promotedC
              ? storedFromC.map((part) => (Predicate.isObject(part) ? { ...part, detail: "high" as const } : part))
              : storedFromC
            const sourceParts =
              previewSourceRow !== undefined && Array.isArray(previewSourceRow.content) ? previewSourceRow.content : []
            const defaultPreviewPart = sourceParts.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === undefined,
            )
            const lowStoredPart = sourceParts.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "low",
            )
            const autoStoredPart = sourceParts.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "auto",
            )
            const basePreview = Predicate.isObject(defaultPreviewPart) ? structuredClone(defaultPreviewPart) : undefined
            const promotedPreview = basePreview === undefined ? undefined : { ...basePreview, detail: "high" as const }
            const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
            const previewRow = {
              role: "user" as const,
              content: [
                { type: "text" as const, text: "edited preview caption" },
                ...(promotedPreview === undefined ? [] : [promotedPreview]),
                ...(lowStoredPart === undefined ? [] : [lowStoredPart]),
                urlPart,
              ],
            }
            const clonedAuto = Predicate.isObject(autoStoredPart) ? [structuredClone(autoStoredPart)] : []
            const combinedStoredParts = [...clonedAuto, ...storedFromB, ...partsFromC]
            const combinedRow = structuredClone({
              role: "user" as const,
              content:
                combinedStoredParts.length === 0
                  ? "edited combined caption"
                  : [{ type: "text" as const, text: "edited combined caption" }, ...combinedStoredParts],
            })
            const previewFirst = mode === "preview_first_default_c" || mode === "preview_first_promoted_c"
            const pair = previewFirst ? [previewRow, combinedRow] : [combinedRow, previewRow]
            let inserted = false
            return rows.flatMap((row) => {
              if (!hasUserText(row, "shared caption")) {
                return [row]
              }
              if (inserted) {
                return []
              }
              inserted = true
              return pair
            })
          },
        })

      return Effect.gen(function* () {
        for (const mode of [
          "preview_first_default_c",
          "combined_first_default_c",
          "preview_first_promoted_c",
          "combined_first_promoted_c",
        ] as const) {
          const combineHook = combineWithUnrelatedMatch(mode)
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
                yield* appendMessages(id, [
                  { role: "user", content: "source unrelated", attachments: [ref] },
                  { role: "user", content: "source preview row", attachments: [ref, ref] },
                  { role: "user", content: "source stored a", attachments: [ref] },
                  { role: "user", content: "source stored b", attachments: [ref] },
                ])
                yield* sendMessage(id, "inspect", { retries: 0 })
              }).pipe(
                Effect.provide(
                  makeLayer({
                    provider: primary,
                    model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                    models,
                    hooks: [prepareRowsHook, prependDefaultPreviewHook, combineHook],
                    prompt: {
                      hooks: [prepareRowsHook.id, prependDefaultPreviewHook.id, combineHook.id],
                      includeChat: true,
                    },
                  }),
                ),
              )
              return { blind: primary.requests[0], vision: vision.requests[0] }
            })

          const solo = yield* runCase(false, false)
          const paired = yield* runCase(true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          expect(countRequestImages(paired.blind.messages)).toBe(2)
          const serializedBlind = JSON.stringify(paired.blind.messages)
          expect(serializedBlind).toContain("https://example.com/hook-added.png")
          expect(serializedBlind).toContain('"detail":"high"')
          expect(serializedBlind).not.toContain('"detail":"low"')
          expect(serializedBlind).not.toContain('"detail":"auto"')
          expect(serializedBlind.split(png.data)).toHaveLength(2)
          expect(countRequestImages(paired.vision.messages)).toBe(7)
        }
      })
    },
  )

  it.effect(
    "matches a moved split auto attachment in another row that also holds its own promoted stored image across row and part orders",
    () => {
      const prepareRowsHook = defineHook({
        id: "r20_prepare_two_row_split",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "source a")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              const [firstImage, secondImage] = images
              return {
                ...row,
                content:
                  images.length === 0
                    ? "caption a"
                    : [
                        { type: "text" as const, text: "caption a" },
                        ...(Predicate.isObject(firstImage) ? [{ ...firstImage, detail: "low" as const }] : []),
                        ...(Predicate.isObject(secondImage) ? [{ ...secondImage, detail: "auto" as const }] : []),
                      ],
              }
            }
            if (hasUserText(row, "source b")) {
              const images = Array.isArray(row.content)
                ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
                : []
              return {
                ...row,
                content: images.length === 0 ? "caption b" : [{ type: "text" as const, text: "caption b" }, ...images],
              }
            }
            return row
          }),
      })
      const prependDefaultPreviewHook = defineHook({
        id: "r20_prepend_default_preview",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (!hasUserText(row, "caption a")) {
              return row
            }
            const preview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
            if (!Array.isArray(row.content)) {
              return { ...row, content: [{ type: "text" as const, text: "caption a" }, preview] }
            }
            const [first, ...rest] = row.content
            return { ...row, content: first === undefined ? [preview] : [first, preview, ...rest] }
          }),
      })
      const combineCrossRow = (
        mode:
          | "a_first_auto_first"
          | "a_first_high_first"
          | "b_first_auto_first"
          | "b_first_high_first"
          | "b_first_auto_first_edited_a",
      ) =>
        defineHook({
          id: `r20_combine_${mode}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            const rowA = rows.find((row) => hasUserText(row, "caption a"))
            const rowB = rows.find((row) => hasUserText(row, "caption b"))
            const partsA = rowA !== undefined && Array.isArray(rowA.content) ? rowA.content : []
            const defaultPreviewPart = partsA.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === undefined,
            )
            const lowStoredPart = partsA.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "low",
            )
            const autoStoredPart = partsA.find(
              (part) => Predicate.isObject(part) && part.type === "image" && part.detail === "auto",
            )
            const promotedFromB =
              rowB !== undefined && Array.isArray(rowB.content)
                ? rowB.content
                    .filter((part) => Predicate.isObject(part) && part.type === "image")
                    .map((part) => (Predicate.isObject(part) ? { ...part, detail: "high" as const } : part))
                : []
            const basePreview = Predicate.isObject(defaultPreviewPart) ? structuredClone(defaultPreviewPart) : undefined
            const promotedPreview = basePreview === undefined ? undefined : { ...basePreview, detail: "high" as const }
            const captionA = mode === "b_first_auto_first_edited_a" ? "edited a" : "caption a"
            const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
            const rowAOut = {
              role: "user" as const,
              content: [
                { type: "text" as const, text: captionA },
                ...(promotedPreview === undefined ? [] : [promotedPreview]),
                ...(lowStoredPart === undefined ? [] : [lowStoredPart]),
                urlPart,
              ],
            }
            const clonedAuto = Predicate.isObject(autoStoredPart) ? [structuredClone(autoStoredPart)] : []
            const highFirst = mode === "a_first_high_first" || mode === "b_first_high_first"
            const bImages = highFirst ? [...promotedFromB, ...clonedAuto] : [...clonedAuto, ...promotedFromB]
            const rowBOut = structuredClone({
              role: "user" as const,
              content: bImages.length === 0 ? "caption b" : [{ type: "text" as const, text: "caption b" }, ...bImages],
            })
            const aFirst = mode === "a_first_auto_first" || mode === "a_first_high_first"
            const pair = aFirst ? [rowAOut, rowBOut] : [rowBOut, rowAOut]
            let inserted = false
            return rows.flatMap((row) => {
              if (!hasUserText(row, "caption a") && !hasUserText(row, "caption b")) {
                return [row]
              }
              if (inserted) {
                return []
              }
              inserted = true
              return pair
            })
          },
        })

      return Effect.gen(function* () {
        for (const mode of [
          "a_first_auto_first",
          "a_first_high_first",
          "b_first_auto_first",
          "b_first_high_first",
          "b_first_auto_first_edited_a",
        ] as const) {
          const combineHook = combineCrossRow(mode)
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
                yield* appendMessages(id, [
                  { role: "user", content: "source a", attachments: [ref, ref] },
                  { role: "user", content: "source b", attachments: [ref] },
                ])
                yield* sendMessage(id, "inspect", { retries: 0 })
              }).pipe(
                Effect.provide(
                  makeLayer({
                    provider: primary,
                    model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                    models,
                    hooks: [prepareRowsHook, prependDefaultPreviewHook, combineHook],
                    prompt: {
                      hooks: [prepareRowsHook.id, prependDefaultPreviewHook.id, combineHook.id],
                      includeChat: true,
                    },
                  }),
                ),
              )
              return { blind: primary.requests[0], vision: vision.requests[0] }
            })

          const solo = yield* runCase(false, false)
          const paired = yield* runCase(true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          expect(countRequestImages(paired.blind.messages)).toBe(2)
          const serializedBlind = JSON.stringify(paired.blind.messages)
          expect(serializedBlind).toContain("https://example.com/hook-added.png")
          expect(serializedBlind).toContain('"detail":"high"')
          expect(serializedBlind).not.toContain('"detail":"low"')
          expect(serializedBlind).not.toContain('"detail":"auto"')
          expect(countRequestImages(paired.vision.messages)).toBe(5)
        }
      })
    },
  )

  const runTwoRowMutatedPreviewCase = (
    hooks: Parameters<typeof makeLayer>[0]["hooks"],
    withFallback: boolean,
    blindFails: boolean,
  ) =>
    Effect.gen(function* () {
      const primary = new ScriptedProvider([blindFails ? { reject: new ProviderError("blind", "auth_error") } : winner])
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
        yield* appendMessages(id, [
          { role: "user", content: "source a", attachments: [ref, ref] },
          { role: "user", content: "source b", attachments: [ref] },
        ])
        yield* sendMessage(id, "inspect", { retries: 0 })
      }).pipe(
        Effect.provide(
          makeLayer({
            provider: primary,
            model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
            models,
            hooks,
            prompt: { hooks: hooks?.map((hook) => hook.id) ?? [], includeChat: true },
          }),
        ),
      )
      return { blind: primary.requests[0], vision: vision.requests[0] }
    })

  const buildSplitSourceRows = (rows: readonly LLMMessage[]): LLMMessage[] =>
    rows.map((row) => {
      const images = Array.isArray(row.content)
        ? row.content.filter((part) => Predicate.isObject(part) && part.type === "image")
        : []
      if (hasUserText(row, "source a")) {
        const [firstImage, secondImage] = images
        return {
          ...row,
          content:
            images.length === 0
              ? "caption a"
              : [
                  { type: "text" as const, text: "caption a" },
                  ...(Predicate.isObject(firstImage) ? [{ ...firstImage, detail: "low" as const }] : []),
                  ...(Predicate.isObject(secondImage) ? [{ ...secondImage, detail: "auto" as const }] : []),
                ],
        }
      }
      if (hasUserText(row, "source b")) {
        return {
          ...row,
          content: images.length === 0 ? "caption b" : [{ type: "text" as const, text: "caption b" }, ...images],
        }
      }
      return row
    })

  const prependImagePart = (
    content: LLMMessage["content"],
    fallbackText: string,
    imagePart: Record<string, unknown>,
  ): unknown[] => {
    if (!Array.isArray(content)) {
      return [{ type: "text" as const, text: fallbackText }, imagePart]
    }
    const [first, ...rest] = content
    return first === undefined ? [imagePart] : [first, imagePart, ...rest]
  }

  const appendImagePart = (
    content: LLMMessage["content"],
    fallbackText: string,
    imagePart: Record<string, unknown>,
  ): unknown[] => {
    const existing = Array.isArray(content) ? content : [{ type: "text" as const, text: fallbackText }]
    return [...existing, imagePart]
  }

  const findRowImages = (row: LLMMessage | undefined): Record<string, unknown>[] =>
    row !== undefined && Array.isArray(row.content)
      ? row.content.filter((part): part is Record<string, unknown> => Predicate.isObject(part) && part.type === "image")
      : []

  const replaceCaptionPair = (rows: readonly LLMMessage[], pair: readonly LLMMessage[]): LLMMessage[] => {
    let inserted = false
    return rows.flatMap((row) => {
      if (!hasUserText(row, "caption a") && !hasUserText(row, "caption b")) {
        return [row]
      }
      if (inserted) {
        return []
      }
      inserted = true
      return [...pair]
    })
  }

  it.effect(
    "preserves row B's mutated auto preview ahead of a moved split auto attachment and promoted stored image",
    () => {
      const prepareRowsHook = defineHook({
        id: "r21_prepare_two_row_split",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => buildSplitSourceRows(rows),
      })
      const addPreviewsHook = defineHook({
        id: "r21_add_previews",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "caption a")) {
              const preview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
              return { ...row, content: prependImagePart(row.content, "caption a", preview) }
            }
            if (hasUserText(row, "caption b")) {
              const preview = {
                type: "image" as const,
                mediaType: png.mimeType,
                data: png.data,
                detail: "low" as const,
              }
              return { ...row, content: prependImagePart(row.content, "caption b", preview) }
            }
            return row
          }),
      })
      const modes = [
        { id: "b_first_auto_auto_high_edited_a", aFirst: false, bOrder: "auto_auto_high", captionA: "edited a" },
        { id: "a_first_auto_auto_high_edited_a", aFirst: true, bOrder: "auto_auto_high", captionA: "edited a" },
        { id: "b_first_auto_auto_high_kept_a", aFirst: false, bOrder: "auto_auto_high", captionA: "caption a" },
        { id: "b_first_auto_high_auto_edited_a", aFirst: false, bOrder: "auto_high_auto", captionA: "edited a" },
        { id: "a_first_auto_high_auto_edited_a", aFirst: true, bOrder: "auto_high_auto", captionA: "edited a" },
        { id: "b_first_high_auto_auto_edited_a", aFirst: false, bOrder: "high_auto_auto", captionA: "edited a" },
        { id: "a_first_high_auto_auto_edited_a", aFirst: true, bOrder: "high_auto_auto", captionA: "edited a" },
        { id: "b_first_high_auto_auto_kept_a", aFirst: false, bOrder: "high_auto_auto", captionA: "caption a" },
      ] as const
      const makeCombineHook = (mode: (typeof modes)[number]) =>
        defineHook({
          id: `r21_combine_${mode.id}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            const partsA = findRowImages(rows.find((row) => hasUserText(row, "caption a")))
            const partsB = findRowImages(rows.find((row) => hasUserText(row, "caption b")))
            const defaultPreviewA = partsA.find((part) => part.detail === undefined)
            const lowStoredA = partsA.find((part) => part.detail === "low")
            const autoStoredA = partsA.find((part) => part.detail === "auto")
            const lowPreviewB = partsB.find((part) => part.detail === "low")
            const defaultStoredB = partsB.find((part) => part.detail === undefined)
            const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
            const rowAOut: LLMMessage = {
              role: "user",
              content: [
                { type: "text", text: mode.captionA },
                ...(defaultPreviewA === undefined
                  ? []
                  : [{ ...structuredClone(defaultPreviewA), detail: "high" as const }]),
                ...(lowStoredA === undefined ? [] : [lowStoredA]),
                urlPart,
              ],
            }
            const autoPreviewB = lowPreviewB === undefined ? undefined : { ...lowPreviewB, detail: "auto" as const }
            const movedAutoA = autoStoredA === undefined ? undefined : structuredClone(autoStoredA)
            const highStoredB =
              defaultStoredB === undefined ? undefined : { ...defaultStoredB, detail: "high" as const }
            const bOrderMap = {
              auto_auto_high: [autoPreviewB, movedAutoA, highStoredB],
              auto_high_auto: [autoPreviewB, highStoredB, movedAutoA],
              high_auto_auto: [highStoredB, autoPreviewB, movedAutoA],
            } as const
            const bImages = bOrderMap[mode.bOrder].filter((part) => part !== undefined)
            const rowBOut: LLMMessage = structuredClone({
              role: "user",
              content: [{ type: "text" as const, text: "caption b" }, ...bImages],
            })
            return replaceCaptionPair(rows, mode.aFirst ? [rowAOut, rowBOut] : [rowBOut, rowAOut])
          },
        })

      return Effect.gen(function* () {
        for (const mode of modes) {
          const combineHook = makeCombineHook(mode)
          const hooks = [prepareRowsHook, addPreviewsHook, combineHook]
          const solo = yield* runTwoRowMutatedPreviewCase(hooks, false, false)
          const paired = yield* runTwoRowMutatedPreviewCase(hooks, true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          expect(countRequestImages(paired.blind.messages)).toBe(3)
          const serializedRowB = JSON.stringify(paired.blind.messages.find((msg) => hasUserText(msg, "caption b")))
          expect(serializedRowB).toContain('"detail":"auto"')
          expect(serializedRowB).not.toContain('"detail":"high"')
          const serializedRowA = JSON.stringify(paired.blind.messages.find((msg) => hasUserText(msg, mode.captionA)))
          expect(serializedRowA).toContain('"detail":"high"')
          expect(serializedRowA).toContain("https://example.com/hook-added.png")
          expect(countRequestImages(paired.vision.messages)).toBe(6)
        }
      })
    },
  )

  it.effect(
    "preserves row B's mutated auto preview across appended preview order and when row A keeps its auto attachment",
    () => {
      const prepareRowsHook = defineHook({
        id: "r21_prepare_neighbor_cases",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => buildSplitSourceRows(rows),
      })
      const makeAddPreviewHook = (appendB: boolean) =>
        defineHook({
          id: appendB ? "r21_add_appended_preview_b" : "r21_add_prepended_preview_b",
          hook: "prefilter_llm_history",
          execute: async (_, rows) =>
            rows.map((row) => {
              if (hasUserText(row, "caption a")) {
                const preview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
                return { ...row, content: prependImagePart(row.content, "caption a", preview) }
              }
              if (hasUserText(row, "caption b")) {
                const preview = {
                  type: "image" as const,
                  mediaType: png.mimeType,
                  data: png.data,
                  detail: "low" as const,
                }
                const content = appendB
                  ? appendImagePart(row.content, "caption b", preview)
                  : prependImagePart(row.content, "caption b", preview)
                return { ...row, content }
              }
              return row
            }),
        })
      const cases = [
        {
          id: "appended_high_auto_moved_auto",
          appendB: true,
          keepAAutoOnA: false,
        },
        {
          id: "prepended_kept_a_auto",
          appendB: false,
          keepAAutoOnA: true,
        },
      ] as const
      const makeCombineHook = (entry: (typeof cases)[number]) =>
        defineHook({
          id: `r21_combine_${entry.id}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            const partsA = findRowImages(rows.find((row) => hasUserText(row, "caption a")))
            const partsB = findRowImages(rows.find((row) => hasUserText(row, "caption b")))
            const defaultPreviewA = partsA.find((part) => part.detail === undefined)
            const lowStoredA = partsA.find((part) => part.detail === "low")
            const autoStoredA = partsA.find((part) => part.detail === "auto")
            const lowPreviewB = partsB.find((part) => part.detail === "low")
            const defaultStoredB = partsB.find((part) => part.detail === undefined)
            const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
            const rowAOut: LLMMessage = {
              role: "user",
              content: [
                { type: "text", text: "edited a" },
                ...(defaultPreviewA === undefined
                  ? []
                  : [{ ...structuredClone(defaultPreviewA), detail: "high" as const }]),
                ...(lowStoredA === undefined ? [] : [lowStoredA]),
                ...(entry.keepAAutoOnA && autoStoredA !== undefined ? [structuredClone(autoStoredA)] : []),
                urlPart,
              ],
            }
            const autoPreviewB = lowPreviewB === undefined ? undefined : { ...lowPreviewB, detail: "auto" as const }
            const highStoredB =
              defaultStoredB === undefined ? undefined : { ...defaultStoredB, detail: "high" as const }
            const movedAutoA =
              !entry.keepAAutoOnA && autoStoredA !== undefined ? structuredClone(autoStoredA) : undefined
            const rawB = entry.appendB
              ? [highStoredB, autoPreviewB, movedAutoA]
              : [autoPreviewB, highStoredB, movedAutoA]
            const rowBOut: LLMMessage = structuredClone({
              role: "user",
              content: [{ type: "text" as const, text: "caption b" }, ...rawB.filter((part) => part !== undefined)],
            })
            return replaceCaptionPair(rows, [rowBOut, rowAOut])
          },
        })

      return Effect.gen(function* () {
        for (const entry of cases) {
          const hooks = [prepareRowsHook, makeAddPreviewHook(entry.appendB), makeCombineHook(entry)]
          const solo = yield* runTwoRowMutatedPreviewCase(hooks, false, false)
          const paired = yield* runTwoRowMutatedPreviewCase(hooks, true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          expect(countRequestImages(paired.blind.messages)).toBe(3)
          const serializedRowB = JSON.stringify(paired.blind.messages.find((msg) => hasUserText(msg, "caption b")))
          expect(serializedRowB).toContain('"detail":"auto"')
          expect(serializedRowB).not.toContain('"detail":"high"')
          const serializedRowA = JSON.stringify(paired.blind.messages.find((msg) => hasUserText(msg, "edited a")))
          expect(serializedRowA).toContain('"detail":"high"')
          expect(serializedRowA).toContain("https://example.com/hook-added.png")
          expect(countRequestImages(paired.vision.messages)).toBe(6)
        }
      })
    },
  )

  it.effect("accounts for retained and exact-matched leading previews without skipping the stored image", () => {
    const addSurroundingPreviewsHook = defineHook({
      id: "r22_add_surrounding_low_previews",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) => {
          if (!hasUserText(row, "stored photo")) {
            return row
          }
          const previewA = { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const }
          const previewB = { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const }
          const stored = findRowImages(row)
          return {
            ...row,
            content: [{ type: "text" as const, text: "stored photo" }, previewA, ...stored, previewB],
          }
        }),
    })
    const modes = ["leading_reused_by_identity", "leading_cloned_exact", "trailing_reused_by_identity"] as const
    const pickLeadingPart = (
      mode: "leading_reused_by_identity" | "leading_cloned_exact" | "trailing_reused_by_identity",
      firstLow: Record<string, unknown> | undefined,
    ): Record<string, unknown> | undefined => {
      if (firstLow === undefined) {
        return undefined
      }
      if (mode === "trailing_reused_by_identity") {
        return { ...structuredClone(firstLow), detail: "auto" as const }
      }
      if (mode === "leading_reused_by_identity") {
        return firstLow
      }
      return structuredClone(firstLow)
    }

    const pickTrailingPart = (
      mode: "leading_reused_by_identity" | "leading_cloned_exact" | "trailing_reused_by_identity",
      secondLow: Record<string, unknown> | undefined,
    ): Record<string, unknown> | undefined => {
      if (secondLow === undefined) {
        return undefined
      }
      if (mode === "trailing_reused_by_identity") {
        return secondLow
      }
      return { ...structuredClone(secondLow), detail: "auto" as const }
    }

    const makeTransformHook = (mode: (typeof modes)[number]) =>
      defineHook({
        id: `r22_transform_${mode}`,
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (!hasUserText(row, "stored photo")) {
              return row
            }
            const parts = findRowImages(row)
            const lows = parts.filter((part) => part.detail === "low")
            const [firstLow, secondLow] = lows
            const stored = parts.find((part) => part.detail === undefined)
            const promoted = stored === undefined ? undefined : { ...structuredClone(stored), detail: "high" as const }
            const leadingOut = pickLeadingPart(mode, firstLow)
            const trailingOut = pickTrailingPart(mode, secondLow)
            const contentParts = [leadingOut, promoted, trailingOut].filter((part) => part !== undefined)
            return { ...row, content: [{ type: "text" as const, text: "stored photo" }, ...contentParts] }
          }),
      })
    const runModeCase = (hooks: Parameters<typeof makeLayer>[0]["hooks"], withFallback: boolean, blindFails: boolean) =>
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
              hooks,
              prompt: { hooks: hooks?.map((hook) => hook.id) ?? [], includeChat: true },
            }),
          ),
        )
        return { blind: primary.requests[0], vision: vision.requests[0] }
      })

    return Effect.gen(function* () {
      for (const mode of modes) {
        const hooks = [addSurroundingPreviewsHook, makeTransformHook(mode)]
        const solo = yield* runModeCase(hooks, false, false)
        const paired = yield* runModeCase(hooks, true, true)
        expect.assert(solo.blind && paired.blind && paired.vision)
        expect(paired.blind.messages).toEqual(solo.blind.messages)
        expect(countRequestImages(paired.blind.messages)).toBe(2)
        const serializedBlind = JSON.stringify(paired.blind.messages)
        expect(serializedBlind).toContain('"detail":"low"')
        expect(serializedBlind).toContain('"detail":"auto"')
        expect(serializedBlind).not.toContain('"detail":"high"')
        expect(countRequestImages(paired.vision.messages)).toBe(3)
        expect(JSON.stringify(paired.vision.messages)).toContain('"detail":"high"')
      }
    })
  })

  it.effect("strips moved auto and promoted stored images when row B drops its own preview", () => {
    const prepareRowsHook = defineHook({
      id: "r22_prepare_dropped_b_preview",
      hook: "prefilter_llm_history",
      execute: async (_, rows) => buildSplitSourceRows(rows),
    })
    const addPreviewsHook = defineHook({
      id: "r22_add_b_preview_to_drop",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) => {
          if (hasUserText(row, "caption a")) {
            const preview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
            return { ...row, content: prependImagePart(row.content, "caption a", preview) }
          }
          if (hasUserText(row, "caption b")) {
            const preview = {
              type: "image" as const,
              mediaType: png.mimeType,
              data: png.data,
              detail: "low" as const,
            }
            return { ...row, content: prependImagePart(row.content, "caption b", preview) }
          }
          return row
        }),
    })
    const orders = ["auto_first", "high_first"] as const
    const makeCombineHook = (order: (typeof orders)[number]) =>
      defineHook({
        id: `r22_combine_dropped_b_preview_${order}`,
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          const partsA = findRowImages(rows.find((row) => hasUserText(row, "caption a")))
          const partsB = findRowImages(rows.find((row) => hasUserText(row, "caption b")))
          const defaultPreviewA = partsA.find((part) => part.detail === undefined)
          const lowStoredA = partsA.find((part) => part.detail === "low")
          const autoStoredA = partsA.find((part) => part.detail === "auto")
          const defaultStoredB = partsB.find((part) => part.detail === undefined)
          const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
          const rowAOut: LLMMessage = {
            role: "user",
            content: [
              { type: "text", text: "edited a" },
              ...(defaultPreviewA === undefined
                ? []
                : [{ ...structuredClone(defaultPreviewA), detail: "high" as const }]),
              ...(lowStoredA === undefined ? [] : [lowStoredA]),
              urlPart,
            ],
          }
          const movedAutoA = autoStoredA === undefined ? undefined : structuredClone(autoStoredA)
          const highStoredB = defaultStoredB === undefined ? undefined : { ...defaultStoredB, detail: "high" as const }
          const orderedB = order === "auto_first" ? [movedAutoA, highStoredB] : [highStoredB, movedAutoA]
          const bImages = orderedB.filter((part) => part !== undefined)
          const rowBOut: LLMMessage = structuredClone({
            role: "user",
            content: bImages.length === 0 ? "caption b" : [{ type: "text" as const, text: "caption b" }, ...bImages],
          })
          return replaceCaptionPair(rows, [rowBOut, rowAOut])
        },
      })

    return Effect.gen(function* () {
      for (const order of orders) {
        const hooks = [prepareRowsHook, addPreviewsHook, makeCombineHook(order)]
        const solo = yield* runTwoRowMutatedPreviewCase(hooks, false, false)
        const paired = yield* runTwoRowMutatedPreviewCase(hooks, true, true)
        expect.assert(solo.blind && paired.blind && paired.vision)
        expect(paired.blind.messages).toEqual(solo.blind.messages)
        expect(countRequestImages(paired.blind.messages)).toBe(2)
        const rowBMsg = paired.blind.messages.find((msg) => hasUserText(msg, "caption b"))
        expect(countRequestImages(rowBMsg === undefined ? [] : [rowBMsg])).toBe(0)
        const serializedRowA = JSON.stringify(paired.blind.messages.find((msg) => hasUserText(msg, "edited a")))
        expect(serializedRowA).toContain('"detail":"high"')
        expect(serializedRowA).toContain("https://example.com/hook-added.png")
        expect(countRequestImages(paired.vision.messages)).toBe(5)
      }
    })
  })

  it("scales linearly in part visits on a combined deferred row across many distinct payloads", () => {
    const measure = (count: number) => {
      const sourceEntries = Array.from({ length: count }, (_, idx) => ({
        movedPart: markAttachmentPart({
          type: "image" as const,
          mediaType: png.mimeType,
          data: `payload-${idx}`,
          detail: "auto" as const,
        }),
        dummyPart: markAttachmentPart({
          type: "image" as const,
          mediaType: png.mimeType,
          data: `dummy-${idx}`,
          detail: "low" as const,
        }),
      }))
      const current: RequestMessage[] = [
        ...sourceEntries.map((_, idx) => ({
          role: "user" as const,
          content: [
            { type: "text" as const, text: "combined row" },
            { type: "image" as const, mediaType: png.mimeType, data: `payload-${idx}`, detail: "low" as const },
            markAttachmentPart({ type: "image" as const, mediaType: png.mimeType, data: `payload-${idx}` }),
          ],
        })),
        ...sourceEntries.map(({ movedPart, dummyPart }, idx) => ({
          role: "user" as const,
          content: [
            { type: "text" as const, text: `source-${idx}` },
            { type: "image" as const, mediaType: png.mimeType, data: `payload-${idx}` },
            dummyPart,
            movedPart,
          ],
        })),
      ]
      const combinedContent: Record<string, unknown>[] = [{ type: "text" as const, text: "combined row" }]
      for (let idx = 0; idx < count; idx++) {
        combinedContent.push(
          { type: "image" as const, mediaType: png.mimeType, data: `payload-${idx}`, detail: "auto" as const },
          { type: "image" as const, mediaType: png.mimeType, data: `payload-${idx}`, detail: "auto" as const },
          { type: "image" as const, mediaType: png.mimeType, data: `payload-${idx}`, detail: "high" as const },
        )
      }
      const identityRows = sourceEntries.map(({ dummyPart }, idx) => ({
        role: "user" as const,
        content: [
          { type: "text" as const, text: `edited-source-${idx}` },
          { type: "image" as const, mediaType: png.mimeType, data: `payload-${idx}`, detail: "high" as const },
          dummyPart,
        ],
      }))
      const returned = [{ role: "user" as const, content: combinedContent }, ...identityRows]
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
      const materialized = [{ role: "user" as const, content: proxiedContent }, ...identityRows]
      const provenance = captureHistoryProvenance(returned, current, materialized)
      return { provenance, partVisits }
    }

    const small = measure(170)
    const large = measure(1365)
    expect.assert(small.provenance && large.provenance)
    expect(small.provenance[0]?.attachments?.size).toBe(170 * 2)
    expect(small.provenance[0]?.attachments?.has(1)).toBe(false)
    expect(large.provenance[0]?.attachments?.size).toBe(1365 * 2)
    expect(large.provenance[0]?.attachments?.has(1)).toBe(false)
    expect(large.partVisits).toBeLessThan(4096 * 40)
    expect(large.partVisits / small.partVisits).toBeLessThan(10)
  })

  it.effect(
    "tracks preview positions relative to remaining stored images across reused and cloned middle slots",
    () => {
      const addInterleavedPreviewsHook = defineHook({
        id: "r23_add_interleaved_previews",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (!hasUserText(row, "stored photo")) {
              return row
            }
            const stored = findRowImages(row)
            const [firstStored, secondStored] = stored
            const previewA = { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const }
            const previewB = { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const }
            return {
              ...row,
              content: [
                { type: "text" as const, text: "stored photo" },
                previewA,
                ...(firstStored === undefined ? [] : [firstStored]),
                previewB,
                ...(secondStored === undefined ? [] : [secondStored]),
              ],
            }
          }),
      })
      const transformMiddle = (
        mode: "stored1_reused" | "stored1_cloned" | "both_stored_mutated",
        firstStored: Record<string, unknown> | undefined,
      ): Record<string, unknown> | undefined => {
        if (firstStored === undefined) {
          return undefined
        }
        if (mode === "stored1_reused") {
          return firstStored
        }
        if (mode === "stored1_cloned") {
          return structuredClone(firstStored)
        }
        return { ...structuredClone(firstStored), detail: "auto" as const }
      }
      const makeTransformHook = (mode: "stored1_reused" | "stored1_cloned" | "both_stored_mutated") =>
        defineHook({
          id: `r23_transform_interleaved_${mode}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) =>
            rows.map((row) => {
              if (!hasUserText(row, "stored photo")) {
                return row
              }
              const parts = findRowImages(row)
              const lows = parts.filter((part) => part.detail === "low")
              const stored = parts.filter((part) => part.detail === undefined)
              const [firstLow, secondLow] = lows
              const [firstStored, secondStored] = stored
              const outParts = [
                firstLow,
                transformMiddle(mode, firstStored),
                secondLow === undefined ? undefined : { ...structuredClone(secondLow), detail: "high" as const },
                secondStored === undefined ? undefined : { ...structuredClone(secondStored), detail: "auto" as const },
              ].filter((part) => part !== undefined)
              return { ...row, content: [{ type: "text" as const, text: "stored photo" }, ...outParts] }
            }),
        })
      const runModeCase = (
        hooks: Parameters<typeof makeLayer>[0]["hooks"],
        withFallback: boolean,
        blindFails: boolean,
      ) =>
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
            yield* appendMessages(id, [{ role: "user", content: "stored photo", attachments: [ref, ref] }])
            yield* sendMessage(id, "inspect", { retries: 0 })
          }).pipe(
            Effect.provide(
              makeLayer({
                provider: primary,
                model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                models,
                hooks,
                prompt: { hooks: hooks?.map((hook) => hook.id) ?? [], includeChat: true },
              }),
            ),
          )
          return { blind: primary.requests[0], vision: vision.requests[0] }
        })

      return Effect.gen(function* () {
        for (const mode of ["stored1_reused", "stored1_cloned", "both_stored_mutated"] as const) {
          const hooks = [addInterleavedPreviewsHook, makeTransformHook(mode)]
          const solo = yield* runModeCase(hooks, false, false)
          const paired = yield* runModeCase(hooks, true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          expect(countRequestImages(paired.blind.messages)).toBe(2)
          const serializedBlind = JSON.stringify(paired.blind.messages)
          expect(serializedBlind).toContain('"detail":"low"')
          expect(serializedBlind).toContain('"detail":"high"')
          expect(serializedBlind).not.toContain('"detail":"auto"')
          expect(countRequestImages(paired.vision.messages)).toBe(4)
          expect(JSON.stringify(paired.vision.messages)).toContain('"detail":"auto"')
        }
      })
    },
  )

  it.effect(
    "strips both moved exact attachments when row B drops its preview and a third row contributes a matching auto image",
    () => {
      const prepareRowsHook = defineHook({
        id: "r23_prepare_three_rows",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          buildSplitSourceRows(rows).map((row) => {
            if (!hasUserText(row, "source c")) {
              return row
            }
            const images = findRowImages(row).map((img) => ({ ...img, detail: "auto" as const }))
            return {
              ...row,
              content: images.length === 0 ? "caption c" : [{ type: "text" as const, text: "caption c" }, ...images],
            }
          }),
      })
      const addPreviewsHook = defineHook({
        id: "r23_add_three_row_previews",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "caption a")) {
              const preview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
              return { ...row, content: prependImagePart(row.content, "caption a", preview) }
            }
            if (hasUserText(row, "caption b")) {
              const preview = {
                type: "image" as const,
                mediaType: png.mimeType,
                data: png.data,
                detail: "low" as const,
              }
              return { ...row, content: prependImagePart(row.content, "caption b", preview) }
            }
            return row
          }),
      })
      const makeCombineHook = (order: "high_last" | "high_first") =>
        defineHook({
          id: `r23_combine_three_rows_${order}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            const partsA = findRowImages(rows.find((row) => hasUserText(row, "caption a")))
            const partsB = findRowImages(rows.find((row) => hasUserText(row, "caption b")))
            const partsC = findRowImages(rows.find((row) => hasUserText(row, "caption c")))
            const defaultPreviewA = partsA.find((part) => part.detail === undefined)
            const lowStoredA = partsA.find((part) => part.detail === "low")
            const autoStoredA = partsA.find((part) => part.detail === "auto")
            const defaultStoredB = partsB.find((part) => part.detail === undefined)
            const [autoStoredC] = partsC
            const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
            const rowAOut: LLMMessage = {
              role: "user",
              content: [
                { type: "text", text: "edited a" },
                ...(defaultPreviewA === undefined
                  ? []
                  : [{ ...structuredClone(defaultPreviewA), detail: "high" as const }]),
                ...(lowStoredA === undefined ? [] : [lowStoredA]),
                urlPart,
              ],
            }
            const movedAutoA = autoStoredA === undefined ? undefined : structuredClone(autoStoredA)
            const movedAutoC = autoStoredC === undefined ? undefined : structuredClone(autoStoredC)
            const highStoredB =
              defaultStoredB === undefined ? undefined : { ...defaultStoredB, detail: "high" as const }
            const orderedB =
              order === "high_last" ? [movedAutoA, movedAutoC, highStoredB] : [highStoredB, movedAutoA, movedAutoC]
            const bImages = orderedB.filter((part) => part !== undefined)
            const rowBOut: LLMMessage = structuredClone({
              role: "user",
              content: bImages.length === 0 ? "caption b" : [{ type: "text" as const, text: "caption b" }, ...bImages],
            })
            let inserted = false
            return rows.flatMap((row) => {
              if (!hasUserText(row, "caption a") && !hasUserText(row, "caption b") && !hasUserText(row, "caption c")) {
                return [row]
              }
              if (inserted) {
                return []
              }
              inserted = true
              return [rowBOut, rowAOut]
            })
          },
        })
      const runThreeRowCase = (
        hooks: Parameters<typeof makeLayer>[0]["hooks"],
        withFallback: boolean,
        blindFails: boolean,
      ) =>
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
            yield* appendMessages(id, [
              { role: "user", content: "source a", attachments: [ref, ref] },
              { role: "user", content: "source b", attachments: [ref] },
              { role: "user", content: "source c", attachments: [ref] },
            ])
            yield* sendMessage(id, "inspect", { retries: 0 })
          }).pipe(
            Effect.provide(
              makeLayer({
                provider: primary,
                model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                models,
                hooks,
                prompt: { hooks: hooks?.map((hook) => hook.id) ?? [], includeChat: true },
              }),
            ),
          )
          return { blind: primary.requests[0], vision: vision.requests[0] }
        })

      return Effect.gen(function* () {
        for (const order of ["high_last", "high_first"] as const) {
          const hooks = [prepareRowsHook, addPreviewsHook, makeCombineHook(order)]
          const solo = yield* runThreeRowCase(hooks, false, false)
          const paired = yield* runThreeRowCase(hooks, true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          expect(countRequestImages(paired.blind.messages)).toBe(2)
          const rowBMsg = paired.blind.messages.find((msg) => hasUserText(msg, "caption b"))
          expect(countRequestImages(rowBMsg === undefined ? [] : [rowBMsg])).toBe(0)
          const serializedRowA = JSON.stringify(paired.blind.messages.find((msg) => hasUserText(msg, "edited a")))
          expect(serializedRowA).toContain('"detail":"high"')
          expect(serializedRowA).toContain("https://example.com/hook-added.png")
          expect(countRequestImages(paired.vision.messages)).toBe(6)
        }
      })
    },
  )

  it("scales linearly when splitting one multi-preview source row into thousands of single-image rows", () => {
    const measure = (count: number) => {
      const sourceContent: (
        | { readonly type: "text"; readonly text: string }
        | { readonly type: "image"; readonly mediaType: string; readonly data: string; readonly detail?: "low" }
      )[] = [{ type: "text", text: "split source" }]
      for (let idx = 0; idx < count; idx++) {
        sourceContent.push(
          { type: "image", mediaType: png.mimeType, data: `split-payload-${idx}`, detail: "low" },
          markAttachmentPart({ type: "image", mediaType: png.mimeType, data: `split-payload-${idx}` }),
        )
      }
      const current: RequestMessage[] = [{ role: "user", content: sourceContent }]
      const splitRows = Array.from({ length: count }, (_, idx) => ({
        role: "user" as const,
        content: [
          { type: "text" as const, text: "split source" },
          { type: "image" as const, mediaType: png.mimeType, data: `split-payload-${idx}`, detail: "high" as const },
        ],
      }))
      const previewRow = {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "split source" },
          ...Array.from({ length: count }, (_, idx) => ({
            type: "image" as const,
            mediaType: png.mimeType,
            data: `split-payload-${idx}`,
            detail: "auto" as const,
          })),
        ],
      }
      const returned = [...splitRows, previewRow]
      let partVisits = 0
      const proxiedSplitRows = splitRows.map((row) => ({
        ...row,
        content: new Proxy(row.content, {
          get: (target, prop, receiver) => {
            if (typeof prop === "string" && prop !== "") {
              const index = Number(prop)
              if (Number.isInteger(index) && index >= 0) {
                partVisits += 1
              }
            }
            return Reflect.get(target, prop, receiver)
          },
        }),
      }))
      const materialized = [...proxiedSplitRows, previewRow]
      const stats: ProvenanceStats = {
        queueVisits: 0,
        fitChecks: 0,
        skipLimitScans: 0,
        descriptorComparisons: 0,
      }
      const provenance = captureHistoryProvenance(returned, current, materialized, stats)
      return {
        provenance,
        partVisits,
        skipLimitScans: stats.skipLimitScans ?? 0,
        descriptorComparisons: stats.descriptorComparisons ?? 0,
      }
    }

    const small = measure(255)
    const large = measure(2047)
    expect.assert(small.provenance && large.provenance)
    expect([
      small.provenance[0]?.attachments?.has(1),
      small.provenance[254]?.attachments?.has(1),
      small.provenance[255]?.attachments?.size ?? 0,
    ]).toEqual([true, true, 0])
    expect([
      large.provenance[0]?.attachments?.has(1),
      large.provenance[2046]?.attachments?.has(1),
      large.provenance[2047]?.attachments?.size ?? 0,
    ]).toEqual([true, true, 0])
    expect(large.partVisits).toBeLessThan(4096 * 20)
    expect(large.partVisits / small.partVisits).toBeLessThan(10)
    expect([large.skipLimitScans, large.descriptorComparisons]).toEqual([2047, 0])
    expect(large.skipLimitScans / small.skipLimitScans).toBeLessThan(10)
  })

  it.effect(
    "applies live slot and global exact-attachment accounting when a hook mutates original row objects in place",
    () => {
      const prepareRowsHook = defineHook({
        id: "r24_prepare_three_rows_known_b",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          buildSplitSourceRows(rows).map((row) => {
            if (!hasUserText(row, "source c")) {
              return row
            }
            const images = findRowImages(row).map((img) => ({ ...img, detail: "auto" as const }))
            return {
              ...row,
              content: images.length === 0 ? "caption c" : [{ type: "text" as const, text: "caption c" }, ...images],
            }
          }),
      })
      const addThreeRowPreviewsHook = defineHook({
        id: "r24_add_three_row_previews_known_b",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "caption a")) {
              const preview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
              return { ...row, content: prependImagePart(row.content, "caption a", preview) }
            }
            if (hasUserText(row, "caption b")) {
              const preview = {
                type: "image" as const,
                mediaType: png.mimeType,
                data: png.data,
                detail: "low" as const,
              }
              return { ...row, content: prependImagePart(row.content, "caption b", preview) }
            }
            return row
          }),
      })
      const makeCombineKnownBHook = (order: "high_last" | "high_first", reuseLowA: boolean) =>
        defineHook({
          id: `r24_combine_known_b_${order}_${reuseLowA ? "reused" : "cloned"}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            const origRowB = rows.find((row) => hasUserText(row, "caption b"))
            const partsA = findRowImages(rows.find((row) => hasUserText(row, "caption a")))
            const partsB = findRowImages(origRowB)
            const partsC = findRowImages(rows.find((row) => hasUserText(row, "caption c")))
            const defaultPreviewA = partsA.find((part) => part.detail === undefined)
            const lowStoredA = partsA.find((part) => part.detail === "low")
            const autoStoredA = partsA.find((part) => part.detail === "auto")
            const defaultStoredB = partsB.find((part) => part.detail === undefined)
            const [autoStoredC] = partsC
            const urlPart = { type: "image_url" as const, image_url: { url: "https://example.com/hook-added.png" } }
            let outLowStoredA: typeof lowStoredA
            if (lowStoredA !== undefined) {
              outLowStoredA = reuseLowA ? lowStoredA : structuredClone(lowStoredA)
            }
            const rowAOut: LLMMessage = {
              role: "user",
              content: [
                { type: "text", text: "edited a" },
                ...(defaultPreviewA === undefined
                  ? []
                  : [{ ...structuredClone(defaultPreviewA), detail: "high" as const }]),
                ...(outLowStoredA === undefined ? [] : [outLowStoredA]),
                urlPart,
              ],
            }
            const movedAutoA = autoStoredA === undefined ? undefined : structuredClone(autoStoredA)
            const movedAutoC = autoStoredC === undefined ? undefined : structuredClone(autoStoredC)
            const highStoredB =
              defaultStoredB === undefined ? undefined : { ...defaultStoredB, detail: "high" as const }
            const orderedB =
              order === "high_last" ? [movedAutoA, movedAutoC, highStoredB] : [highStoredB, movedAutoA, movedAutoC]
            const bImages = orderedB.filter((part) => part !== undefined)
            if (origRowB !== undefined && "content" in origRowB) {
              origRowB.content = structuredClone(
                bImages.length === 0 ? "caption b" : [{ type: "text" as const, text: "caption b" }, ...bImages],
              )
            }
            let inserted = false
            return rows.flatMap((row) => {
              if (!hasUserText(row, "caption a") && !hasUserText(row, "caption b") && !hasUserText(row, "caption c")) {
                return [row]
              }
              if (inserted || origRowB === undefined) {
                return []
              }
              inserted = true
              return [origRowB, rowAOut]
            })
          },
        })
      const runKnownThreeRow = (
        hooks: Parameters<typeof makeLayer>[0]["hooks"],
        withFallback: boolean,
        blindFails: boolean,
      ) =>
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
            yield* appendMessages(id, [
              { role: "user", content: "source a", attachments: [ref, ref] },
              { role: "user", content: "source b", attachments: [ref] },
              { role: "user", content: "source c", attachments: [ref] },
            ])
            yield* sendMessage(id, "inspect", { retries: 0 })
          }).pipe(
            Effect.provide(
              makeLayer({
                provider: primary,
                model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                models,
                hooks,
                prompt: { hooks: hooks?.map((hook) => hook.id) ?? [], includeChat: true },
              }),
            ),
          )
          return { blind: primary.requests[0], vision: vision.requests[0] }
        })

      const addInPlaceInterleavedHook = defineHook({
        id: "r24_add_in_place_interleaved_previews",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          for (const row of rows) {
            if (!hasUserText(row, "stored photo")) {
              continue
            }
            const stored = findRowImages(row)
            const [firstStored, secondStored] = stored
            const previewA = { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const }
            const previewB = { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const }
            row.content = [
              { type: "text" as const, text: "stored photo" },
              previewA,
              ...(firstStored === undefined ? [] : [firstStored]),
              previewB,
              ...(secondStored === undefined ? [] : [secondStored]),
            ]
          }
          return rows
        },
      })
      const makeInPlaceInterleavedTransformHook = (mode: "stored1_cloned" | "both_stored_mutated") =>
        defineHook({
          id: `r24_in_place_interleaved_${mode}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            for (const row of rows) {
              if (!hasUserText(row, "stored photo")) {
                continue
              }
              const parts = findRowImages(row)
              const [firstLow, secondLow] = parts.filter((part) => part.detail === "low")
              const [firstStored, secondStored] = parts.filter((part) => part.detail === undefined)
              let outFirstStored: Record<string, unknown> | undefined
              if (firstStored !== undefined) {
                outFirstStored =
                  mode === "stored1_cloned"
                    ? structuredClone(firstStored)
                    : { ...structuredClone(firstStored), detail: "auto" as const }
              }
              const outParts = [
                firstLow,
                outFirstStored,
                secondLow === undefined ? undefined : { ...structuredClone(secondLow), detail: "high" as const },
                secondStored === undefined ? undefined : { ...structuredClone(secondStored), detail: "auto" as const },
              ].filter((part) => part !== undefined)
              row.content = [{ type: "text" as const, text: "stored photo" }, ...outParts]
            }
            return rows
          },
        })
      const runInPlaceInterleaved = (
        hooks: Parameters<typeof makeLayer>[0]["hooks"],
        withFallback: boolean,
        blindFails: boolean,
      ) =>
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
            yield* appendMessages(id, [{ role: "user", content: "stored photo", attachments: [ref, ref] }])
            yield* sendMessage(id, "inspect", { retries: 0 })
          }).pipe(
            Effect.provide(
              makeLayer({
                provider: primary,
                model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                models,
                hooks,
                prompt: { hooks: hooks?.map((hook) => hook.id) ?? [], includeChat: true },
              }),
            ),
          )
          return { blind: primary.requests[0], vision: vision.requests[0] }
        })

      return Effect.gen(function* () {
        for (const reuseLowA of [true, false] as const) {
          for (const order of ["high_last", "high_first"] as const) {
            const hooks = [prepareRowsHook, addThreeRowPreviewsHook, makeCombineKnownBHook(order, reuseLowA)]
            const solo = yield* runKnownThreeRow(hooks, false, false)
            const paired = yield* runKnownThreeRow(hooks, true, true)
            expect.assert(solo.blind && paired.blind && paired.vision)
            expect(paired.blind.messages).toEqual(solo.blind.messages)
            const rowBMsg = paired.blind.messages.find((msg) => hasUserText(msg, "caption b"))
            expect([
              countRequestImages(paired.blind.messages),
              countRequestImages(rowBMsg === undefined ? [] : [rowBMsg]),
              countRequestImages(paired.vision.messages),
            ]).toEqual([2, 0, 6])
          }
        }
        for (const mode of ["stored1_cloned", "both_stored_mutated"] as const) {
          const hooks = [addInPlaceInterleavedHook, makeInPlaceInterleavedTransformHook(mode)]
          const solo = yield* runInPlaceInterleaved(hooks, false, false)
          const paired = yield* runInPlaceInterleaved(hooks, true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          const serializedBlind = JSON.stringify(paired.blind.messages)
          expect([
            countRequestImages(paired.blind.messages),
            serializedBlind.includes('"detail":"low"'),
            serializedBlind.includes('"detail":"high"'),
            serializedBlind.includes('"detail":"auto"'),
            countRequestImages(paired.vision.messages),
          ]).toEqual([2, true, true, false, 4])
        }
      })
    },
  )

  it.effect(
    "keeps preview slot and descriptor debits aligned when an exact preview only exists before the next attachment",
    () => {
      const addSplitPreviewsHook = defineHook({
        id: "r24_add_split_previews",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (!hasUserText(row, "stored photo")) {
              return row
            }
            const [storedDefault] = findRowImages(row)
            const previewLow = {
              type: "image" as const,
              mediaType: png.mimeType,
              data: png.data,
              detail: "low" as const,
            }
            const previewAuto = {
              type: "image" as const,
              mediaType: png.mimeType,
              data: png.data,
              detail: "auto" as const,
            }
            return {
              ...row,
              content: [
                { type: "text" as const, text: "stored photo" },
                previewLow,
                ...(storedDefault === undefined ? [] : [storedDefault]),
                previewAuto,
              ],
            }
          }),
      })
      const makeMutateSplitPreviewsHook = (mode: "reused_exact_preview" | "cloned_exact_preview") =>
        defineHook({
          id: `r24_mutate_split_previews_${mode}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) =>
            rows.map((row) => {
              if (!hasUserText(row, "stored photo")) {
                return row
              }
              const parts = findRowImages(row)
              const previewLow = parts.find((part) => part.detail === "low")
              const storedDefault = parts.find((part) => part.detail === undefined)
              const previewAuto = parts.find((part) => part.detail === "auto")
              const mutatedStored =
                storedDefault === undefined ? undefined : { ...structuredClone(storedDefault), detail: "high" as const }
              let exactPreview: Record<string, unknown> | undefined
              if (previewLow !== undefined) {
                exactPreview = mode === "reused_exact_preview" ? previewLow : structuredClone(previewLow)
              }
              const mutatedTrailingPreview =
                previewAuto === undefined ? undefined : { ...structuredClone(previewAuto), detail: "low" as const }
              const outParts = [mutatedStored, exactPreview, mutatedTrailingPreview].filter(
                (part) => part !== undefined,
              )
              return { ...row, content: [{ type: "text" as const, text: "stored photo" }, ...outParts] }
            }),
        })
      const runMode = (hooks: Parameters<typeof makeLayer>[0]["hooks"], withFallback: boolean, blindFails: boolean) =>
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
                hooks,
                prompt: { hooks: hooks?.map((hook) => hook.id) ?? [], includeChat: true },
              }),
            ),
          )
          return { blind: primary.requests[0], vision: vision.requests[0] }
        })

      return Effect.gen(function* () {
        for (const mode of ["reused_exact_preview", "cloned_exact_preview"] as const) {
          const hooks = [addSplitPreviewsHook, makeMutateSplitPreviewsHook(mode)]
          const solo = yield* runMode(hooks, false, false)
          const paired = yield* runMode(hooks, true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          const serializedBlind = JSON.stringify(paired.blind.messages)
          expect([
            countRequestImages(paired.blind.messages),
            serializedBlind.includes('"detail":"low"'),
            serializedBlind.includes('"detail":"high"'),
            countRequestImages(paired.vision.messages),
          ]).toEqual([2, true, false, 3])
        }
      })
    },
  )

  it.effect(
    "consumes the next live stored slot during payload fallback when an earlier descriptor still has a later slot",
    () => {
      const prepareThreeSlotHook = defineHook({
        id: "r24_prepare_three_slot_source",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (!hasUserText(row, "stored photo")) {
              return row
            }
            const [firstStored, secondStored, thirdStored] = findRowImages(row)
            const middleStored = secondStored === undefined ? undefined : { ...secondStored, detail: "low" as const }
            const previewLow = {
              type: "image" as const,
              mediaType: png.mimeType,
              data: png.data,
              detail: "low" as const,
            }
            const outParts = [firstStored, middleStored, previewLow, thirdStored].filter((part) => part !== undefined)
            return { ...row, content: [{ type: "text" as const, text: "stored photo" }, ...outParts] }
          }),
      })
      const makeMutateLastThreeHook = (mode: "first_reused" | "first_cloned") =>
        defineHook({
          id: `r24_mutate_last_three_${mode}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) =>
            rows.map((row) => {
              if (!hasUserText(row, "stored photo")) {
                return row
              }
              const parts = findRowImages(row)
              const [firstStored, lastStored] = parts.filter((part) => part.detail === undefined)
              const [firstLow, secondLow] = parts.filter((part) => part.detail === "low")
              const middleStored = secondLow === undefined ? undefined : firstLow
              const previewLow = secondLow ?? firstLow
              let keptFirst: Record<string, unknown> | undefined
              if (firstStored !== undefined) {
                keptFirst = mode === "first_reused" ? firstStored : structuredClone(firstStored)
              }
              const mutatedMiddle =
                middleStored === undefined ? undefined : { ...structuredClone(middleStored), detail: "high" as const }
              const mutatedPreview =
                previewLow === undefined ? undefined : { ...structuredClone(previewLow), detail: "auto" as const }
              const mutatedLast =
                lastStored === undefined ? undefined : { ...structuredClone(lastStored), detail: "high" as const }
              const outParts = [keptFirst, mutatedMiddle, mutatedPreview, mutatedLast].filter(
                (part) => part !== undefined,
              )
              return { ...row, content: [{ type: "text" as const, text: "stored photo" }, ...outParts] }
            }),
        })
      const runMode = (hooks: Parameters<typeof makeLayer>[0]["hooks"], withFallback: boolean, blindFails: boolean) =>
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
            yield* appendMessages(id, [{ role: "user", content: "stored photo", attachments: [ref, ref, ref] }])
            yield* sendMessage(id, "inspect", { retries: 0 })
          }).pipe(
            Effect.provide(
              makeLayer({
                provider: primary,
                model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                models,
                hooks,
                prompt: { hooks: hooks?.map((hook) => hook.id) ?? [], includeChat: true },
              }),
            ),
          )
          return { blind: primary.requests[0], vision: vision.requests[0] }
        })

      return Effect.gen(function* () {
        for (const mode of ["first_reused", "first_cloned"] as const) {
          const hooks = [prepareThreeSlotHook, makeMutateLastThreeHook(mode)]
          const solo = yield* runMode(hooks, false, false)
          const paired = yield* runMode(hooks, true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          const serializedBlind = JSON.stringify(paired.blind.messages)
          expect([
            countRequestImages(paired.blind.messages),
            serializedBlind.includes('"detail":"auto"'),
            serializedBlind.includes('"detail":"high"'),
            countRequestImages(paired.vision.messages),
          ]).toEqual([1, true, false, 4])
        }
      })
    },
  )

  const measureDeferredPreviews = (count: number) => {
    const sourcePreview0 = {
      type: "image" as const,
      mediaType: png.mimeType,
      data: png.data,
    }
    const keptIdentity = markAttachmentPart({
      type: "image" as const,
      mediaType: png.mimeType,
      data: png.data,
      detail: "low" as const,
    })
    const movedExactParts = Array.from({ length: count }, (_, idx) =>
      markAttachmentPart({
        type: "image" as const,
        mediaType: png.mimeType,
        data: png.data,
        previewId: idx + count,
      }),
    )
    const previews = Array.from({ length: count }, (_, idx) => ({
      type: "image" as const,
      mediaType: png.mimeType,
      data: png.data,
      detail: "low" as const,
      previewId: idx,
    }))
    const storedB = markAttachmentPart({
      type: "image" as const,
      mediaType: png.mimeType,
      data: png.data,
    })
    const current: RequestMessage[] = [
      {
        role: "user",
        content: [{ type: "text", text: "deferred source" }, sourcePreview0, keptIdentity, ...movedExactParts],
      },
      { role: "user", content: [{ type: "text", text: "deferred target" }, ...previews, storedB] },
    ]
    const returned = [
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "deferred source" },
          { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "high" as const },
          keptIdentity,
        ],
      },
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "deferred target" },
          ...previews.map((part) => ({ ...part, detail: "auto" as const })),
          ...movedExactParts.map((part) => structuredClone(part)),
          { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "high" as const },
        ],
      },
    ]
    const stats: ProvenanceStats = {
      queueVisits: 0,
      fitChecks: 0,
      skipLimitScans: 0,
      descriptorComparisons: 0,
      deferredCacheLookups: 0,
      deferredCacheMisses: 0,
      deferredDescriptorComparisons: 0,
    }
    const provenance = captureHistoryProvenance(returned, current, undefined, stats)
    const row0 = provenance?.[0]?.attachments
    const row1 = provenance?.[1]?.attachments
    return {
      ok: provenance !== undefined,
      row0Size: row0?.size,
      row0HasPreview: row0?.has(1),
      row0HasKeptIdentity: row0?.has(2),
      size: row1?.size,
      has1: row1?.has(1),
      hasEndPreview: row1?.has(count),
      hasFirstExact: row1?.has(count + 1),
      hasStoredB: row1?.has(count * 2 + 1),
      comparisons: stats.descriptorComparisons ?? 0,
      deferredCacheLookups: stats.deferredCacheLookups ?? 0,
      deferredCacheMisses: stats.deferredCacheMisses ?? 0,
      deferredComparisons: stats.deferredDescriptorComparisons ?? 0,
    }
  }

  const measureSplitSamePayloadPreviews = (count: number) => {
    const sourceContent: (
      | { readonly type: "text"; readonly text: string }
      | {
          readonly type: "image"
          readonly mediaType: string
          readonly data: string
          readonly detail?: "low"
          readonly previewId: number
        }
    )[] = [{ type: "text", text: "split same payload" }]
    for (let idx = 0; idx < count; idx++) {
      sourceContent.push(
        { type: "image", mediaType: png.mimeType, data: png.data, detail: "low", previewId: idx },
        markAttachmentPart({ type: "image", mediaType: png.mimeType, data: png.data, previewId: idx + count }),
      )
    }
    const current: RequestMessage[] = [{ role: "user", content: sourceContent }]
    const splitRows = Array.from({ length: count }, (_, idx) => ({
      role: "user" as const,
      content: [
        { type: "text" as const, text: "split same payload" },
        {
          type: "image" as const,
          mediaType: png.mimeType,
          data: png.data,
          detail: "high" as const,
          previewId: idx + count,
        },
      ],
    }))
    const previewRow = {
      role: "user" as const,
      content: [
        { type: "text" as const, text: "split same payload" },
        ...Array.from({ length: count }, (_, idx) => ({
          type: "image" as const,
          mediaType: png.mimeType,
          data: png.data,
          detail: "auto" as const,
          previewId: idx,
        })),
      ],
    }
    const returned = [...splitRows, previewRow]
    const stats: ProvenanceStats = {
      queueVisits: 0,
      fitChecks: 0,
      skipLimitScans: 0,
      descriptorComparisons: 0,
    }
    const provenance = captureHistoryProvenance(returned, current, undefined, stats)
    return {
      ok: provenance !== undefined,
      firstHas1: provenance?.[0]?.attachments?.has(1),
      lastHas1: provenance?.[count - 1]?.attachments?.has(1),
      previewSize: provenance?.[count]?.attachments?.size ?? 0,
      comparisons: stats.descriptorComparisons ?? 0,
      skipLimitScans: stats.skipLimitScans ?? 0,
    }
  }

  it("scales linearly in descriptor comparisons for deferred leading-preview checks and same-payload preview splits", () => {
    const smallDeferred = measureDeferredPreviews(64)
    const largeDeferred = measureDeferredPreviews(512)
    const smallSplit = measureSplitSamePayloadPreviews(64)
    const largeSplit = measureSplitSamePayloadPreviews(512)
    expect([smallDeferred.ok, largeDeferred.ok, smallSplit.ok, largeSplit.ok]).toEqual([true, true, true, true])
    expect([largeDeferred.row0Size, largeDeferred.row0HasPreview, largeDeferred.row0HasKeptIdentity]).toEqual([
      1,
      false,
      true,
    ])
    expect([
      largeDeferred.size,
      largeDeferred.has1,
      largeDeferred.hasEndPreview,
      largeDeferred.hasFirstExact,
      largeDeferred.hasStoredB,
    ]).toEqual([513, false, false, true, true])
    expect([
      largeDeferred.deferredCacheLookups,
      largeDeferred.deferredCacheMisses,
      largeDeferred.deferredComparisons,
    ]).toEqual([512, 1, 512])
    expect(largeDeferred.comparisons).toBe(1024)
    expect(largeDeferred.comparisons / smallDeferred.comparisons).toBeLessThan(10)
    expect([largeSplit.firstHas1, largeSplit.lastHas1, largeSplit.previewSize]).toEqual([true, true, 0])
    expect([largeSplit.comparisons, largeSplit.skipLimitScans]).toEqual([0, 512])
    expect(largeSplit.skipLimitScans / smallSplit.skipLimitScans).toBeLessThan(10)
  })

  it.effect(
    "reserves moved exact attachment clones before consuming a preserved or cloned row's mutated preview by payload",
    () => {
      const addLowPreviewHook = defineHook({
        id: "r25_add_low_preview",
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          for (const row of rows) {
            if (!hasUserText(row, "stored photo")) {
              continue
            }
            const preview = {
              type: "image" as const,
              mediaType: png.mimeType,
              data: png.data,
              detail: "low" as const,
            }
            row.content = prependImagePart(row.content, "stored photo", preview)
          }
          return rows
        },
      })
      const makeMoveAndMutateHook = (mode: "preserved_row" | "cloned_row") =>
        defineHook({
          id: `r25_move_exact_clone_${mode}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            let movedStored: Record<string, unknown> | undefined
            const updated = rows.map((row) => {
              if (!hasUserText(row, "stored photo")) {
                return row
              }
              const parts = findRowImages(row)
              const lowPreview = parts.find((part) => part.detail === "low")
              const storedDefault = parts.find((part) => part.detail === undefined)
              if (storedDefault !== undefined) {
                movedStored = structuredClone(storedDefault)
              }
              const highPreview =
                lowPreview === undefined ? undefined : { ...structuredClone(lowPreview), detail: "high" as const }
              const nextContent =
                highPreview === undefined
                  ? "stored photo"
                  : [{ type: "text" as const, text: "stored photo" }, highPreview]
              if (mode === "preserved_row") {
                row.content = nextContent
                return row
              }
              return { role: "user" as const, content: nextContent }
            })
            const movedRow: LLMMessage = {
              role: "user",
              content:
                movedStored === undefined ? "moved row" : [{ type: "text" as const, text: "moved row" }, movedStored],
            }
            return [...updated, movedRow]
          },
        })
      const runModeCase = (
        hooks: Parameters<typeof makeLayer>[0]["hooks"],
        withFallback: boolean,
        blindFails: boolean,
      ) =>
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
                hooks,
                prompt: { hooks: hooks?.map((hook) => hook.id) ?? [], includeChat: true },
              }),
            ),
          )
          return { blind: primary.requests[0], vision: vision.requests[0] }
        })

      return Effect.gen(function* () {
        for (const mode of ["preserved_row", "cloned_row"] as const) {
          const hooks = [addLowPreviewHook, makeMoveAndMutateHook(mode)]
          const solo = yield* runModeCase(hooks, false, false)
          const paired = yield* runModeCase(hooks, true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          const movedMsg = paired.blind.messages.find((msg) => hasUserText(msg, "moved row"))
          expect([
            countRequestImages(paired.blind.messages),
            countRequestImages(movedMsg === undefined ? [] : [movedMsg]),
            JSON.stringify(paired.blind.messages).includes('"detail":"high"'),
            countRequestImages(paired.vision.messages),
          ]).toEqual([1, 0, true, 2])
        }
      })
    },
  )

  it.effect("preserves stored-slot order on attachment-only rows so payload fallback debits the next live slot", () => {
    const prepareRowsHook = defineHook({
      id: "r25_prepare_pure_and_preview",
      hook: "prefilter_llm_history",
      execute: async (_, rows) =>
        rows.map((row) => {
          if (hasUserText(row, "stored only")) {
            const [firstStored, secondStored, thirdStored] = findRowImages(row)
            const middleStored = secondStored === undefined ? undefined : { ...secondStored, detail: "low" as const }
            const imgs = [firstStored, middleStored, thirdStored].filter((part) => part !== undefined)
            return {
              ...row,
              content: imgs.length === 0 ? "stored only" : [{ type: "text" as const, text: "stored only" }, ...imgs],
            }
          }
          if (hasUserText(row, "separate preview")) {
            const previewAuto = {
              type: "image" as const,
              mediaType: png.mimeType,
              data: png.data,
              detail: "auto" as const,
            }
            return { ...row, content: prependImagePart(row.content, "separate preview", previewAuto) }
          }
          return row
        }),
    })
    const makeMutatePureSlotHook = (mode: "first_reused" | "first_cloned") =>
      defineHook({
        id: `r25_mutate_pure_slot_${mode}`,
        hook: "prefilter_llm_history",
        execute: async (_, rows) => {
          let movedDefault: Record<string, unknown> | undefined
          const mapped = rows.map((row) => {
            if (hasUserText(row, "stored only")) {
              const parts = findRowImages(row)
              const [firstStored, lastStored] = parts.filter((part) => part.detail === undefined)
              const middleStored = parts.find((part) => part.detail === "low")
              if (lastStored !== undefined) {
                movedDefault = structuredClone(lastStored)
              }
              let keptFirst: Record<string, unknown> | undefined
              if (firstStored !== undefined) {
                keptFirst = mode === "first_reused" ? firstStored : structuredClone(firstStored)
              }
              const mutatedMiddle =
                middleStored === undefined ? undefined : { ...structuredClone(middleStored), detail: "high" as const }
              const outParts = [keptFirst, mutatedMiddle].filter((part) => part !== undefined)
              return {
                ...row,
                content:
                  outParts.length === 0 ? "stored only" : [{ type: "text" as const, text: "stored only" }, ...outParts],
              }
            }
            if (hasUserText(row, "separate preview")) {
              const [previewAuto] = findRowImages(row)
              const previewLow =
                previewAuto === undefined ? undefined : { ...structuredClone(previewAuto), detail: "low" as const }
              return {
                ...row,
                content:
                  previewLow === undefined
                    ? "separate preview"
                    : [{ type: "text" as const, text: "separate preview" }, previewLow],
              }
            }
            return row
          })
          const movedRow: LLMMessage = {
            role: "user",
            content:
              movedDefault === undefined
                ? "moved default"
                : [{ type: "text" as const, text: "moved default" }, movedDefault],
          }
          return [...mapped, movedRow]
        },
      })
    const runModeCase = (hooks: Parameters<typeof makeLayer>[0]["hooks"], withFallback: boolean, blindFails: boolean) =>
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
          yield* appendMessages(id, [
            { role: "user", content: "stored only", attachments: [ref, ref, ref] },
            { role: "user", content: "separate preview" },
          ])
          yield* sendMessage(id, "inspect", { retries: 0 })
        }).pipe(
          Effect.provide(
            makeLayer({
              provider: primary,
              model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
              models,
              hooks,
              prompt: { hooks: hooks?.map((hook) => hook.id) ?? [], includeChat: true },
            }),
          ),
        )
        return { blind: primary.requests[0], vision: vision.requests[0] }
      })

    return Effect.gen(function* () {
      for (const mode of ["first_reused", "first_cloned"] as const) {
        const hooks = [prepareRowsHook, makeMutatePureSlotHook(mode)]
        const solo = yield* runModeCase(hooks, false, false)
        const paired = yield* runModeCase(hooks, true, true)
        expect.assert(solo.blind && paired.blind && paired.vision)
        expect(paired.blind.messages).toEqual(solo.blind.messages)
        const movedMsg = paired.blind.messages.find((msg) => hasUserText(msg, "moved default"))
        expect([
          countRequestImages(paired.blind.messages),
          countRequestImages(movedMsg === undefined ? [] : [movedMsg]),
          JSON.stringify(paired.blind.messages).includes('"detail":"low"'),
          countRequestImages(paired.vision.messages),
        ]).toEqual([1, 0, true, 4])
      }
    })
  })

  it("debits thousands of distinct same-payload attachment-only and preview-only descriptors in linear time", () => {
    const count = 4096
    const attachParts = Array.from({ length: count }, (_, idx) =>
      markAttachmentPart({
        type: "image" as const,
        mediaType: png.mimeType,
        data: png.data,
        previewId: idx,
      }),
    )
    const previewParts = Array.from({ length: count }, (_, idx) => ({
      type: "image" as const,
      mediaType: png.mimeType,
      data: png.data,
      previewId: idx,
    }))
    const current: RequestMessage[] = [
      { role: "user", content: [{ type: "text", text: "attach only 4k" }, ...attachParts] },
      { role: "user", content: [{ type: "text", text: "preview only 4k" }, ...previewParts] },
    ]
    const [, clonedPreviewRow] = cloneHistoryWithProvenance(current)
    expect.assert(clonedPreviewRow !== undefined && clonedPreviewRow.role === "user")
    const preservedPreviewRow = Object.assign(clonedPreviewRow, {
      content: [
        { type: "text" as const, text: "preview only 4k" },
        ...previewParts.map((part) => ({ ...part, detail: "auto" as const })),
      ],
    })
    const returned = [
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "attach only 4k" },
          ...attachParts.map((part) => ({ ...part, detail: "high" as const })),
        ],
      },
      preservedPreviewRow,
    ]
    const stats: ProvenanceStats = {
      queueVisits: 0,
      fitChecks: 0,
      partCursorInits: 0,
      partCursorLookups: 0,
      partCursorSteps: 0,
    }
    const provenance = captureHistoryProvenance(returned, current, undefined, stats)
    expect.assert(provenance)
    expect([
      provenance[0]?.attachments?.size,
      provenance[0]?.attachments?.has(1),
      provenance[0]?.attachments?.has(count),
      provenance[1]?.attachments?.size ?? 0,
    ]).toEqual([count, true, true, 0])
    expect([stats.partCursorInits, stats.partCursorLookups, stats.partCursorSteps]).toEqual([1, count, count * 2 - 1])
  })

  it.effect(
    "keeps a separate preview-only row's mutated preview when another row drops an unrelated or same-payload preview",
    () => {
      const makePrepareIndependentHook = (rowAPreview: "unrelated_url" | "same_payload") =>
        defineHook({
          id: `r26_prepare_independent_${rowAPreview}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) =>
            rows.map((row) => {
              if (hasUserText(row, "stored photo")) {
                const preview =
                  rowAPreview === "unrelated_url"
                    ? { type: "image_url" as const, image_url: { url: "https://example.com/unrelated.png" } }
                    : { type: "image" as const, mediaType: png.mimeType, data: png.data, detail: "low" as const }
                return { ...row, content: prependImagePart(row.content, "stored photo", preview) }
              }
              if (hasUserText(row, "separate preview")) {
                const previewLow = {
                  type: "image" as const,
                  mediaType: png.mimeType,
                  data: png.data,
                  detail: "low" as const,
                }
                return { ...row, content: prependImagePart(row.content, "separate preview", previewLow) }
              }
              return row
            }),
        })
      const makeEditIndependentHook = (
        rowAPreview: "unrelated_url" | "same_payload",
        rowBMode: "preserved_row" | "cloned_row",
      ) =>
        defineHook({
          id: `r26_edit_independent_${rowAPreview}_${rowBMode}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) =>
            rows.map((row) => {
              if (hasUserText(row, "stored photo")) {
                const stored = findRowImages(row).find((part) => part.detail === undefined)
                const highStored =
                  stored === undefined ? undefined : { ...structuredClone(stored), detail: "high" as const }
                row.content =
                  highStored === undefined
                    ? "stored photo"
                    : [{ type: "text" as const, text: "stored photo" }, highStored]
                return row
              }
              if (hasUserText(row, "separate preview")) {
                const defaultPreview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
                const nextContent = [{ type: "text" as const, text: "separate preview" }, defaultPreview]
                if (rowBMode === "preserved_row") {
                  row.content = nextContent
                  return row
                }
                return { role: "user" as const, content: nextContent }
              }
              return row
            }),
        })
      const runIndependentCase = (
        hooks: Parameters<typeof makeLayer>[0]["hooks"],
        withFallback: boolean,
        blindFails: boolean,
      ) =>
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
            yield* appendMessages(id, [
              { role: "user", content: "stored photo", attachments: [ref] },
              { role: "user", content: "separate preview" },
            ])
            yield* sendMessage(id, "inspect", { retries: 0 })
          }).pipe(
            Effect.provide(
              makeLayer({
                provider: primary,
                model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                models,
                hooks,
                prompt: { hooks: hooks?.map((hook) => hook.id) ?? [], includeChat: true },
              }),
            ),
          )
          return { blind: primary.requests[0], vision: vision.requests[0] }
        })

      return Effect.gen(function* () {
        for (const rowAPreview of ["unrelated_url", "same_payload"] as const) {
          for (const rowBMode of ["preserved_row", "cloned_row"] as const) {
            const hooks = [makePrepareIndependentHook(rowAPreview), makeEditIndependentHook(rowAPreview, rowBMode)]
            const solo = yield* runIndependentCase(hooks, false, false)
            const paired = yield* runIndependentCase(hooks, true, true)
            expect.assert(solo.blind && paired.blind && paired.vision)
            expect(paired.blind.messages).toEqual(solo.blind.messages)
            const rowAMsg = paired.blind.messages.find((msg) => hasUserText(msg, "stored photo"))
            const rowBMsg = paired.blind.messages.find((msg) => hasUserText(msg, "separate preview"))
            expect([
              countRequestImages(paired.blind.messages),
              countRequestImages(rowAMsg === undefined ? [] : [rowAMsg]),
              countRequestImages(rowBMsg === undefined ? [] : [rowBMsg]),
              JSON.stringify(paired.blind.messages).includes('"detail":"high"'),
              countRequestImages(paired.vision.messages),
            ]).toEqual([1, 0, 1, false, 2])
          }
        }
      })
    },
  )

  it.effect(
    "does not admit stored descriptors from unrelated-preview rows into global exact matching for newly added previews",
    () => {
      const prepareUnrelatedHook = defineHook({
        id: "r27_prepare_unrelated_url_row",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (!hasUserText(row, "stored photo")) {
              return row
            }
            const urlPreview = {
              type: "image_url" as const,
              image_url: { url: "https://example.com/unrelated.png" },
            }
            return { ...row, content: prependImagePart(row.content, "stored photo", urlPreview) }
          }),
      })
      const makeEditTextOnlyHook = (rowBMode: "preserved_row" | "cloned_row") =>
        defineHook({
          id: `r27_edit_unrelated_and_add_preview_${rowBMode}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) =>
            rows.map((row) => {
              if (hasUserText(row, "stored photo")) {
                const stored = findRowImages(row).find((part) => part.detail === undefined)
                const highStored =
                  stored === undefined ? undefined : { ...structuredClone(stored), detail: "high" as const }
                row.content =
                  highStored === undefined
                    ? "stored photo"
                    : [{ type: "text" as const, text: "stored photo" }, highStored]
                return row
              }
              if (hasUserText(row, "text only row")) {
                const addedPreview = { type: "image" as const, mediaType: png.mimeType, data: png.data }
                const nextContent = [{ type: "text" as const, text: "text only row" }, addedPreview]
                if (rowBMode === "preserved_row") {
                  row.content = nextContent
                  return row
                }
                return { role: "user" as const, content: nextContent }
              }
              return row
            }),
        })
      const runUnrelatedCase = (
        hooks: Parameters<typeof makeLayer>[0]["hooks"],
        withFallback: boolean,
        blindFails: boolean,
      ) =>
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
            yield* appendMessages(id, [
              { role: "user", content: "stored photo", attachments: [ref] },
              { role: "user", content: "text only row" },
            ])
            yield* sendMessage(id, "inspect", { retries: 0 })
          }).pipe(
            Effect.provide(
              makeLayer({
                provider: primary,
                model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                models,
                hooks,
                prompt: { hooks: hooks?.map((hook) => hook.id) ?? [], includeChat: true },
              }),
            ),
          )
          return { blind: primary.requests[0], vision: vision.requests[0] }
        })

      return Effect.gen(function* () {
        for (const rowBMode of ["preserved_row", "cloned_row"] as const) {
          const hooks = [prepareUnrelatedHook, makeEditTextOnlyHook(rowBMode)]
          const solo = yield* runUnrelatedCase(hooks, false, false)
          const paired = yield* runUnrelatedCase(hooks, true, true)
          expect.assert(solo.blind && paired.blind && paired.vision)
          expect(paired.blind.messages).toEqual(solo.blind.messages)
          const rowAMsg = paired.blind.messages.find((msg) => hasUserText(msg, "stored photo"))
          const rowBMsg = paired.blind.messages.find((msg) => hasUserText(msg, "text only row"))
          expect([
            countRequestImages(paired.blind.messages),
            countRequestImages(rowAMsg === undefined ? [] : [rowAMsg]),
            countRequestImages(rowBMsg === undefined ? [] : [rowBMsg]),
            JSON.stringify(paired.blind.messages).includes('"detail":"high"'),
            countRequestImages(paired.vision.messages),
          ]).toEqual([1, 0, 1, false, 2])
        }
      })
    },
  )

  it.effect(
    "accounts for surviving previews across cloned same-context siblings before reserving an exact moved attachment",
    () => {
      const siblingPair = (
        order: "preview_first" | "moved_first",
        previewPart: Record<string, unknown> | undefined,
        movedPart: Record<string, unknown> | undefined,
      ): [LLMMessage, LLMMessage] => {
        const previewSibling: LLMMessage = {
          role: "user",
          content:
            previewPart === undefined ? "separate preview" : [{ type: "text", text: "separate preview" }, previewPart],
        }
        const movedSibling: LLMMessage = {
          role: "user",
          content:
            movedPart === undefined ? "separate preview" : [{ type: "text", text: "separate preview" }, movedPart],
        }
        return order === "preview_first" ? [previewSibling, movedSibling] : [movedSibling, previewSibling]
      }
      const prepareAutoSplitHook = defineHook({
        id: "r27_prepare_sibling_split_auto",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (!hasUserText(row, "stored photo") && !hasUserText(row, "separate preview")) {
              return row
            }
            const label = hasUserText(row, "stored photo") ? "stored photo" : "separate preview"
            const previewLow = {
              type: "image" as const,
              mediaType: png.mimeType,
              data: png.data,
              detail: "low" as const,
            }
            return { ...row, content: prependImagePart(row.content, label, previewLow) }
          }),
      })
      const makeAutoSplitHook = (order: "preview_first" | "moved_first") =>
        defineHook({
          id: `r27_split_same_caption_auto_${order}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) =>
            rows.flatMap((row): LLMMessage[] => {
              if (hasUserText(row, "stored photo")) {
                const imgs = findRowImages(row)
                const lowPreview = imgs.find((part) => part.detail === "low")
                const highPreview =
                  lowPreview === undefined ? undefined : { ...structuredClone(lowPreview), detail: "high" as const }
                return [
                  {
                    role: "user",
                    content:
                      highPreview === undefined
                        ? "stored photo"
                        : [{ type: "text", text: "stored photo" }, highPreview],
                  },
                ]
              }
              if (hasUserText(row, "separate preview")) {
                const storedRow = rows.find((item) => hasUserText(item, "stored photo"))
                const storedA = findRowImages(storedRow).find((part) => part.detail === undefined)
                const [lowB] = findRowImages(row)
                const autoB = lowB === undefined ? undefined : { ...structuredClone(lowB), detail: "auto" as const }
                const movedA = storedA === undefined ? undefined : structuredClone(storedA)
                return siblingPair(order, autoB, movedA)
              }
              return [row]
            }),
        })
      const prepareExactStoredHook = defineHook({
        id: "r27_prepare_sibling_stored_exact",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (!hasUserText(row, "stored photo")) {
              return row
            }
            const [firstStored, secondStored] = findRowImages(row)
            const lowStored = firstStored === undefined ? undefined : { ...firstStored, detail: "low" as const }
            const parts = [lowStored, secondStored].filter((part) => part !== undefined)
            return {
              ...row,
              content:
                parts.length === 0 ? "stored photo" : [{ type: "text" as const, text: "stored photo" }, ...parts],
            }
          }),
      })
      const addExactPreviewsHook = defineHook({
        id: "r27_add_sibling_previews_exact",
        hook: "prefilter_llm_history",
        execute: async (_, rows) =>
          rows.map((row) => {
            if (hasUserText(row, "stored photo")) {
              const previewAuto = {
                type: "image" as const,
                mediaType: png.mimeType,
                data: png.data,
                detail: "auto" as const,
              }
              return { ...row, content: prependImagePart(row.content, "stored photo", previewAuto) }
            }
            if (hasUserText(row, "separate preview")) {
              const previewLow = {
                type: "image" as const,
                mediaType: png.mimeType,
                data: png.data,
                detail: "low" as const,
              }
              return { ...row, content: prependImagePart(row.content, "separate preview", previewLow) }
            }
            return row
          }),
      })
      const makeExactSplitHook = (order: "preview_first" | "moved_first") =>
        defineHook({
          id: `r27_split_same_caption_exact_${order}`,
          hook: "prefilter_llm_history",
          execute: async (_, rows) => {
            const storedImgs = findRowImages(rows.find((row) => hasUserText(row, "stored photo")))
            const autoPreview = storedImgs.find((part) => part.detail === "auto")
            const lowStored = storedImgs.find((part) => part.detail === "low")
            const defaultStored = storedImgs.find((part) => part.detail === undefined)
            const mapped = rows.flatMap((row): LLMMessage[] => {
              if (hasUserText(row, "stored photo")) {
                const highPreview =
                  autoPreview === undefined ? undefined : { ...structuredClone(autoPreview), detail: "high" as const }
                return [
                  {
                    role: "user",
                    content:
                      highPreview === undefined
                        ? "stored photo"
                        : [{ type: "text", text: "stored photo" }, highPreview],
                  },
                ]
              }
              if (hasUserText(row, "separate preview")) {
                const [lowB] = findRowImages(row)
                const keptB = lowB === undefined ? undefined : structuredClone(lowB)
                const movedDefault = defaultStored === undefined ? undefined : structuredClone(defaultStored)
                return siblingPair(order, keptB, movedDefault)
              }
              return [row]
            })
            const movedLow = lowStored === undefined ? undefined : structuredClone(lowStored)
            const movedLowRow: LLMMessage = {
              role: "user",
              content: movedLow === undefined ? "moved low" : [{ type: "text", text: "moved low" }, movedLow],
            }
            return [...mapped, movedLowRow]
          },
        })
      const runSiblingCase = (
        attachmentCount: 1 | 2,
        hooks: Parameters<typeof makeLayer>[0]["hooks"],
        withFallback: boolean,
        blindFails: boolean,
      ) =>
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
            const attachments = attachmentCount === 1 ? [ref] : [ref, ref]
            yield* appendMessages(id, [
              { role: "user", content: "stored photo", attachments },
              { role: "user", content: "separate preview" },
            ])
            yield* sendMessage(id, "inspect", { retries: 0 })
          }).pipe(
            Effect.provide(
              makeLayer({
                provider: primary,
                model: { model: "blind", ...(withFallback ? { fallbacks: ["vision"] } : {}) },
                models,
                hooks,
                prompt: { hooks: hooks?.map((hook) => hook.id) ?? [], includeChat: true },
              }),
            ),
          )
          return { blind: primary.requests[0], vision: vision.requests[0] }
        })

      return Effect.gen(function* () {
        for (const order of ["preview_first", "moved_first"] as const) {
          const autoHooks = [prepareAutoSplitHook, makeAutoSplitHook(order)]
          const soloAuto = yield* runSiblingCase(1, autoHooks, false, false)
          const pairedAuto = yield* runSiblingCase(1, autoHooks, true, true)
          expect.assert(soloAuto.blind && pairedAuto.blind && pairedAuto.vision)
          expect(pairedAuto.blind.messages).toEqual(soloAuto.blind.messages)
          const autoSeparate = pairedAuto.blind.messages.filter((msg) => hasUserText(msg, "separate preview"))
          expect([
            countRequestImages(pairedAuto.blind.messages),
            countRequestImages(autoSeparate),
            JSON.stringify(autoSeparate).includes('"detail":"auto"'),
            countRequestImages(pairedAuto.vision.messages),
          ]).toEqual([2, 1, true, 3])

          const exactHooks = [prepareExactStoredHook, addExactPreviewsHook, makeExactSplitHook(order)]
          const soloExact = yield* runSiblingCase(2, exactHooks, false, false)
          const pairedExact = yield* runSiblingCase(2, exactHooks, true, true)
          expect.assert(soloExact.blind && pairedExact.blind && pairedExact.vision)
          expect(pairedExact.blind.messages).toEqual(soloExact.blind.messages)
          const exactSeparate = pairedExact.blind.messages.filter((msg) => hasUserText(msg, "separate preview"))
          const movedLowMsg = pairedExact.blind.messages.filter((msg) => hasUserText(msg, "moved low"))
          expect([
            countRequestImages(pairedExact.blind.messages),
            countRequestImages(exactSeparate),
            countRequestImages(movedLowMsg),
            JSON.stringify(exactSeparate).includes('"detail":"low"'),
            countRequestImages(pairedExact.vision.messages),
          ]).toEqual([2, 1, 0, true, 4])
        }
      })
    },
  )
})
