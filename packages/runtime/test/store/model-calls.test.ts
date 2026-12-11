import { describe, expect, it } from "@effect/vitest"
import { defineModel } from "@standardagents/spec"
import type { ProviderUsage } from "@standardagents/spec"
import { Clock, Effect, Fiber, Layer, Option } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { CurrentTransformer } from "effect/sql/Statement"
import type { Transformer } from "effect/sql/Statement"
import { gate } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { LiveFrames } from "#runtime/execution/live.ts"
import type { LiveSink } from "#runtime/execution/live.ts"
import { computeModelCallCost } from "#runtime/execution/model-call.ts"
import type { ModelPriceRates } from "#runtime/execution/model-call.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage } from "#runtime/execution/trigger.ts"
import { ModelCallStore } from "#runtime/store/ModelCallStore.ts"
import type { CostSource } from "#runtime/store/ModelCallStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { seedChild } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const usage = { promptTokens: 100_000, cachedTokens: 20_000, completionTokens: 10_000, totalTokens: 110_000 }
const rates = { inputPrice: 2, cachedPrice: 1, outputPrice: 5 }
const pricing = { inputPerMillion: 4, cachedInputPerMillion: 3, outputPerMillion: 8 }

describe("per-call USD pricing", () => {
  const cost = (
    name: string,
    fields: Partial<ProviderUsage>,
    model: ModelPriceRates,
    metadata: Record<string, unknown>,
    costUsd: number | null,
    costSource: CostSource | null,
  ) =>
    it(name, () => {
      const result = computeModelCallCost({ ...usage, ...fields }, model, metadata)
      expect(result.costSource).toBe(costSource)
      expect(result.costUsd === null ? null : Number(result.costUsd.toFixed(12))).toBe(costUsd)
    })
  cost(
    "accepts a zero provider bill before metadata and unit rates",
    { cost: 0, pricing },
    rates,
    { generation_cost: 2 },
    0,
    "provider_cost",
  )
  cost("uses a positive provider bill", { cost: 5, pricing }, rates, { total_cost: 7 }, 5, "provider_cost")
  cost(
    "uses generation cost before total cost or unit rates",
    { cost: -1, pricing },
    rates,
    { generation_cost: 0, total_cost: 3 },
    0,
    "metadata",
  )
  cost("uses total cost without generation cost", { cost: Infinity, pricing }, rates, { total_cost: 8 }, 8, "metadata")
  cost(
    "uses distinct provider rates for uncached, cached and output tokens",
    { pricing },
    rates,
    {},
    0.46,
    "provider_pricing",
  )
  cost(
    "uses provider input rate for cached tokens before static cached price",
    { pricing: { inputPerMillion: 4 } },
    rates,
    {},
    0.45,
    "provider_pricing",
  )
  cost(
    "uses static cached and input rates with provider output",
    { pricing: { outputPerMillion: 8 } },
    rates,
    {},
    0.26,
    "provider_pricing",
  )
  cost(
    "uses static input rate when no cached rate exists",
    {},
    { inputPrice: 2, outputPrice: 5 },
    {},
    0.25,
    "static_model",
  )
  cost(
    "clamps cached tokens to the prompt count",
    { cachedTokens: 120_000 },
    { cachedPrice: 1, outputPrice: 5 },
    {},
    0.15,
    "static_model",
  )
  cost(
    "ignores nonfinite and negative expensive-channel data",
    {
      cost: Number.NaN,
      pricing: { inputPerMillion: -1, outputPerMillion: Infinity, cachedInputPerMillion: Number.NaN },
    },
    rates,
    { total_cost: -1 },
    0.23,
    "static_model",
  )
  cost(
    "ignores a provider rate for an unused component",
    { completionTokens: 0, pricing: { outputPerMillion: 9 } },
    { inputPrice: 2 },
    {},
    0.2,
    "static_model",
  )
  cost(
    "charges zero for a free rate on a used component",
    { promptTokens: 0, cachedTokens: 0, pricing: { outputPerMillion: 0 } },
    {},
    {},
    0,
    "provider_pricing",
  )
  cost(
    "requires no rates for an empty call",
    { promptTokens: 0, cachedTokens: 0, completionTokens: 0, totalTokens: 0 },
    {},
    {},
    0,
    "static_model",
  )
  cost("refuses a partial bill without an uncached input rate", {}, { cachedPrice: 1, outputPrice: 5 }, {}, null, null)
  cost(
    "refuses a partial bill without a cached or ordinary input rate",
    { cachedTokens: usage.promptTokens },
    { outputPrice: 5 },
    {},
    null,
    null,
  )
  cost(
    "refuses a partial bill without a usable output rate",
    { pricing: { inputPerMillion: 4 } },
    { outputPrice: -1 },
    { generation_cost: Infinity },
    null,
    null,
  )
})

const entry = (threadId: string, id = "call") => ({
  id,
  threadId,
  flowId: `flow-${threadId}`,
  step: 1,
  attempt: 1,
  candidateIndex: 0,
  providerName: "backend",
  modelId: "native",
  modelDefinition: "main",
})
const fresh = () => ThreadStore.use((store) => store.createThread({ agentId: "assistant" }))

describe("model call store", () => {
  for (const source of ["provider_cost", "static_model", "provider_pricing", null] as const) {
    for (const metadataFirst of [true, false]) {
      it.effect(`merges ${source} with metadata arriving ${metadataFirst ? "first" : "last"}`, () =>
        Effect.gen(function* () {
          const { id } = yield* fresh()
          const store = yield* ModelCallStore
          const row = entry(id)
          expect(yield* store.recordAttempt(row)).toBe(true)
          const settle = store.settleAttempt(row.id, {
            status: "succeeded",
            costUsd: source && 2,
            costSource: source,
            completionTokens: 4,
          })
          const metadata = store.updateMetadata(row.id, {
            metadata: { total_cost: 6 },
            costUsd: 6,
            costSource: "metadata",
          })
          for (const update of metadataFirst ? [metadata, settle] : [settle, metadata]) {
            expect(yield* update).toBe(true)
          }
          const calls = yield* store.listByThread(id)
          expect(calls).toMatchObject([
            {
              status: "succeeded",
              metadata: { total_cost: 6 },
              completionTokens: 4,
              costUsd: source === "provider_cost" ? 2 : 6,
              costSource: source === "provider_cost" ? source : "metadata",
            },
          ])
          expect(yield* store.listByFlow(row.flowId)).toEqual(calls)
          expect(yield* store.listByFlow("absent")).toEqual([])
          expect(yield* store.listByThread("absent")).toEqual([])
        }).pipe(Effect.provide(inMemory)),
      )
    }
  }
  for (const state of ["missing", "deleting", "purged"] as const) {
    it.effect(`drops writes for a ${state} thread`, () =>
      Effect.gen(function* () {
        const { id } = yield* fresh()
        const store = yield* ModelCallStore
        const sql = yield* SqlClient
        const row = entry(id)
        if (state === "missing") {
          yield* sql`DELETE FROM threads WHERE id=${id}`
        } else {
          expect(yield* store.recordAttempt(row)).toBe(true)
          yield* state === "purged"
            ? sql`UPDATE threads SET purged_at=1 WHERE id=${id}`
            : sql`UPDATE threads SET deleting_at=1 WHERE id=${id}`
        }
        const snapshot = sql`SELECT * FROM model_calls WHERE thread_id=${id}`
        const before = yield* snapshot
        expect(yield* store.recordAttempt(entry(id, "late"))).toBe(false)
        expect(yield* store.settleAttempt(row.id, { threadId: id, status: "succeeded" })).toBe(false)
        expect(yield* store.updateMetadata(row.id, { threadId: id, metadata: { total_cost: 10 } })).toBe(false)
        expect(yield* snapshot).toEqual(before)
      }).pipe(Effect.provide(inMemory)),
    )
  }
  for (const operation of ["record", "settle", "metadata"] as const) {
    it.effect(`rechecks liveness at the write boundary of ${operation}`, () =>
      Effect.gen(function* () {
        const { id } = yield* fresh()
        const store = yield* ModelCallStore
        const sql = yield* SqlClient
        if (operation !== "record") {
          yield* store.recordAttempt(entry(id))
        }
        const writes = {
          record: store.recordAttempt(entry(id)),
          settle: store.settleAttempt("call", { threadId: id, status: "succeeded" }),
          metadata: store.updateMetadata("call", { threadId: id, metadata: { late: true } }),
        }
        const snapshot = sql`SELECT * FROM model_calls WHERE thread_id=${id}`
        const before = yield* snapshot
        let marked = false
        // Interpose after any optimistic reads, at the first locked statement or single-statement write.
        const mark: Transformer = (statement) =>
          Effect.gen(function* () {
            const locked = Option.isSome(yield* Effect.serviceOption(sql.transactionService))
            if (!marked && (locked || /(?:INSERT INTO|UPDATE)\s+model_calls/iu.test(statement.compile()[0]))) {
              marked = true
              yield* Effect.orDie(sql`UPDATE threads SET deleting_at=1 WHERE id=${id}`)
            }
            return statement
          })
        expect(yield* writes[operation].pipe(Effect.provideService(CurrentTransformer, mark))).toBe(false)
        expect(marked).toBe(true)
        expect(yield* snapshot).toEqual(before)
      }).pipe(Effect.provide(inMemory)),
    )
  }
  for (const target of ["root", "child"] as const) {
    it.effect(`purges model calls on ${target} deletion including a late metadata update`, () =>
      Effect.gen(function* () {
        const { id: root } = yield* fresh()
        const { id: child } = yield* seedChild(root)
        const store = yield* ModelCallStore
        const threads = yield* ThreadStore
        const sql = yield* SqlClient
        for (const id of [root, child]) {
          expect(yield* store.recordAttempt(entry(id, id))).toBe(true)
        }
        const id = target === "root" ? root : child
        const members = yield* threads.markDeletion(id, Effect.void)
        yield* threads.purgeDeletion(id, members)
        expect(yield* store.updateMetadata(child, { threadId: child, metadata: { late: true } })).toBe(false)
        expect(yield* sql`SELECT id FROM model_calls`).toEqual(target === "root" ? [] : [{ id: root }])
        expect(yield* sql`SELECT id FROM threads WHERE purged_at IS NOT NULL`).toEqual(
          target === "root" ? [] : [{ id: child }],
        )
      }).pipe(Effect.provide(inMemory)),
    )
  }

  it.effect("redacts structured and text columns before SQLite stores them", () =>
    Effect.gen(function* () {
      const { id } = yield* fresh()
      const secret = "sensitive-tool-value"
      const secrets = new Set([secret])
      const store = yield* ModelCallStore
      yield* store.recordAttempt(entry(id))
      yield* store.settleAttempt("call", {
        status: "rejected",
        rejected: secret,
        error: { message: `error ${secret}` },
        secrets,
        providerTools: [{ id: "remote", name: "search", status: "completed", result: { output: secret } }],
        providerToolsCount: 1,
      })
      yield* store.updateMetadata("call", { metadata: { detail: secret }, metadataError: secret, secrets })
      const [row] =
        yield* (yield* SqlClient)`SELECT error_json, rejected, metadata_json, metadata_error, provider_tools_json FROM model_calls`
      expect.assert(row)
      for (const value of Object.values(row)) {
        expect(value).toEqual(expect.stringContaining("[redacted]"))
        expect(value).not.toContain(secret)
      }
    }).pipe(Effect.provide(inMemory)),
  )

  it.live(
    "commits the running attempt before dispatch, joins both metadata lookups and survives a supervisor restart",
    () =>
      withDatabaseFile((filename) => {
        const dispatch = gate()
        const primaryReply = gate()
        const fetching = gate()
        const metadataReply = gate()
        const primary = new ScriptedProvider(
          [
            async () => {
              dispatch.release()
              await primaryReply.opened
              return { text: " " }
            },
          ],
          { getResponseMetadata: async () => ({ generation_cost: 3, origin: "primary" }) },
        )
        const backup = new ScriptedProvider([{ text: "delivered" }], {
          getResponseMetadata: async () => {
            fetching.release()
            await metadataReply.opened
            return { total_cost: 4, origin: "backup" }
          },
        })
        const fixture = {
          provider: primary,
          model: { fallbacks: ["backup"] },
          models: [defineModel({ name: "backup", model: "alternate", provider: backup.factory })],
        }
        return Effect.gen(function* () {
          const id = yield* Effect.gen(function* () {
            const thread = yield* createThread("assistant")
            const run = yield* Effect.forkChild(sendMessage(thread.id, "go", { retries: 0 }))
            try {
              yield* Effect.raceFirst(
                Effect.promise(() => dispatch.opened),
                Fiber.join(run),
              )
              expect(yield* (yield* ModelCallStore).listByThread(thread.id)).toMatchObject([
                { status: "running", modelDefinition: "scripted" },
              ])
              primaryReply.release()
              yield* Effect.raceFirst(
                Effect.promise(() => fetching.opened),
                Fiber.join(run),
              )
              expect(backup.requests).toHaveLength(1)
              expect(run.pollUnsafe()).toBeUndefined()
            } finally {
              primaryReply.release()
              metadataReply.release()
            }
            const { outcome } = yield* Fiber.join(run)
            expect(outcome).toMatchObject({
              steps: 1,
              modelCalls: [{ metadata: { origin: "primary" } }, { metadata: { origin: "backup" } }],
            })
            return thread.id
          }).pipe(Effect.provide(makeLayer(fixture, { filename })))
          const rows = yield* ModelCallStore.use((store) => store.listByThread(id)).pipe(
            Effect.provide(makeLayer(fixture, { filename })),
          )
          expect(rows.toSorted((a, b) => a.candidateIndex - b.candidateIndex)).toMatchObject([
            {
              status: "rejected",
              modelDefinition: "scripted",
              costUsd: 3,
              costSource: "metadata",
              metadata: { origin: "primary" },
            },
            {
              status: "succeeded",
              modelDefinition: "backup",
              costUsd: 4,
              costSource: "metadata",
              metadata: { origin: "backup" },
            },
          ])
        })
      }),
  )

  it.effect("redacts providerName and toJSON metadata objects in SQLite model_calls", () => {
    const secret = "metadata-url-secret-9"
    const provider = new ScriptedProvider([{ text: "done" }], {
      name: `prov-${secret}`,
      getResponseMetadata: async () => ({ link: new URL(`https://example.test/?k=${secret}`) as unknown }),
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant", { env: { THREAD_SECRET: secret } })
      const { outcome } = yield* sendMessage(id, "go", { retries: 0 })
      expect(outcome).toMatchObject({ status: "idle", steps: 1 })
      const [row] = yield* (yield* SqlClient)<{
        provider_name: string
        metadata_json: string | null
      }>`SELECT provider_name, metadata_json FROM model_calls WHERE thread_id = ${id}`
      expect.assert(row)
      expect(row.provider_name).toBe("prov-[redacted]")
      expect(row.metadata_json).toContain("[redacted]")
      expect(row.provider_name).not.toContain(secret)
      expect(row.metadata_json).not.toContain(secret)
    }).pipe(Effect.provide(makeLayer({ provider })))
  })

  it.effect("propagates SQLite insert errors without dispatching or falling back", () => {
    const provider = new ScriptedProvider([{ text: "never reached" }])
    const backup = new ScriptedProvider([{ text: "never reached" }])
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const sql = yield* SqlClient
      yield* sql`CREATE TRIGGER block_model_calls BEFORE INSERT ON model_calls
        BEGIN SELECT RAISE(ABORT, 'blocked'); END`
      const { outcome } = yield* sendMessage(id, "go", { retries: 0 })
      expect(outcome).toMatchObject({ status: "failed", steps: 0 })
      expect(provider.requests).toHaveLength(0)
      expect(backup.requests).toHaveLength(0)
      expect(yield* sql`SELECT id FROM model_calls WHERE thread_id = ${id}`).toEqual([])
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          model: { fallbacks: ["backup"] },
          models: [defineModel({ name: "backup", model: "backup", provider: backup.factory })],
        }),
      ),
    )
  })

  it.effect("settles a model_calls row as error when interrupted while opening the live draft", () => {
    const entered = gate()
    const provider = new ScriptedProvider([])
    const sink: LiveSink = {
      live: true,
      publish: (_threadId, frame) =>
        frame.kind === "draft" && frame.message.status !== "failed"
          ? Effect.andThen(Effect.sync(entered.release), Effect.never)
          : Effect.void,
      event: () => undefined,
      announce: () => Effect.void,
      flush: () => Effect.void,
    }
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const run = yield* Effect.forkChild(sendMessage(id, "go", { retries: 0 }))
      yield* Effect.raceFirst(
        Effect.promise(() => entered.opened),
        Fiber.join(run),
      )
      const sql = yield* SqlClient
      expect(yield* sql`SELECT status FROM model_calls WHERE thread_id = ${id}`).toEqual([{ status: "running" }])
      yield* (yield* ThreadSupervisor).abort(id)
      const { outcome } = yield* Fiber.join(run)
      expect(outcome?.steps).toBe(0)
      expect(provider.requests).toHaveLength(0)
      expect(yield* sql`SELECT status FROM model_calls WHERE thread_id = ${id}`).toEqual([{ status: "error" }])
    }).pipe(Effect.provide(makeLayer({ provider })), Effect.provideService(LiveFrames, sink))
  })

  for (const supportsStreaming of [true, false] as const) {
    it.effect(`records finishReason error usage, billing and metadata for streaming=${supportsStreaming}`, () => {
      const provider = new ScriptedProvider(
        [
          {
            text: "partial",
            finishReason: "error",
            usage: { promptTokens: 11, completionTokens: 4, totalTokens: 15, cost: 0.25 },
          },
        ],
        { getResponseMetadata: async () => ({ receipt: "err-receipt" }) },
      )
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const { outcome } = yield* sendMessage(id, "go", { retries: 0 })
        expect(outcome).toMatchObject({ status: "failed", steps: 0 })
        expect(yield* (yield* ModelCallStore).listByThread(id)).toMatchObject([
          {
            status: "error",
            finishReason: "error",
            promptTokens: 11,
            completionTokens: 4,
            totalTokens: 15,
            costUsd: 0.25,
            costSource: "provider_cost",
            metadata: { receipt: "err-receipt" },
          },
        ])
      }).pipe(Effect.provide(makeLayer({ provider, model: { capabilities: { supportsStreaming } } })))
    })
  }

  it.live("completes deletion promptly after aborting pending response metadata", () => {
    const fetching = gate()
    const cleanup = gate()
    let aborted = false
    const provider = new ScriptedProvider([{ text: "done" }], {
      getResponseMetadata: (_summary, signal) =>
        new Promise((resolve) => {
          fetching.release()
          const finish = () => resolve({ late: true })
          if (signal?.aborted) {
            aborted = true
            finish()
            return
          }
          signal?.addEventListener(
            "abort",
            () => {
              aborted = true
              finish()
            },
            { once: true },
          )
          void cleanup.opened.then(finish)
        }),
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const run = yield* Effect.forkChild(sendMessage(id, "go", { retries: 0 }))
      try {
        yield* Effect.raceFirst(
          Effect.promise(() => fetching.opened),
          Fiber.join(run),
        )
        const startedAt = yield* Clock.currentTimeMillis
        yield* (yield* ThreadSupervisor).deleteThread(id, { streams: { quiesce: () => Effect.void } })
        expect((yield* Clock.currentTimeMillis) - startedAt).toBeLessThan(1500)
        yield* Fiber.join(run)
        expect(aborted).toBe(true)
        expect(yield* (yield* SqlClient)`SELECT id FROM model_calls WHERE thread_id = ${id}`).toEqual([])
      } finally {
        cleanup.release()
      }
    }).pipe(Effect.provide(makeLayer({ provider })))
  })

  it.effect("never leaves a running row when aborted while settlement is waiting to write", () => {
    const enteredSettle = gate()
    const provider = new ScriptedProvider([{ text: "done" }])
    let blockedOnce = false
    const stores = Layer.provideMerge(
      Layer.effect(
        ModelCallStore,
        ModelCallStore.use((store) =>
          Effect.succeed({
            ...store,
            settleAttempt: (callId, update) =>
              Effect.gen(function* () {
                if (!blockedOnce) {
                  blockedOnce = true
                  enteredSettle.release()
                  return yield* Effect.never
                }
                return yield* store.settleAttempt(callId, update)
              }),
          }),
        ),
      ),
      inMemory,
    )
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const run = yield* Effect.forkChild(sendMessage(id, "go", { retries: 0 }))
      yield* Effect.raceFirst(
        Effect.promise(() => enteredSettle.opened),
        Fiber.join(run),
      )
      yield* (yield* ThreadSupervisor).abort(id)
      yield* Fiber.join(run)
      const rows = yield* (yield* SqlClient)<{
        status: string
      }>`SELECT status FROM model_calls WHERE thread_id = ${id}`
      expect(rows).toEqual([{ status: "error" }])
    }).pipe(Effect.provide(makeLayer({ provider }, { stores })))
  })

  it.effect("does not dispatch and settles row as error after graceful stop during live draft opening", () => {
    const draftOpening = gate()
    const releaseDraft = gate()
    const provider = new ScriptedProvider([{ text: "never sent" }])
    const sink: LiveSink = {
      live: true,
      publish: (_threadId, frame) =>
        frame.kind === "draft" && frame.message.status !== "failed"
          ? Effect.andThen(
              Effect.sync(draftOpening.release),
              Effect.promise(() => releaseDraft.opened),
            )
          : Effect.void,
      event: () => undefined,
      announce: () => Effect.void,
      flush: () => Effect.void,
    }
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const run = yield* Effect.forkChild(sendMessage(id, "go", { retries: 0 }))
      try {
        yield* Effect.raceFirst(
          Effect.promise(() => draftOpening.opened),
          Fiber.join(run),
        )
        expect(yield* (yield* ThreadSupervisor).stop(id)).toBe(true)
      } finally {
        releaseDraft.release()
      }
      const { outcome } = yield* Fiber.join(run)
      expect(outcome?.steps).toBe(0)
      expect(provider.requests).toHaveLength(0)
      const rows = yield* (yield* SqlClient)<{ status: string }>`SELECT status FROM model_calls WHERE thread_id = ${id}`
      expect(rows).toEqual([{ status: "error" }])
    }).pipe(Effect.provide(makeLayer({ provider })), Effect.provideService(LiveFrames, sink))
  })

  it.effect("retains providerTools across settlement retry when the first settleAttempt fails", () => {
    const remoteTool = { name: "web_search", id: "remote-retry-1", status: "completed" as const }
    const provider = new ScriptedProvider([
      {
        chunks: [
          { type: "provider-tool-done", tool: remoteTool },
          { type: "finish", finishReason: "error", usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 } },
        ],
      },
    ])
    let failedOnce = false
    const stores = Layer.provideMerge(
      Layer.effect(
        ModelCallStore,
        ModelCallStore.use((store) =>
          Effect.succeed({
            ...store,
            settleAttempt: (callId, update) => {
              if (!failedOnce) {
                failedOnce = true
                return Effect.fail(new SqlError({ reason: new UnknownError({ cause: "transient settle failure" }) }))
              }
              return store.settleAttempt(callId, update)
            },
          }),
        ),
      ),
      inMemory,
    )
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(id, "go", { retries: 0 })
      expect(outcome).toMatchObject({ status: "failed", steps: 0 })
      expect(failedOnce).toBe(true)
      expect(yield* (yield* ModelCallStore).listByThread(id)).toMatchObject([
        {
          status: "error",
          finishReason: "error",
          providerToolsCount: 1,
          providerTools: [remoteTool],
        },
      ])
    }).pipe(Effect.provide(makeLayer({ provider }, { stores })))
  })

  it.effect("retains providerTools when aborted during draft flush before settlement caches the response", () => {
    const remoteTool = { name: "web_search", id: "remote-flush-1", status: "completed" as const }
    const heldSecret = "redactor-secret-9"
    const flushing = gate()
    const provider = new ScriptedProvider([
      {
        chunks: [
          { type: "content-delta", delta: "redactor" },
          { type: "provider-tool-done", tool: remoteTool },
          { type: "finish", finishReason: "stop", usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 } },
        ],
      },
    ])
    const sink: LiveSink = {
      live: true,
      publish: (_threadId, frame) =>
        frame.kind === "chunk" ? Effect.andThen(Effect.sync(flushing.release), Effect.never) : Effect.void,
      event: () => undefined,
      announce: () => Effect.void,
      flush: () => Effect.void,
    }
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const run = yield* Effect.forkChild(sendMessage(id, "go", { retries: 0, secrets: new Set([heldSecret]) }))
      yield* Effect.raceFirst(
        Effect.promise(() => flushing.opened),
        Fiber.join(run),
      )
      expect(yield* (yield* ThreadSupervisor).abort(id)).toBeDefined()
      yield* Fiber.join(run)
      expect(yield* (yield* ModelCallStore).listByThread(id)).toMatchObject([
        {
          status: "error",
          finishReason: "stop",
          totalTokens: 7,
          providerToolsCount: 1,
          providerTools: [remoteTool],
        },
      ])
    }).pipe(Effect.provide(makeLayer({ provider })), Effect.provideService(LiveFrames, sink))
  })

  it.effect("keeps raw providerToolResults out of RunOutcome while redacting SQLite model_calls rows", () => {
    const toolSecret = "provider-tool-secret-9"
    const rawTool = {
      name: "web_search",
      id: "remote-secret-1",
      status: "completed" as const,
      result: { output: toolSecret },
    }
    const provider = new ScriptedProvider([
      {
        chunks: [
          { type: "content-delta", delta: "done" },
          { type: "provider-tool-done", tool: rawTool },
          { type: "finish", finishReason: "stop", usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 } },
        ],
      },
    ])
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(id, "go", { retries: 0, secrets: new Set([toolSecret]) })
      expect(outcome).toMatchObject({ status: "idle", steps: 1 })
      expect(JSON.stringify(outcome)).not.toContain(toolSecret)
      const [firstCall] = outcome?.modelCalls ?? []
      expect.assert(firstCall)
      expect("providerToolResults" in firstCall).toBe(false)
      const [row] = yield* (yield* ModelCallStore).listByThread(id)
      expect.assert(row)
      expect(row.providerToolsCount).toBe(1)
      expect(JSON.stringify(row.providerTools)).toContain("[redacted]")
      expect(JSON.stringify(row.providerTools)).not.toContain(toolSecret)
    }).pipe(Effect.provide(makeLayer({ provider })))
  })

  it.effect("redacts secrets in usage.provider and error.origin in RunOutcome", () => {
    const providerSecret = "provider-origin-secret-9"
    const successProvider = new ScriptedProvider([
      {
        chunks: [
          { type: "content-delta", delta: "ok" },
          {
            type: "finish",
            finishReason: "stop",
            usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6, provider: `upstream:${providerSecret}` },
          },
        ],
      },
    ])
    const failureProvider = new ScriptedProvider([
      {
        reject: Object.assign(new Error(`failed at ${providerSecret}`), {
          code: "invalid_request",
          origin: `provider:${providerSecret}`,
          upstream: `edge:${providerSecret}`,
        }),
      },
    ])
    return Effect.gen(function* () {
      const okOutcome = yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        return (yield* sendMessage(id, "go", { retries: 0, secrets: new Set([providerSecret]) })).outcome
      }).pipe(Effect.provide(makeLayer({ provider: successProvider })))
      expect.assert(okOutcome)
      expect(JSON.stringify(okOutcome)).not.toContain(providerSecret)
      expect(okOutcome.modelCalls[0]?.usage?.provider).toBe("upstream:[redacted]")

      const failOutcome = yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        return (yield* sendMessage(id, "go", { retries: 0, secrets: new Set([providerSecret]) })).outcome
      }).pipe(Effect.provide(makeLayer({ provider: failureProvider })))
      expect.assert(failOutcome)
      expect(JSON.stringify(failOutcome)).not.toContain(providerSecret)
      expect(failOutcome.error?.origin).toBe("provider:[redacted]")
      expect(failOutcome.modelCalls[0]?.error?.origin).toBe("provider:[redacted]")
    })
  })

  it.effect("persists completed provider-tool receipt when a streamed attempt later emits an error chunk", () => {
    const toolSecret = "stream-error-tool-secret-9"
    const rawTool = {
      name: "web_search",
      id: "remote-partial-1",
      status: "completed" as const,
      result: { output: toolSecret },
    }
    const provider = new ScriptedProvider([
      {
        chunks: [
          { type: "provider-tool-done", tool: rawTool },
          { type: "error", error: `upstream ${toolSecret}`, code: "server_error" },
        ],
      },
    ])
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(id, "go", { retries: 0, secrets: new Set([toolSecret]) })
      expect(outcome).toMatchObject({ status: "failed" })
      expect(JSON.stringify(outcome)).not.toContain(toolSecret)
      const [firstCall] = outcome?.modelCalls ?? []
      expect.assert(firstCall)
      expect(firstCall.providerTools).toBe(1)
      expect("providerToolResults" in firstCall).toBe(false)
      const [row] = yield* (yield* ModelCallStore).listByThread(id)
      expect.assert(row)
      expect(row.status).toBe("error")
      expect(row.providerToolsCount).toBe(1)
      expect(JSON.stringify(row.providerTools)).toContain("[redacted]")
      expect(JSON.stringify(row.providerTools)).not.toContain(toolSecret)
    }).pipe(Effect.provide(makeLayer({ provider })))
  })

  it.effect("does not restore raw provider text from malformed numeric usage or pricing fields in RunOutcome", () => {
    const usageSecret = "malformed-usage-pricing-secret-9"
    const malformedUsage = {
      promptTokens: usageSecret,
      completionTokens: 2,
      totalTokens: 6,
      reasoningTokens: "unavailable",
      cachedTokens: usageSecret,
      cost: "unavailable",
      note: usageSecret,
      pricing: {
        inputPerMillion: "unavailable",
        cachedInputPerMillion: usageSecret,
        outputPerMillion: 5,
        currency: usageSecret,
      },
    } as unknown as ProviderUsage
    const provider = new ScriptedProvider([
      {
        chunks: [
          { type: "content-delta", delta: "ok" },
          {
            type: "finish",
            finishReason: "stop",
            usage: malformedUsage,
          },
        ],
      },
    ])
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(id, "go", { retries: 0, secrets: new Set([usageSecret]) })
      expect(outcome?.status).toBe("idle")
      expect(JSON.stringify(outcome)).not.toContain(usageSecret)
      expect(JSON.stringify(outcome)).not.toContain("unavailable")
      const [call] = outcome?.modelCalls ?? []
      expect.assert(call?.usage)
      expect(call.usage).toEqual({
        promptTokens: 0,
        completionTokens: 2,
        totalTokens: 6,
        note: "[redacted]",
        pricing: { outputPerMillion: 5, currency: "[redacted]" },
      })
      expect(Object.keys(call.usage).toSorted()).toEqual([
        "completionTokens",
        "note",
        "pricing",
        "promptTokens",
        "totalTokens",
      ])
      expect(Object.keys(call.usage.pricing ?? {}).toSorted()).toEqual(["currency", "outputPerMillion"])
    }).pipe(Effect.provide(makeLayer({ provider })))
  })

  it.effect("omits non-plain pricing values such as typed arrays from RunOutcome", () => {
    const usageSecret = "non-plain-pricing-secret-9"
    const malformedUsage = {
      promptTokens: 4,
      completionTokens: 2,
      totalTokens: 6,
      provider: 123,
      note: usageSecret,
      pricing: new Uint8Array([7, 9]),
    } as unknown as ProviderUsage
    const provider = new ScriptedProvider([
      {
        chunks: [
          { type: "content-delta", delta: "ok" },
          {
            type: "finish",
            finishReason: "stop",
            usage: malformedUsage,
          },
        ],
      },
    ])
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(id, "go", { retries: 0, secrets: new Set([usageSecret]) })
      expect(outcome?.status).toBe("idle")
      expect(JSON.stringify(outcome)).not.toContain(usageSecret)
      const [call] = outcome?.modelCalls ?? []
      expect.assert(call?.usage)
      expect(call.usage).toEqual({
        promptTokens: 4,
        completionTokens: 2,
        totalTokens: 6,
        note: "[redacted]",
      })
      expect(Object.hasOwn(call.usage, "pricing")).toBe(false)
      expect(Object.hasOwn(call.usage, "provider")).toBe(false)
    }).pipe(Effect.provide(makeLayer({ provider })))
  })
})
