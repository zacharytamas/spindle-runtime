import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { PlatformLive } from "#platform"

describe("retired milestone plans", () => {
  it.effect("forbids docs/plans after #157 moved open work to docs/follow-ups.md", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL("../../../../", import.meta.url))
      const plans = path.join(root, "docs/plans")
      const exists = yield* fs.exists(plans)
      expect(
        exists,
        "docs/plans returned. Put open work in docs/follow-ups.md; do not revive milestone briefs under docs/plans.",
      ).toBe(false)
    }).pipe(Effect.provide(PlatformLive)),
  )
})
