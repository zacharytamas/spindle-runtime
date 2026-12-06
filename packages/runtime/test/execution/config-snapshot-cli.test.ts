import { describe, expect, it } from "@effect/vitest"
import { Cause, ConfigProvider, Effect, Exit, Metric } from "effect"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { openDatabase } from "#runtime/cli/shared.ts"
import { instanceEnv } from "#runtime/execution/config-snapshot.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { fromRegistry, onDisk } from "#runtime/test/execution/config-snapshot-fixtures.ts"
import { checkSnapshotMisses } from "#runtime/test/snapshot-misses.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

// Audit fix round 1, P1: the CLI opens its stores with `openDatabase`, so its callers hold no SqlClient.

describe("the CLI's database layer", () => {
  it.effect("a transaction reads a name outside the snapshot as a recorded miss, never from the provider", () => {
    const reads: string[] = []
    const config = ConfigProvider.make((path) => {
      reads.push(path.join("."))
      return Effect.succeed(ConfigProvider.makeValue("live value"))
    })
    return withDatabaseFile((filename) =>
      onDisk(
        "commandRegistry",
        { provider: new ScriptedProvider([]) },
        config,
        Effect.gen(function* () {
          const check = yield* checkSnapshotMisses
          const startup = reads.length
          const read = yield* Effect.exit(ThreadStore.use((store) => store.transaction(instanceEnv("UNLISTED_NAME"))))
          expect.assert(Exit.isFailure(read))
          expect(String(Cause.squash(read.cause))).toContain("UNLISTED_NAME")
          expect(reads.slice(startup)).toEqual([])
          expect(Exit.isFailure(yield* Effect.exit(check()))).toBe(true)
        }),
        openDatabase(filename),
      ),
    ).pipe(Effect.provideService(Metric.MetricRegistry, new Map()))
  })

  it.effect("a handle made inside a store transaction reads an undeclared name live after the commit", () =>
    fromRegistry(
      "Registry.layer",
      { provider: new ScriptedProvider([]) },
      ConfigProvider.fromEnvRecord({ UNDECLARED_LIVE: "live value" }),
      Effect.gen(function* () {
        const root = yield* createThread("assistant")
        const handle = yield* ThreadStore.use((store) => store.transaction(stateAtRest(root.id)))
        expect.assert(handle.instanceEnv)
        const read = handle.instanceEnv
        expect(yield* Effect.promise(() => read("UNDECLARED_LIVE"))).toBe("live value")
      }),
    ),
  )
})
