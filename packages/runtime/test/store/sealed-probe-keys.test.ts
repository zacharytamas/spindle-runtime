import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { platformName } from "#platform"
import { storeProbe } from "#runtime/test/cli/processes.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { randomKey } from "#runtime/test/store/sealed-fixtures.ts"
import { launch } from "#runtime/test/store/sealed-process-fixtures.ts"

describe("key settings at probe startup", () => {
  it.live(
    "a store probe refuses an empty key file setting beside an inline key, as the command does",
    () =>
      withDatabaseFile((db) =>
        Effect.gen(function* () {
          const result = yield* launch(platformName, storeProbe, ["write", "--db", db], randomKey(), "")
          expect(result.code, result.err).not.toBe(0)
          expect(result.err).toContain("set SPINDLE_ENCRYPTION_KEY or SPINDLE_ENCRYPTION_KEY_FILE, not both")
          expect(yield* (yield* FileSystem.FileSystem).exists(db)).toBe(false)
        }),
      ),
    15_000,
  )
})
