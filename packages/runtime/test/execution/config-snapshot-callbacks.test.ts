import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineHook, defineTool, type ProviderFactory } from "@standardagents/spec"
import { ConfigProvider, Context, Effect, Layer, Result } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { ok } from "#conformance/scenarios/harness.ts"
import { SqliteLive } from "#platform"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { entries, fromRegistry } from "#runtime/test/execution/config-snapshot-fixtures.ts"
import { settled } from "#runtime/test/execution/tree-fixtures.ts"
import { storeAt, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

// The peer attempts to acquire SQLite's actual lock. This also detects a callback run in a fresh Effect fiber
// which no longer carries the transaction service of its caller.
const lockProbe = (filename: string) =>
  Effect.gen(function* () {
    const peer = Context.get(yield* Layer.build(SqliteLive({ filename })), SqlClient)
    yield* peer`PRAGMA busy_timeout=0`
    const run = Effect.runSyncWith(yield* Effect.context<never>())
    return () => {
      const acquired = run(Effect.result(peer`BEGIN IMMEDIATE`))
      if (Result.isFailure(acquired)) {
        expect(String(acquired.failure.cause.cause)).toMatch(/locked|busy/i)
        return true
      }
      run(peer`ROLLBACK`)
      return false
    }
  })

const callbacks = (record: (kind: string) => void) => {
  const provider = new ScriptedProvider([{ text: "done" }])
  const factory: ProviderFactory = (config, options) => {
    record("factory")
    return provider.factory(config, options)
  }
  const work = defineTool({
    description: "Echo the validated input",
    args: z.object({
      label: z
        .string()
        .refine((value) => {
          record("refinement")
          return value.length > 0
        })
        .overwrite((value) => {
          record("transform")
          return value.toUpperCase()
        })
        .default(() => {
          record("default")
          return "label"
        }),
    }),
    execute: async (_state, args) => {
      record("tool")
      return ok(args.label)
    },
  })
  const birth = defineHook({
    id: "birth",
    hook: "after_thread_created",
    execute: async () => {
      record("hook")
    },
  })
  const answer = defineHandler({
    execute: async () => {
      record("handler")
    },
  })
  return {
    provider,
    model: { provider: factory },
    tools: { work },
    hooks: [birth],
    handlers: { answer },
    agent: { hooks: ["birth"] },
    side: { subagents: [{ agent: "child", immediate: { nameEnv: "DISPLAY" } }] },
    agents: [defineAgent({ name: "child", sideA: { handler: "answer" }, sideB: { human: true } })],
  }
}

for (const entry of entries)
  describe(entry, () => {
    it.effect("runs every kind of definition callback outside the SQLite writer lock", () =>
      withDatabaseFile((filename) =>
        Effect.gen(function* () {
          const locked = yield* lockProbe(filename)
          const observations: Array<{ kind: string; held: boolean }> = []
          const input = callbacks((kind) => observations.push({ kind, held: locked() }))
          const config = ConfigProvider.fromEnvRecord({ DISPLAY: "child title" })
          yield* fromRegistry(
            entry,
            input,
            config,
            Effect.gen(function* () {
              const sql = yield* SqlClient
              expect(locked()).toBe(false)
              expect(yield* sql.withTransaction(Effect.sync(locked))).toBe(true)
              const root = yield* createThread("assistant")
              const [child] = yield* SubagentStore.use((s) => s.list(root.id))
              expect.assert(child)
              yield* settled(child.reference)
              const user = yield* stateAtRest(root.id)
              expect(yield* Effect.promise(() => user.invokeTool("work", { label: "label" }))).toEqual(ok("LABEL"))
              yield* sendMessage(child.reference, "handle this")
              yield* sendMessage(root.id, "answer this")
              const kinds = observations.map((observation) => observation.kind)
              expect(new Set(kinds)).toEqual(
                new Set(["default", "refinement", "transform", "factory", "hook", "tool", "handler"]),
              )
              for (const kind of ["hook", "tool", "handler"])
                expect(kinds.filter((seen) => seen === kind)).toEqual([kind])
              expect(observations.filter((observation) => observation.held)).toEqual([])
            }),
            storeAt(filename),
          )
        }),
      ),
    )
  })
