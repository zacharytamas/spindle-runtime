import { expect, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { PlatformLive } from "#platform"
import { query, setupWithPrefix, spawn, storeProbe } from "#runtime/test/cli/processes.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"

it.live(
  "review finding 2 the kill-mid-close lane writes no fixture file into its caller's working directory",
  () =>
    Effect.gen(function* () {
      const { db, gate: dir, at } = yield* setupWithPrefix("spindle-close-files-")
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(at("tool-entered-lead"), "preexisting fixture data")
      // An empty gate directory makes the fixture's hold tool write relative to its working directory.
      const lane = yield* spawn(dir, storeProbe, ["subagent-kill-mid-close", "--rounds", "1", "--db", db], {
        env: { SPINDLE_GATE_DIR: "" },
        cwd: dir,
      })
      expect(yield* lane.exit, lane.err.join("\n")).toBe(0)
      expect(yield* fs.readFileString(at("tool-entered-lead"))).toBe("preexisting fixture data")
      expect(yield* fs.exists(at("tool-log"))).toBe(false)
    }).pipe(Effect.timeout("60 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  65_000,
)

it.live(
  "review finding 7 the kill-mid-close lane fails a round whose delivery is not the whole expected message",
  () =>
    Effect.gen(function* () {
      const { db, gate: dir } = yield* setupWithPrefix("spindle-close-verify-")
      // The file's own trigger replaces each delivery's header, so only the verifier can catch it.
      yield* SqlClient.use(
        (sql) => sql`CREATE TRIGGER corrupt_delivery AFTER INSERT ON queue
          WHEN json_extract(NEW.payload, '$.content') LIKE 'Subagent (reference:%'
          BEGIN UPDATE queue SET payload = json_set(payload, '$.content', 'UNRELATED RECORD' ||
            substr(json_extract(payload, '$.content'), instr(json_extract(payload, '$.content'), ')') + 1))
            WHERE seq = NEW.seq; END`,
      ).pipe(Effect.provide(storeAt(db)))
      const lane = yield* spawn(dir, storeProbe, ["subagent-kill-mid-close", "--rounds", "2", "--db", db])
      expect(yield* lane.exit, lane.err.join("\n")).toBe(1)
      expect(lane.out.at(-1)).toBe('{"rounds":2,"everyRoundPassed":false}')
    }).pipe(Effect.timeout("60 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  65_000,
)

it.live(
  "review finding 7 the kill-mid-close lane refuses a round count that is not a positive integer",
  () =>
    Effect.gen(function* () {
      const { gate: dir, at } = yield* setupWithPrefix("spindle-close-rounds-")
      yield* Effect.forEach(
        ["typo", "0", "-1", "1.5"].entries(),
        ([index, rounds]) =>
          Effect.gen(function* () {
            const lane = yield* spawn(dir, storeProbe, [
              "subagent-kill-mid-close",
              "--rounds",
              rounds,
              "--db",
              at(`rounds-${index}.db`),
            ])
            expect(yield* lane.exit, `--rounds ${rounds}`).toBe(1)
            expect(lane.err.join("\n")).toContain("--rounds takes a positive integer")
          }).pipe(Effect.scoped),
        { concurrency: 4, discard: true },
      )
    }).pipe(Effect.timeout("60 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  65_000,
)

it.live(
  "fix round 2 item 5 the kill-mid-close lane refuses a missing or unsafe round count before it starts",
  () =>
    Effect.gen(function* () {
      const { gate: dir, at } = yield* setupWithPrefix("spindle-close-rounds-")
      const fs = yield* FileSystem.FileSystem
      // The missing value comes first, so a lane that ignores it runs one round and fails here quickly.
      yield* Effect.forEach(
        [["--rounds"], ["--rounds", "9007199254740993"], ["--rounds", "9".repeat(310)]].entries(),
        ([index, flags]) =>
          Effect.gen(function* () {
            const caseDb = at(`unsafe-${index}.db`)
            const lane = yield* spawn(dir, storeProbe, ["subagent-kill-mid-close", "--db", caseDb, ...flags])
            expect(yield* lane.exit, flags.join(" ")).toBe(1)
            expect(lane.err.join("\n")).toContain("--rounds takes a positive integer")
            expect(yield* fs.exists(caseDb), "the lane opened no database").toBe(false)
          }).pipe(Effect.scoped),
        { concurrency: 4, discard: true },
      )
    }).pipe(Effect.timeout("60 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  65_000,
)

it.live(
  "fix round 2 item 6 the kill-mid-close lane resolves a relative --db against its caller's directory",
  () =>
    Effect.gen(function* () {
      const { gate: dir, at } = yield* setupWithPrefix("spindle-close-relative-")
      const lane = yield* spawn(dir, storeProbe, ["subagent-kill-mid-close", "--rounds", "1", "--db", "state.db"], {
        cwd: dir,
      })
      expect(yield* lane.exit, lane.err.join("\n")).toBe(0)
      // The round's lead and finisher are in the caller's database, not in a copy under the round's directory.
      expect(yield* query(at("state.db"), "SELECT count(*) AS threads FROM threads")).toEqual([{ threads: 2 }])
    }).pipe(Effect.timeout("60 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  65_000,
)
