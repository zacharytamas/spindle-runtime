import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { PlatformLive } from "#platform"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { call, chat, prompt, threadOf } from "#runtime/test/cli/chat-process.ts"
import {
  exists,
  query,
  queueFixtureArgs,
  setup,
  spindle,
  threadIn,
  touch,
  until,
  whileFrozen,
} from "#runtime/test/cli/processes.ts"
import { pending, pendingWake, polls, server } from "#runtime/test/execution/durable-work-fixtures.ts"
import { row, seedChild, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"

const stoppedTree = Effect.gen(function* stoppedTree() {
  const { gate, db, at } = yield* setup
  const run = yield* spindle(gate, [
    "run",
    "assistant",
    "-m",
    call("hold", { name: "busy" }),
    ...queueFixtureArgs,
    "--db",
    db,
  ])
  const id = yield* threadIn(run)
  yield* until("the root's tool", exists(at("tool-entered-busy")))
  yield* run.signal("SIGINT")
  yield* until(
    "first Ctrl-C acknowledged",
    Effect.sync(() => run.err.some((line) => line.includes("Press Ctrl-C again")))
  )
  const child = yield* Effect.gen(function* () {
    const child = yield* seedChild(id)
    const sql = yield* SqlClient
    yield* sql`UPDATE subagents SET parent_communication='explicit' WHERE reference=${child.id}`
    yield* pendingWake(child.id, "waiting")
    return child.id
  }).pipe(Effect.provide(storeAt(db)))
  const holdAtStop = (yield* query(db, "SELECT * FROM threads WHERE id=?", [id]))[0]?.work_held
  yield* touch(at("release-busy"))
  expect(yield* run.exit, run.err.join("\n")).toBe(0)
  return { id, db, child, holdAtStop }
})

const scriptOwner = Effect.gen(function* scriptOwner() {
  const { gate, db, at } = yield* setup
  yield* (yield* FileSystem.FileSystem).writeFileString(
    at("local.json"),
    JSON.stringify({
      responses: [{ text: "installed locally" }],
      repeat: true,
    })
  )
  const owner = yield* chat(gate, ["assistant", "--db", db, ...queueFixtureArgs, "--script", at("local.json")])
  const id = yield* threadOf(owner)
  yield* prompt(owner, 1)
  yield* owner.type("install\n")
  yield* prompt(owner, 2)
  expect(owner.out()).toContain("installed locally")
  return { db, owner, id }
})

const resumeStoppedChild = () =>
  Effect.gen(function* resumeStoppedChild() {
    const { id, db, child, holdAtStop } = yield* stoppedTree
    const fixture = treeSetup({
      byModel: { asker: { responses: [{ text: "child reply" }] }, lead: { responses: [{ text: "root reply" }] } },
    })
    yield* Effect.gen(function* resumeStoppedChild() {
      const supervisor = yield* ThreadSupervisor
      const sql = yield* SqlClient
      supervisor.control(id)
      yield* polls
      const handle = yield* stateAtRest(child)
      yield* Effect.promise(() => handle.queueMessage({ role: "user", content: "also waiting" }))
      yield* supervisor.control(child).wake
      yield* polls
      yield* settled(child)
      const held = {
        holdAtStop,
        queue: yield* pending(child),
        initialized: (yield* row(child))?.initialized_at,
        obligations: yield* RunStore.use((runs) => runs.treeObligations(child)),
      }
      yield* supervisor.send(id, "resume")
      yield* polls
      yield* settled(child)
      expect(held).toEqual({
        holdAtStop: 1,
        queue: [
          { content: "waiting", wake: 1 },
          { content: "also waiting", wake: 1 },
        ],
        initialized: null,
        obligations: [],
      })
      expect(yield* sql`SELECT content FROM messages WHERE thread_id=${child} AND role='user' ORDER BY seq`).toEqual([
        { content: "waiting" },
        { content: "also waiting" },
      ])
      expect(yield* pending(child)).toStrictEqual([])
      expect(fixture.providers.asker.requests).toHaveLength(1)
    }).pipe(Effect.provide(server(db, fixture.setup).pipe(Layer.provideMerge(TestClock.layer()))))
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

const checkScriptOwner = (ending: "orderly exit" | "process death") =>
  Effect.gen(function* checkScriptOwner() {
    const { db, owner, id } = yield* scriptOwner
    const foreign = new ScriptedProvider(Array.from({ length: 4 }, () => ({ text: "foreign reply" })))
    yield* Effect.gen(function* checkScriptOwner() {
      const supervisor = yield* ThreadSupervisor
      const { child, whileLive } = yield* whileFrozen(
        owner,
        Effect.gen(function* () {
          const child = (yield* seedChild(id, "assistant")).id
          const sql = yield* SqlClient
          yield* sql`UPDATE subagents SET parent_communication='explicit' WHERE reference=${child}`
          yield* sql`UPDATE threads SET initialized_at=1 WHERE id=${child}`
          yield* pendingWake(child, "while alive")
          yield* polls
          yield* supervisor.control(child).wake
          yield* settled(child)
          return {
            child,
            whileLive: {
              calls: foreign.requests.length,
              pending: yield* pending(child),
              hold: (yield* row(id))?.work_held,
            },
          }
        })
      )
      if (ending === "orderly exit") {
        yield* owner.end
      } else {
        yield* owner.signal("SIGKILL")
      }
      const exit = yield* owner.exit
      expect(exit).toBe(ending === "orderly exit" ? 0 : -1)
      const atExit = (yield* row(id))?.work_held
      yield* polls
      yield* pendingWake(child, "after exit")
      yield* polls
      yield* supervisor.control(child).wake
      yield* settled(child)
      const after = {
        calls: foreign.requests.length,
        pending: yield* pending(child),
        hold: (yield* row(id))?.work_held,
      }
      expect({ whileLive, after }).toEqual({
        whileLive: { calls: 0, hold: 0, pending: [{ content: "while alive", wake: 1 }] },
        after: { calls: 0, pending: expect.arrayContaining([{ content: "after exit", wake: 1 }]), hold: 1 },
      })
      if (ending === "orderly exit") {
        expect(atExit).toBe(1)
      }
      yield* supervisor.send(id, "resume with this provider")
      yield* polls
      yield* settled(child)
      expect(yield* pending(child)).toStrictEqual([])
      expect(foreign.requests).toHaveLength(2)
    }).pipe(Effect.provide(server(db, { provider: foreign }).pipe(Layer.provideMerge(TestClock.layer()))))
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

describe("durable tree hold", () => {
  it.live(
    "a foreign scanner leaves the stopped root's child queued until a human sends to the tree",
    resumeStoppedChild,
    30_000
  )

  for (const ending of ["orderly exit", "process death"] as const) {
    it.live(
      `a live --script tree refuses a foreign claim and is held after ${ending}`,
      () => checkScriptOwner(ending),
      30_000
    )
  }
})
