import { describe, expect, it } from "@effect/vitest"
import { Cause, ConfigProvider, Effect, Exit, Metric } from "effect"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import type { SetupError } from "#runtime/execution/turn.ts"
import type { Registry } from "#runtime/registry/Registry.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { fromRegistry } from "#runtime/test/execution/config-snapshot-fixtures.ts"
import { checkSnapshotMisses } from "#runtime/test/snapshot-misses.ts"

describe("transaction snapshot misses", () => {
  it.effect("the shared test check fails even if a transaction ignores the lookup defect", () => {
    const name = "NOT_IN_ANY_DEFINITION"
    const config = ConfigProvider.fromEnvRecord({ [name]: "must never be read here" })
    return fromRegistry(
      "Registry.layer",
      { provider: new ScriptedProvider([]) },
      config,
      Effect.gen(function* () {
        const { snapshotEnv } = yield* Effect.promise(() => import("#runtime/execution/config-snapshot.ts"))
        const check = yield* checkSnapshotMisses
        const lookup: Effect.Effect<string | undefined, SetupError, Registry> = snapshotEnv(name)
        let defect: unknown
        yield* ThreadStore.use((threads) =>
          threads.transaction(
            lookup.pipe(
              Effect.tapCause((cause) =>
                Effect.sync(() => {
                  if (Cause.hasDies(cause)) {
                    defect = Cause.squash(cause)
                  }
                }),
              ),
              Effect.ignoreCause,
            ),
          ),
        )
        expect(String(defect)).toContain(name)
        const checked = yield* Effect.exit(check())
        expect.assert(Exit.isFailure(checked))
        expect(String(Cause.squash(checked.cause))).toContain("Snapshot misses inside a transaction")
      }),
    ).pipe(Effect.provideService(Metric.MetricRegistry, new Map()))
  })

  // Audit fix round 1, P2: the teardown check reads the unlabelled series of the default registry.
  it.effect("the shared test check fails for a miss under ambient metric attributes", () => {
    const name = "NOT_IN_ANY_DEFINITION"
    return fromRegistry(
      "Registry.layer",
      { provider: new ScriptedProvider([]) },
      ConfigProvider.fromEnvRecord({ [name]: "must never be read here" }),
      Effect.gen(function* () {
        const { snapshotEnv } = yield* Effect.promise(() => import("#runtime/execution/config-snapshot.ts"))
        const check = yield* checkSnapshotMisses
        yield* ThreadStore.use((threads) => threads.transaction(Effect.ignoreCause(snapshotEnv(name)))).pipe(
          Effect.provideService(Metric.CurrentMetricAttributes, { component: "store" }),
        )
        const checked = yield* Effect.exit(check())
        expect.assert(Exit.isFailure(checked))
        expect(String(Cause.squash(checked.cause))).toContain("Snapshot misses inside a transaction")
        // The miss was made on purpose. Taking it back leaves this test's own teardown check to report any other.
        yield* Metric.update(Metric.counter("spindle.config.snapshot_misses"), -1)
      }),
    )
  })
})
