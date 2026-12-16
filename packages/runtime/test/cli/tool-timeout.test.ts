import { expect, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { PlatformLive, SqliteLive } from "#platform"
import { exists, queueFixtureArgs as project, query, setup, spindle, threadIn } from "#runtime/test/cli/processes.ts"
import { openPreM4 } from "#runtime/test/store/pre-m4-fixture.ts"

it.live(
  "run, send and chat reject invalid tool limits before starting with one diagnostic and exit 1",
  () =>
    Effect.gen(function* () {
      const { gate, db, at } = yield* setup
      const fs = yield* FileSystem.FileSystem
      const script = at("reply.json")
      yield* fs.writeFileString(script, JSON.stringify({ responses: [{ text: "ready" }] }))
      const flags = [...project, "--db", db, "--script", script]
      const seed = yield* spindle(gate, ["run", "assistant", "-m", "go", ...flags])
      expect(yield* seed.exit).toBe(0)
      const thread = yield* threadIn(seed)
      const cases = [
        { cmd: ["run", "assistant", "-m", "go"], limits: ["0"], issue: /from 0\.001 to/u },
        { cmd: ["send", thread, "-m", "go"], limits: ["hold=-1"], issue: /from 0\.001 to/u },
        { cmd: ["chat", "assistant"], limits: ["bogus=1"], issue: /no tool.*bogus/u },
        { cmd: ["run", "assistant", "-m", "go"], limits: ["hold=1", "hold=2"], issue: /hold.*twice/u },
        { cmd: ["run", "assistant", "-m", "go"], limits: ["=2"], issue: /NAME=SECONDS/u },
        { cmd: ["run", "assistant", "-m", "go"], limits: ["hold=1=2"], issue: /NAME=SECONDS/u },
        { cmd: ["run", "assistant", "-m", "go"], limits: ["NaN"], issue: /from 0\.001 to/u },
        { cmd: ["run", "assistant", "-m", "go"], limits: ["Infinity"], issue: /from 0\.001 to/u },
        { cmd: ["run", "assistant", "-m", "go"], limits: ["hold=-Infinity"], issue: /from 0\.001 to/u },
        // M4-3b fix round 3: a limit that rounds below 1 ms would end every call before its code ran.
        { cmd: ["run", "assistant", "-m", "go"], limits: ["0.0004"], issue: /from 0\.001 to/u },
      ]
      yield* Effect.forEach(
        cases,
        ({ cmd, limits, issue }) =>
          Effect.gen(function* () {
            const child = yield* spindle(gate, [...cmd, ...flags, ...limits.flatMap((v) => ["--tool-timeout", v])])
            expect(yield* child.exit).toBe(1)
            expect(child.out).toStrictEqual([])
            expect(child.err).toStrictEqual([expect.stringMatching(/^spindle: --tool-timeout /u)])
            expect(child.err[0]).toMatch(issue)
          }).pipe(Effect.scoped),
        { concurrency: 4, discard: true },
      )
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  60_000,
)

// M4-3b fix round 4: at 6cf5af7d a fresh database was created, migrated and bound to the project before the tool limits
// were read, so a refused command left a database behind. Every flag is now checked before the command creates or binds
// one, and a command that names a thread in a database that does not exist creates none.
it.live(
  "refuses invalid tool limits and an unreadable script before it creates or binds a database",
  () =>
    Effect.gen(function* () {
      const { gate, at } = yield* setup
      const cases = [
        { cmd: ["run", "assistant", "-m", "go"], more: ["--tool-timeout", "0"], issue: /from 0\.001 to/u },
        { cmd: ["run", "assistant", "-m", "go"], more: ["--tool-timeout", "hold=-1"], issue: /from 0\.001 to/u },
        { cmd: ["send", crypto.randomUUID(), "-m", "go"], more: ["--tool-timeout", "0"], issue: /from 0\.001 to/u },
        { cmd: ["chat", "assistant"], more: ["--tool-timeout", "bogus=1"], issue: /no tool.*bogus/u },
        {
          cmd: ["chat", "assistant", "--thread", crypto.randomUUID()],
          more: ["--tool-timeout", "x"],
          issue: /--tool-timeout takes a number/u,
        },
        {
          cmd: ["chat", "assistant", "--thread", crypto.randomUUID()],
          more: ["--tool-timeout", "hold=1", "--tool-timeout", "hold=2"],
          issue: /sets the limit for a tool twice/u,
        },
        {
          cmd: ["run", "assistant", "-m", "go"],
          more: ["--script", at("missing.json")],
          issue: /cannot read the script/u,
        },
      ]
      yield* Effect.forEach(
        cases.entries(),
        ([index, { cmd, more, issue }]) =>
          Effect.gen(function* () {
            const caseDb = at(`case-${index}.db`)
            const child = yield* spindle(gate, [...cmd, ...project, "--db", caseDb, ...more])
            expect([cmd[0], more, yield* child.exit, yield* exists(caseDb)]).toStrictEqual([cmd[0], more, 1, false])
            expect(child.err.join("\n")).toMatch(issue)
          }).pipe(Effect.scoped),
        { concurrency: 4, discard: true },
      )
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  60_000,
)

// M4-3b final check: at a8c19925 a refused send on a legacy file migrated it to the current schema and bound it to the
// command's key before it read its flags, which cut off a reader of the old schema. The flags are now read first.
it.live(
  "refuses a send's invalid tool limit or unreadable script before it migrates or binds a legacy database",
  () =>
    Effect.gen(function* () {
      const { gate, db, at } = yield* setup
      yield* Effect.gen(function* () {
        yield* openPreM4
        const sql = yield* SqlClient
        yield* sql`INSERT INTO threads(id,parent_id,agent_id,arguments,created_at,initialized_at)
          VALUES ('legacy',NULL,'assistant','{}',0,1)`
      }).pipe(Effect.provide(SqliteLive({ filename: db })))
      const schema = query(db, "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
      const before = yield* schema
      for (const more of [
        ["--tool-timeout", "0"],
        ["--script", at("missing.json")],
      ]) {
        const child = yield* spindle(gate, ["send", "legacy", "-m", "go", ...project, "--db", db, ...more])
        expect([more, yield* child.exit]).toStrictEqual([more, 1])
      }
      expect(yield* schema).toStrictEqual(before)
      expect(yield* query(db, "SELECT max(migration_id) AS version FROM effect_sql_migrations")).toEqual([
        { version: 16 },
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  60_000,
)

it.live(
  "spindle run exits normally with a never-returning tool and the named limit wins over the general one",
  () =>
    Effect.gen(function* () {
      const { gate, at } = yield* setup
      const script = at("hold.json")
      yield* (yield* FileSystem.FileSystem).writeFileString(
        script,
        JSON.stringify({
          responses: [{ toolCalls: [{ name: "hold", arguments: { name: "forever" } }] }, { text: "finished" }],
        }),
      )
      const child = yield* spindle(gate, [
        "run",
        "assistant",
        "-m",
        "go",
        ...project,
        "--tool-timeout",
        "hold=1",
        "--tool-timeout",
        "secondary=2",
        "--tool-timeout",
        "60",
        "--script",
        script,
      ])
      expect(yield* child.exit).toBe(0)
      expect(child.out).toStrictEqual([
        '[tool call] hold {"name":"forever"}',
        "[tool result] hold error: Tool hold timed out after 1s",
        "finished",
      ])
      expect(child.err).toStrictEqual([
        expect.stringMatching(/^spindle: idle \(stop_on_response\) after 2 steps, thread /u),
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  10_000,
)
