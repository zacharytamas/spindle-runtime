import { Effect, Metric } from "effect"
import { expect } from "vitest"

const misses = Metric.counter("spindle.config.snapshot_misses")
const count = Effect.map(Metric.value(misses), (state) => state.count)

export const checkSnapshotMisses = Effect.map(
  count,
  (before) => () =>
    Effect.map(count, (after) => {
      expect(after - before, "Snapshot misses inside a transaction").toBe(0)
    }),
)
