import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { PlatformLive } from "#platform"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { exists, probe, query, spawn, spindle, touch, whileFrozen } from "#runtime/test/cli/processes.ts"
import {
  acted,
  attempts,
  claimBeforeEntry,
  content,
  heldAction,
  lease,
  observe,
  prepare,
  schedule,
  waitForReceipt,
} from "#runtime/test/cli/scheduled-process-fixtures.ts"
import { fixture } from "#runtime/test/server/app.ts"
import { listen, shutdown } from "#runtime/test/server/live.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"

const force = Effect.fn(function* (f: Effect.Success<typeof prepare>) {
  const cmd = yield* spindle(f.gate, ["recover", f.thread, "--force", "--db", f.db])
  expect(yield* cmd.exit, cmd.err.join("\n")).toBe(0)
})

const competingWorkers = () =>
  Effect.gen(function* () {
    const f = yield* prepare
    const a = yield* listen(f)
    const b = yield* listen(f)
    const id = yield* schedule(f, { hold: true })
    yield* heldAction(f)
    const before = yield* attempts(f)
    expect(before).toEqual([{ key: f.key, pid: expect.any(Number), flow: expect.any(String) }])
    const winner = before[0]?.pid === a.cli.pid ? a : b
    expect(before[0]?.pid).toBe(winner.cli.pid)
    // With the winner stopped, the peer must actually poll and complete unrelated work.
    yield* whileFrozen(
      winner.cli,
      Effect.gen(function* () {
        const { id: other } = yield* ThreadStore.use((s) => s.createThread({ agentId: "assistant" })).pipe(
          Effect.provide(storeAt(f.db)),
        )
        const sibling = yield* schedule(f, { key: crypto.randomUUID(), thread: other })
        yield* waitForReceipt(f, sibling)
        expect(yield* lease(f, id)).toEqual([{ flow_id: before[0]?.flow }])
        expect((yield* attempts(f)).filter((r) => r.key === f.key)).toEqual(before)
      }),
    )
    yield* touch(f.at(`finish-${winner.cli.pid}`))
    yield* waitForReceipt(f, id)
    yield* shutdown(a.cli, f.db)
    yield* shutdown(b.cli, f.db)
    expect((yield* attempts(f)).filter((r) => r.key === f.key)).toEqual(before)
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

const forcedRecovery = () =>
  Effect.gen(function* () {
    const f = yield* prepare
    const owner = yield* listen(f)
    const old = yield* whileFrozen(
      owner.cli,
      Effect.gen(function* () {
        const claim = yield* claimBeforeEntry(f, owner.cli.pid).pipe(Effect.provide(storeAt(f.db)))
        yield* force(f)
        expect(yield* query(f.db, "SELECT run_state,run_reason FROM threads WHERE id=?", [f.thread])).toEqual([
          { run_state: "failed", run_reason: "execution_lost" },
        ])
        expect(yield* attempts(f)).toEqual([])
        expect(yield* lease(f, claim.id)).toEqual([{ flow_id: null }])
        return claim
      }),
    )
    yield* waitForReceipt(f, old.id)
    yield* shutdown(owner.cli, f.db)
    const records = yield* attempts(f)
    expect(records).toEqual([{ key: f.key, flow: expect.any(String), pid: owner.cli.pid }])
    expect(records[0]?.flow).not.toBe(old.flow)
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

const staleSettlement = () =>
  Effect.gen(function* () {
    const f = yield* prepare
    const old = yield* listen(f)
    const id = yield* schedule(f, { hold: true })
    yield* observe("the old handler", acted(f, old.cli.pid))
    const oldClaim = yield* lease(f, id)
    expect(oldClaim).toEqual([{ flow_id: expect.any(String) }])
    const next = yield* whileFrozen(
      old.cli,
      Effect.gen(function* () {
        yield* force(f)
        const next = yield* listen(f)
        yield* observe("the replacement handler", acted(f, next.cli.pid))
        const replacement = yield* lease(f, id)
        expect(replacement).toEqual([{ flow_id: expect.any(String) }])
        expect(replacement).not.toEqual(oldClaim)
        yield* touch(f.at(`finish-${old.cli.pid}`))
        return { ...next, replacement }
      }),
    )
    expect(yield* observe("the stale callback to finish", exists(f.at(`returned-${old.cli.pid}`)))).toBe(true)
    yield* shutdown(old.cli, f.db)
    expect(yield* lease(f, id)).toEqual(next.replacement)
    expect(yield* query(f.db, "SELECT run_state,flow_id FROM threads WHERE id=?", [f.thread])).toEqual([
      { run_state: "running", flow_id: next.replacement[0]?.flow_id },
    ])
    yield* touch(f.at(`finish-${next.cli.pid}`))
    yield* waitForReceipt(f, id)
    yield* shutdown(next.cli, f.db)
    expect((yield* attempts(f)).map((r) => r.flow)).toEqual([oldClaim[0]?.flow_id, next.replacement[0]?.flow_id])
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

const lostReceipt = () =>
  Effect.gen(function* () {
    const f = yield* prepare
    const id = yield* schedule(f, { hold: true, due: Number.MAX_SAFE_INTEGER })
    // Seed the committed first claim atomically, then kill after the actual handler's external action.
    // Recovery and the replacement handler run entirely through a fresh server's normal control poll.
    yield* query(
      f.db,
      `CREATE TRIGGER first_alarm_claim AFTER UPDATE OF flow_id ON threads
      WHEN OLD.flow_id IS NULL AND NEW.flow_id IS NOT NULL BEGIN
      UPDATE effects SET flow_id=NEW.flow_id, scheduled_at=0 WHERE thread_id=NEW.id; END`,
    )
    const owner = yield* spawn(f.gate, probe, [
      "invoke-tool",
      "--thread",
      f.thread,
      "--dir",
      fixture,
      "--db",
      f.db,
      "--tool",
      "first_alarm_attempt",
      "--args",
      JSON.stringify({ key: f.key, hold: true }),
    ])
    yield* observe("the external action before its receipt", acted(f, owner.pid))
    const first = yield* attempts(f)
    expect(first, owner.err.join("\n")).toEqual([{ key: f.key, pid: owner.pid, flow: expect.any(String) }])
    expect(yield* content(f, f.key)).toBe(first[0]?.flow)
    expect(yield* lease(f, id)).toEqual([{ flow_id: first[0]?.flow }])
    yield* query(f.db, "DROP TRIGGER first_alarm_claim")
    yield* owner.signal("SIGKILL")
    expect(yield* owner.exit).toBe(-1)
    const next = yield* listen(f)
    yield* observe("the replayed action", acted(f, next.cli.pid))
    const replay = yield* attempts(f)
    expect(replay).toEqual([first[0], { key: f.key, pid: next.cli.pid, flow: expect.any(String) }])
    expect(replay[1]?.flow).not.toBe(first[0]?.flow)
    expect(yield* lease(f, id)).toEqual([{ flow_id: replay[1]?.flow }])
    yield* touch(f.at(`finish-${next.cli.pid}`))
    yield* waitForReceipt(f, id)
    yield* shutdown(next.cli, f.db)
    expect(yield* attempts(f)).toEqual(replay)
    expect(yield* content(f, f.key)).toBe(first[0]?.flow)
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

describe("scheduled effects across processes", () => {
  it.live("two listening workers race one due row and only its owner acts", competingWorkers, 30_000)

  it.live("recover --force releases a live holder's pre-handler claim for one later poll", forcedRecovery, 30_000)

  it.live(
    "a stale handler finishing after a replacement claim cannot settle the replacement's row",
    staleSettlement,
    30_000,
  )

  it.live("SIGKILL after the external action replays the handler with the same idempotency key", lostReceipt, 30_000)
})
