import { describe, expect, it } from "@effect/vitest"
import { Clock, Effect, Fiber, FileSystem, Layer, Option } from "effect"
import * as Migrator from "effect/sql/Migrator"
import { SqlClient } from "effect/sql/SqlClient"
import { PlatformLive, SqliteLive } from "#platform"
import sealedEnv from "#runtime/store/migrations/0017_sealed_env.ts"
import { keyed } from "#runtime/store/sealed.ts"
import {
  call,
  chat,
  conformanceModules,
  fixture,
  prompt,
  spindleWith,
  threadOf,
} from "#runtime/test/cli/chat-process.ts"
import {
  entries,
  exists,
  query,
  queueFixtureArgs,
  setup,
  spindle,
  threadIn,
  touch,
  until,
} from "#runtime/test/cli/processes.ts"
import { suiteEnv } from "#runtime/test/store/env-rows.ts"
import { openPreM4 } from "#runtime/test/store/pre-m4-fixture.ts"
import { bytesOf } from "#runtime/test/store/sealed-fixtures.ts"

const openProjectAliases = () =>
  Effect.gen(function* openProjectAliases() {
    const { gate, db, at } = yield* setup
    const fs = yield* FileSystem.FileSystem
    const canonical = yield* fs.realPath(fixture("queue"))
    yield* fs.symlink(canonical, at("alias"))
    yield* fs.copy(canonical, at("other"))
    yield* fs.symlink(conformanceModules, at("node_modules"))
    const run = (dir: string) => spindle(gate, ["run", "assistant", "-m", "hello", "--dir", dir, "--db", db])
    const first = yield* run(at("alias"))
    expect(yield* first.exit, first.err.join("\n")).toBe(0)
    const same = yield* run(canonical)
    expect(yield* same.exit, same.err.join("\n")).toBe(0)
    // Audit finding 10: a refused open writes nothing in either journal mode, and leaves the file in its mode.
    for (const mode of ["wal", "delete"] as const) {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient
        yield* sql.unsafe(`PRAGMA journal_mode = ${mode}`)
        const version = yield* sql`PRAGMA data_version`
        const other = yield* run(at("other"))
        const code = yield* other.exit
        expect({
          code,
          message: other.err.join("\n"),
          version: yield* sql`PRAGMA data_version`,
          mode: (yield* sql<{ journal_mode: string }>`PRAGMA journal_mode`)[0]?.journal_mode,
          root: (yield* sql`SELECT * FROM binding`)[0]?.project_root,
        }).toStrictEqual({
          code: 1,
          message: expect.stringContaining(canonical),
          version,
          mode,
          root: canonical,
        })
      }).pipe(Effect.provide(Layer.fresh(SqliteLive({ filename: db, disableWAL: true }))))
    }
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

describe("project binding", () => {
  it.live(
    "a symlink opens the bound project and a different project is refused before any write",
    openProjectAliases,
    30_000
  )

  it.live(
    "the first project open binds an M4-2 file and backfills the roots of its existing tree",
    () =>
      Effect.gen(function* () {
        const { gate, db } = yield* setup
        const canonical = yield* (yield* FileSystem.FileSystem).realPath(fixture("queue"))
        yield* Effect.gen(function* () {
          yield* openPreM4
          const sql = keyed(yield* SqlClient, bytesOf(suiteEnv.SPINDLE_ENCRYPTION_KEY))
          yield* sql`ALTER TABLE effect_sql_migrations RENAME TO spindle_migrations`
          yield* Migrator.make({})({
            loader: Migrator.fromRecord({ "0017_sealed_env": sealedEnv }),
            table: "spindle_migrations",
          })
          yield* sql`INSERT INTO threads(id,parent_id,agent_id,arguments,created_at,initialized_at)
          VALUES ('r',NULL,'assistant','{}',0,1),('c','r','assistant','{}',0,1),('g','c','assistant','{}',0,1)`
        }).pipe(Effect.provide(SqliteLive({ filename: db })))
        const first = yield* spindle(gate, ["run", "assistant", "-m", "initial open", ...queueFixtureArgs, "--db", db])
        expect(yield* first.exit, first.err.join("\n")).toBe(0)
        const created = yield* threadIn(first)
        const rows = yield* query(db, "SELECT * FROM threads")
        expect({
          root: (yield* query(db, "SELECT * FROM binding"))[0]?.project_root,
          tree: Object.fromEntries(rows.map((row) => [row.id, row.root_id])),
        }).toStrictEqual({
          root: canonical,
          tree: { r: "r", c: "r", g: "r", [created]: created },
        })
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    15_000
  )

  // Audit finding 9: an open whose project does not load binds nothing, whether its directory is missing or holds no
  // agents, so the real project can still bind the file.
  it.live(
    "a project that fails to load leaves an unbound file unbound",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const fs = yield* FileSystem.FileSystem
        const canonical = yield* fs.realPath(fixture("queue"))
        const seed = yield* spindle(gate, ["run", "assistant", "-m", "seed", ...queueFixtureArgs, "--db", db])
        expect(yield* seed.exit, seed.err.join("\n")).toBe(0)
        const thread = yield* threadIn(seed)
        yield* query(db, "UPDATE binding SET project_root = NULL")
        yield* fs.makeDirectory(at("empty"))
        const failed = []
        for (const dir of [at("missing"), at("empty")]) {
          const send = yield* spindle(gate, ["send", thread, "-m", "lost", "--dir", dir, "--db", db])
          failed.push({ code: yield* send.exit, root: (yield* query(db, "SELECT * FROM binding"))[0]?.project_root })
        }
        const real = yield* spindle(gate, ["send", thread, "-m", "found", ...queueFixtureArgs, "--db", db])
        expect({
          failed,
          real: yield* real.exit,
          root: (yield* query(db, "SELECT * FROM binding"))[0]?.project_root,
        }).toStrictEqual({
          failed: [
            { code: 1, root: null },
            { code: 1, root: null },
          ],
          real: 0,
          root: canonical,
        })
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000
  )
})

// Fix round 2, item D: the switch to WAL after an admitted open waits for a reader for one busy timeout in all, as the
// drivers' own switch does, then fails. The elapsed time includes the process's start.
describe("contention at open", () => {
  it.live(
    "status on an admitted rollback-journal file fails within the busy timeout while another connection reads",
    () =>
      Effect.gen(function* () {
        const { gate, db } = yield* setup
        const seed = yield* spindle(gate, ["run", "assistant", "-m", "seed", ...queueFixtureArgs, "--db", db])
        expect(yield* seed.exit, seed.err.join("\n")).toBe(0)
        const id = yield* threadIn(seed)
        const outcome = yield* Effect.gen(function* outcome() {
          const sql = yield* SqlClient
          yield* sql`PRAGMA journal_mode = DELETE`
          yield* sql`BEGIN`
          yield* sql`SELECT count(*) FROM threads`
          const started = yield* Clock.currentTimeMillis
          const status = yield* spindle(gate, ["status", id, "--db", db])
          const code = yield* Effect.timeoutOption(status.exit, "15 seconds")
          const elapsed = (yield* Clock.currentTimeMillis) - started
          yield* sql`COMMIT`
          return { code, elapsed, message: status.err.join("\n") }
        }).pipe(Effect.provide(Layer.fresh(SqliteLive({ filename: db, disableWAL: true }))))
        expect({ code: outcome.code, message: outcome.message }).toStrictEqual({
          code: Option.some(1),
          message: expect.stringContaining("database is locked"),
        })
        expect(outcome.elapsed).toBeGreaterThanOrEqual(5000)
        expect(outcome.elapsed).toBeLessThan(9000)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000
  )
})

describe("first Ctrl-C", () => {
  for (const command of ["run", "send", "chat"] as const) {
    it.live(
      `${command} reports the durable hold at the stop and when it leaves queued work`,
      () =>
        Effect.gen(function* () {
          const { gate, db, at } = yield* setup
          const flags = [...queueFixtureArgs, "--db", db]
          const message = call("hold", { name: "block" })
          let target = "assistant"
          if (command === "send") {
            const seed = yield* spindle(gate, ["run", target, "-m", "seed", ...flags])
            expect(yield* seed.exit, seed.err.join("\n")).toBe(0)
            target = yield* threadIn(seed)
          }
          const session = yield* command === "chat"
            ? chat(gate, [target, ...flags])
            : spindleWith(gate, [command, target, "-m", message, ...flags])
          if (command === "chat") {
            yield* prompt(session, 1)
            yield* session.type(`${message}\n`)
          }
          const id = command === "send" ? target : yield* threadOf(session)
          yield* until("the tool to enter", exists(at("tool-entered-block")))
          yield* query(
            db,
            `INSERT INTO queue(thread_id,kind,payload,queued_at,wake)
          VALUES (?,'message','{"role":"user","content":"pending"}',0,1)`,
            [id]
          )
          yield* session.signal("SIGINT")
          yield* until(
            "the stop acknowledgement",
            Effect.sync(() => session.err().includes("Press Ctrl-C again"))
          )
          const first = session
            .err()
            .split("\n")
            .find((line) => line.includes("Press Ctrl-C again"))
          yield* touch(at("release-block"))
          if (command === "chat") {
            yield* prompt(session, 2)
            yield* session.end
          }
          expect(yield* session.exit, session.err()).toBe(0)
          const left = session
            .err()
            .split("\n")
            .find((line) => line.includes("queued work remains"))
          const hold = "The tree stays held until the next send to it."
          expect({ first, left }).toStrictEqual({
            first: expect.stringContaining(hold),
            left: expect.stringContaining(hold),
          })
          expect(session.err()).not.toContain("The next command that opens this tree starts it.")
        }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
      30_000
    )
  }
})

// Fix round 1, item 6: a hold that another connection's write lock keeps out through every retry is reported as not
// written, so the acknowledgement never claims a hold the database does not have.
describe("first Ctrl-C under a held write lock", () => {
  it.live(
    "run reports that the stopped tree is not held when its hold cannot be written",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const run = yield* spindle(gate, [
          "run",
          "assistant",
          "-m",
          call("hold", { name: "locked" }),
          ...queueFixtureArgs,
          "--db",
          db,
        ])
        const id = yield* threadIn(run)
        yield* until("the tool to enter", exists(at("tool-entered-locked")))
        const first = yield* Effect.gen(function* first() {
          const sql = yield* SqlClient
          yield* sql`BEGIN IMMEDIATE`
          yield* run.signal("SIGINT")
          yield* until(
            "the stop acknowledgement",
            Effect.sync(() => run.err.some((line) => line.includes("Press Ctrl-C again")))
          )
          yield* sql`ROLLBACK`
          return run.err.find((line) => line.includes("Press Ctrl-C again"))
        }).pipe(Effect.provide(Layer.fresh(SqliteLive({ filename: db }))))
        yield* touch(at("release-locked"))
        expect(yield* run.exit, run.err.join("\n")).toBe(0)
        expect({
          first,
          held: (yield* query(db, "SELECT work_held FROM threads WHERE id=?", [id]))[0]?.work_held,
        }).toStrictEqual({
          first: expect.stringContaining("Spindle could not hold the tree"),
          held: 0,
        })
        expect(first).not.toContain("The tree stays held until the next send to it.")
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    90_000
  )
})

// Fix round 1, item 8: opening a thread with chat --thread opens its tree for the control poll, so work already owed to
// the tree starts before the human types anything, and a held tree stays held.
describe("chat --thread", () => {
  for (const held of [false, true]) {
    it.live(
      held
        ? "a resumed chat leaves the queued work of a held tree pending and the tree held"
        : "a resumed chat starts the queued work of its tree before any input",
      () =>
        Effect.gen(function* () {
          const { gate, db } = yield* setup
          const flags = [...queueFixtureArgs, "--db", db]
          const seed = yield* spindle(gate, ["run", "assistant", "-m", "seed", ...flags])
          expect(yield* seed.exit, seed.err.join("\n")).toBe(0)
          const id = yield* threadIn(seed)
          yield* query(db, "UPDATE threads SET work_held=? WHERE id=?", [Number(held), id])
          yield* query(
            db,
            `INSERT INTO queue(thread_id,kind,payload,queued_at,wake)
            VALUES (?,'message','{"role":"user","content":"owed"}',0,1)`,
            [id]
          )
          const session = yield* chat(gate, ["assistant", "--thread", id, ...flags])
          yield* prompt(session, 1)
          const replied = query(db, "SELECT 1 FROM messages WHERE thread_id=? AND content='ack: owed'", [id])
          if (held) {
            yield* Effect.sleep("1500 millis")
          } else {
            yield* until(
              "the owed reply",
              Effect.map(replied, (rows) => rows.length === 1)
            )
          }
          const before = {
            replied: (yield* replied).length,
            pending: (yield* query(db, "SELECT seq FROM queue WHERE thread_id=? AND disposition='pending'", [id]))
              .length,
            held: (yield* query(db, "SELECT work_held FROM threads WHERE id=?", [id]))[0]?.work_held,
          }
          yield* session.end
          expect(yield* session.exit, session.err()).toBe(0)
          expect(before).toStrictEqual(held ? { replied: 0, pending: 1, held: 1 } : { replied: 1, pending: 0, held: 0 })
        }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
      45_000
    )
  }
})

// Fix round 2, item C: an owed entry on a root, the root's hold, and what the root holds after a stop.
const owe = (db: string, id: string, content: string) =>
  query(db, "INSERT INTO queue(thread_id,kind,payload,queued_at,wake) VALUES (?,'message',?,0,1)", [
    id,
    JSON.stringify({ role: "user", content }),
  ])
const heldIn = (db: string, id: string) =>
  Effect.map(query(db, "SELECT work_held FROM threads WHERE id=?", [id]), (rows) => rows[0]?.work_held)
const rootAfter = (db: string, id: string) =>
  Effect.gen(function* rootAfter() {
    const pending = yield* query(
      db,
      "SELECT json_extract(payload,'$.content') AS content FROM queue WHERE thread_id=? AND disposition='pending'",
      [id]
    )
    const replies = yield* query(
      db,
      "SELECT content FROM messages WHERE thread_id=? AND role='assistant' ORDER BY seq",
      [id]
    )
    return {
      held: yield* heldIn(db, id),
      pending: pending.map((r) => r.content),
      replies: replies.map((r) => r.content),
    }
  })

// Fix round 2, item C: chat --thread runs its tree's owed work while it sits at the prompt. The first Ctrl-C there stops
// that run and holds the tree durably, and the chat exits once the run settles, so a later chat leaves the queued work
// for a human's send.
describe("Ctrl-C at the prompt of chat --thread", () => {
  it.live(
    "the first Ctrl-C before any line holds a tree whose takeover runs, and a second chat leaves its work pending",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const flags = [...queueFixtureArgs, "--db", db]
        const seed = yield* spindle(gate, ["run", "assistant", "-m", "seed", ...flags])
        expect(yield* seed.exit, seed.err.join("\n")).toBe(0)
        const id = yield* threadIn(seed)
        yield* owe(db, id, "background input")
        yield* touch(at("hold-model"))
        const first = yield* chat(gate, ["assistant", "--thread", id, ...flags])
        yield* until(
          "the takeover's model call",
          Effect.map(entries(gate), (names) => names.some((name) => name.startsWith("model-entered-")))
        )
        yield* owe(db, id, "queued second")
        const exited = yield* Effect.forkScoped(first.exit)
        yield* first.signal("SIGINT")
        yield* until(
          "the stop's hold or the chat's exit",
          Effect.map(heldIn(db, id), (held) => held === 1 || exited.pollUnsafe() !== undefined)
        )
        const atStop = { held: yield* heldIn(db, id), exited: exited.pollUnsafe() !== undefined }
        yield* touch(at("release-model"))
        const code = yield* Fiber.join(exited)
        yield* (yield* FileSystem.FileSystem).remove(at("hold-model"))
        const second = yield* chat(gate, ["assistant", "--thread", id, ...flags])
        yield* prompt(second, 1)
        yield* Effect.sleep("1500 millis")
        const after = yield* rootAfter(db, id)
        yield* second.end
        expect(yield* second.exit, second.err()).toBe(0)
        expect({ atStop, code, first: first.err(), ...after }).toStrictEqual({
          atStop: { held: 1, exited: false },
          code: 0,
          first: expect.stringContaining("The tree stays held until the next send to it."),
          held: 1,
          pending: ["queued second"],
          replies: ["ack: seed", "ack: background input"],
        })
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000
  )
})

// Quality review, finding 3: chat's first Ctrl-C during a typed turn holds the tree, and a peer's human send clears that
// hold. The second Ctrl-C only aborts, so it does not write the hold again, and the peer's entry runs once the aborted
// run settles.
describe("chat's second Ctrl-C during a typed turn", () => {
  it.live(
    "finding 3 the second Ctrl-C leaves a hold that a peer's send cleared, and the peer's entry runs",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const flags = [...queueFixtureArgs, "--db", db]
        const session = yield* chat(gate, ["assistant", ...flags])
        yield* prompt(session, 1)
        yield* session.type(`${call("hold", { name: "block" })}\n`)
        const id = yield* threadOf(session)
        yield* until("the tool to enter", exists(at("tool-entered-block")))
        yield* session.signal("SIGINT")
        yield* until(
          "the stop's hold",
          Effect.map(heldIn(db, id), (held) => held === 1)
        )
        const peer = yield* spindle(gate, ["send", id, "-m", "from the peer", ...flags])
        yield* until(
          "the peer's send to clear the hold",
          Effect.map(heldIn(db, id), (held) => held === 0)
        )
        yield* session.signal("SIGINT")
        yield* until(
          "the abort",
          Effect.sync(() => session.err().includes("aborting the run"))
        )
        yield* touch(at("release-block"))
        expect(yield* peer.exit, peer.err.join("\n")).toBe(0)
        yield* prompt(session, 2)
        yield* session.end
        expect(yield* session.exit, session.err()).toBe(0)
        const after = yield* rootAfter(db, id)
        expect({ held: after.held, pending: after.pending, peer: after.replies.at(-1) }).toStrictEqual({
          held: 0,
          pending: [],
          peer: "ack: from the peer",
        })
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000
  )
})
