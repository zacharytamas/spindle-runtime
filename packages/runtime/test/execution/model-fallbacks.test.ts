import { describe, expect, it } from "@effect/vitest"
import { defineHook, defineModel, ProviderError } from "@standardagents/spec"
import { Effect, Fiber, Result } from "effect"
import { Base64 } from "effect/encoding"
import { png } from "#conformance/fixtures/files/png.ts"
import { gate } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { appendMessages } from "#runtime/scripts/store-fixtures.ts"
import { parseFilePath } from "#runtime/store/file-path.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { external } from "#runtime/store/model.ts"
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
})
