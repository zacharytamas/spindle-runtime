import { Effect } from "effect"
import { beforeEach } from "vitest"
import { checkSnapshotMisses } from "#runtime/test/snapshot-misses.ts"

beforeEach(({ onTestFinished }) => {
  const check = Effect.runSync(checkSnapshotMisses)
  onTestFinished(() => Effect.runSync(check()))
})
