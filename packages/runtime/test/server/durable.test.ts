import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Layer } from "effect"
import { vi } from "vitest"
import { PlatformLive } from "#platform"
import { layer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { entries, exists, query, setup, spindle, threadIn, touch, until } from "#runtime/test/cli/processes.ts"
import { endpointFixture as fixture, json } from "#runtime/test/server/app.ts"
import { listen, seed, shutdown } from "#runtime/test/server/live.ts"
import type { Files } from "#runtime/test/server/live.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"

const replies = (db: string, id: string) =>
  Effect.map(
    query(db, "SELECT content FROM messages WHERE thread_id=? AND role='assistant' ORDER BY seq", [id]),
    (rows) => rows.map((r) => r.content),
  )
const owe = (db: string, id: string, content: string) =>
  query(db, "INSERT INTO queue(thread_id,kind,payload,queued_at,wake) VALUES (?,'message',?,0,1)", [
    id,
    JSON.stringify({ role: "user", content }),
  ])
const admitted = (db: string, id: string, content: string) =>
  query(
    db,
    "SELECT seq FROM queue WHERE thread_id=? AND wake=1 AND disposition='pending' AND json_extract(payload,'$.content')=?",
    [id, content],
  )

const completedReport = (db: string, id: string) =>
  Effect.map(
    query(
      db,
      "SELECT 1 FROM threads t WHERE t.id=? AND t.run_state='idle' AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id=t.id AND m.role='tool' AND m.tool_status='success')",
      [id],
    ),
    (rows) => rows.length === 1,
  )

const abandonedCliSend = Effect.fn(function* (files: Files, marker: string) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.writeFileString(files.at("marker"), marker)
  const content = 'call:[{"name":"report","arguments":{}}]'
  const env = { M43B_SENDER_MARKER: marker }
  // Prove this project and CLI actually put the generated marker in their printing set.
  const controlDb = files.at("sender-control.db")
  const control = yield* spindle(files.gate, ["run", "assistant", "-m", content, "--dir", fixture, "--db", controlDb], {
    env,
  })
  expect(yield* control.exit, control.err.join("\n")).toBe(0)
  expect(yield* query(controlDb, "SELECT content FROM messages WHERE role='tool'")).toEqual([
    { content: "report [redacted]" },
  ])
  yield* touch(files.at("hold-model"))
  const flags = ["--dir", fixture, "--db", files.db]
  const owner = yield* spindle(files.gate, ["run", "assistant", "-m", "park", ...flags])
  const id = yield* threadIn(owner)
  yield* until("the owning CLI to reach the model", exists(files.at(`model-entered-${owner.pid}-1`)))
  const sender = yield* spindle(files.gate, ["send", id, "-m", content, ...flags], {
    env: { M43B_SENDER_MARKER: marker },
  })
  yield* until(
    "the pending CLI admission",
    Effect.map(admitted(files.db, id, content), (rows) => rows.length === 1),
  )
  yield* sender.signal("SIGKILL")
  yield* sender.exit
  yield* owner.signal("SIGKILL")
  yield* owner.exit
  yield* fs.remove(files.at("hold-model"))
  expect(yield* admitted(files.db, id, content)).toHaveLength(1)
  expect(yield* query(files.db, "SELECT name FROM thread_env WHERE thread_id=?", [id])).toStrictEqual([])
  for (const suffix of ["", "-wal"]) {
    if (yield* exists(files.db + suffix)) {
      const data = yield* fs.readFile(files.db + suffix)
      expect(new TextDecoder().decode(data)).not.toContain(marker)
    }
  }
  return id
})

describe("durable server work", () => {
  it.live(
    "the database worker reopens a real CLI admission with its send-only classification",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const marker = crypto.randomUUID()
        const id = yield* abandonedCliSend(files, marker)
        vi.stubEnv("SPINDLE_GATE_DIR", files.gate)
        const worker = layer({}, { scanScope: "database" }).pipe(
          Layer.provideMerge(Layer.merge(Registry.layer(fixture), storeAt(files.db))),
        )
        yield* Effect.gen(function* () {
          const supervisor = yield* ThreadSupervisor
          yield* until("the cold worker to finish the tool", completedReport(files.db, id))
          yield* supervisor.settled(id)
          const rows = yield* query(files.db, "SELECT role,content FROM messages WHERE thread_id=?", [id])
          expect(rows).toContainEqual({ role: "assistant", content: "observed [redacted]" })
          expect(rows).toContainEqual({ role: "tool", content: "report [redacted]" })
        }).pipe(Effect.provide(worker), Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())))
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )

  it.live(
    "polls pending admissions on two unopened roots after the server is already listening",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const a = yield* seed(files)
        const b = yield* seed(files)
        const server = yield* listen(files)
        for (const id of [a, b]) {
          yield* owe(files.db, id, `for ${id}`)
        }
        for (const id of [a, b]) {
          yield* until(
            `an unsolicited reply on ${id}`,
            Effect.map(replies(files.db, id), (rows) => rows.includes(`ack: for ${id}`)),
          )
          expect((yield* replies(files.db, id)).filter((r) => r === `ack: for ${id}`)).toHaveLength(1)
        }
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )
})

describe("endpoint admissions", () => {
  it.live(
    "an endpoint enqueues external work without replacing the tree's settings with serve flags",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const cli = yield* spindle(files.gate, [
          "run",
          "assistant",
          "-m",
          "seed",
          "--db",
          files.db,
          "--dir",
          fixture,
          "--hook-timeout",
          "2",
        ])
        expect(yield* cli.exit, cli.err.join("\n")).toBe(0)
        const id = yield* threadIn(cli)
        const settings = () =>
          query(files.db, "SELECT json_extract(settings_json,'$.hookLimit') AS millis FROM threads WHERE id=?", [id])
        expect(yield* settings()).toEqual([{ millis: 2000 }])
        yield* query(files.db, "CREATE TABLE queued_by_endpoint(wake INTEGER)")
        yield* query(
          files.db,
          "CREATE TRIGGER record_endpoint AFTER INSERT ON queue WHEN json_extract(NEW.payload,'$.content')='from endpoint' BEGIN INSERT INTO queued_by_endpoint VALUES(NEW.wake); END",
        )
        const server = yield* listen(files, ["--hook-timeout", "7"])
        const r = yield* server.call(id, "queue", { method: "POST", body: "from endpoint" })
        expect(r.status).toBe(202)
        yield* until(
          "the externally admitted message to run",
          Effect.map(replies(files.db, id), (rows) => rows.includes("ack: from endpoint")),
        )
        expect(yield* query(files.db, "SELECT wake FROM queued_by_endpoint")).toEqual([{ wake: 1 }])
        expect(yield* settings()).toEqual([{ millis: 2000 }])
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )
})

describe("cross-process takeover", () => {
  it.live(
    "claims a dead CLI's queued work and redacts its send-only classification in storage and output",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const marker = crypto.randomUUID()
        const id = yield* abandonedCliSend(files, marker)
        const server = yield* listen(files)
        yield* until("the peer's tool and final answer", completedReport(files.db, id))
        expect((yield* entries(files.gate)).some((name) => name.startsWith(`request-${server.cli.pid}-`))).toBe(true)
        const rows = yield* query(files.db, "SELECT role,content FROM messages WHERE thread_id=?", [id])
        expect(rows).toContainEqual({ role: "assistant", content: "observed [redacted]" })
        expect(rows).toContainEqual({ role: "tool", content: "report [redacted]" })
        expect(JSON.stringify(rows)).not.toContain(marker)
        const r = yield* server.call(id, "export")
        expect(r.status).toBe(200)
        const exported = JSON.stringify(yield* json(r))
        expect(exported).toContain("report [redacted]")
        expect(exported).not.toContain(marker)
        yield* shutdown(server.cli, files.db)
        expect([...server.cli.out, ...server.cli.err].join("\n")).not.toContain(marker)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )
})
