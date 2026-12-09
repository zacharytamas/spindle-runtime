import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { platformName } from "#platform"
import { storeProbe } from "#runtime/test/cli/processes.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { randomKey, raw } from "#runtime/test/store/sealed-fixtures.ts"
import { launch } from "#runtime/test/store/sealed-process-fixtures.ts"

// Quality review finding 2: a probe reads the two key settings as a command does (sealed-keys.test.ts). Bun prints a
// tagged error's stack without its message, so the test reads the exit code and the schema, not the reason.
describe("key settings at probe startup", () => {
  it.live(
    "a store probe refuses an empty key file setting beside an inline key, as the command does",
    () =>
      withDatabaseFile((db) =>
        Effect.gen(function* () {
          const result = yield* launch(platformName, storeProbe, ["write", "--db", db], randomKey(), "")
          expect(result.code, result.err).not.toBe(0)
          expect(yield* raw(db, (sql) => sql`SELECT name FROM sqlite_schema`)).toStrictEqual([])
        }),
      ),
    15_000,
  )
})
