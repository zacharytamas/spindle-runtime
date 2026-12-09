import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { PlatformLive } from "#platform"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import type { Session } from "#runtime/test/cli/chat-process.ts"
import { chat, prompt } from "#runtime/test/cli/chat-process.ts"
import { exists, query, spindle, touch, whileFrozen } from "#runtime/test/cli/processes.ts"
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
import { endpointFixture as fixture } from "#runtime/test/server/app.ts"
import { refusedBy, serveArgs, servingOrExited } from "#runtime/test/server/lease-fixtures.ts"
import { listen, shutdown } from "#runtime/test/server/live.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"

const claims = (f: Effect.Success<typeof prepare>, id: string) =>
  query(f.db, "SELECT flow_id,attempts FROM effects WHERE id=?", [id])

const force = Effect.fn(function* (f: Effect.Success<typeof prepare>) {
  const cmd = yield* spindle(f.gate, ["recover", f.thread, "--force", "--db", f.db])
  expect(yield* cmd.exit, cmd.err.join("\n")).toBe(0)
})

// A chat at its prompt keeps polling the opened tree without admitting more messages.
const openChat = Effect.fn(function* (f: Effect.Success<typeof prepare>) {
  const session = yield* chat(f.gate, ["assistant", "--thread", f.thread, "--db", f.db, "--dir", fixture])
  yield* prompt(session, 1)
  return session
})

const closeChat = Effect.fn(function* (session: Session) {
  yield* session.end
  expect(yield* session.exit, session.err()).toBe(0)
})

const competingWorkers = () =>
  Effect.gen(function* () {
    const f = yield* prepare
    const a = yield* openChat(f)
    const b = yield* openChat(f)
    const id = yield* schedule(f, { hold: true })
    yield* heldAction(f)
    const before = yield* attempts(f)
    expect(before).toStrictEqual([{ key: f.key, pid: expect.any(Number), flow: expect.any(String) }])
    const winner = before[0]?.pid === a.pid ? a : b
    expect(before[0]?.pid).toBe(winner.pid)
    const peer = winner === a ? b : a
    // Both chats scan the opened root's tree. A child receipt proves the peer polled while the winner was stopped.
    yield* whileFrozen(
      winner,
      Effect.gen(function* () {
        const { id: other } = yield* ThreadStore.use((s) =>
          s.createThread({ agentId: "assistant", parentId: f.thread }),
        ).pipe(Effect.provide(storeAt(f.db)))
        const childKey = crypto.randomUUID()
        const childAlarm = yield* schedule(f, { key: childKey, thread: other })
        yield* waitForReceipt(f, childAlarm)
        expect(yield* claims(f, id)).toEqual([{ flow_id: before[0]?.flow, attempts: 1 }])
        expect(yield* attempts(f)).toStrictEqual([
          ...before,
          { key: childKey, pid: peer.pid, flow: expect.any(String) },
        ])
      }),
    )
    yield* touch(f.at(`finish-${winner.pid}`))
    yield* waitForReceipt(f, id)
    yield* closeChat(a)
    yield* closeChat(b)
    expect((yield* attempts(f)).filter((r) => r.key === f.key)).toStrictEqual(before)
  }).pipe(Effect.timeout("25 seconds"), Effect.scoped, Effect.provide(PlatformLive))

const forcedRecovery = () =>
  Effect.gen(function* () {
    const f = yield* prepare
    const owner = yield* openChat(f)
    const old = yield* whileFrozen(
      owner,
      Effect.gen(function* () {
        const claim = yield* claimBeforeEntry(f, owner.pid).pipe(Effect.provide(storeAt(f.db)))
        yield* force(f)
        expect(yield* query(f.db, "SELECT run_state,run_reason FROM threads WHERE id=?", [f.thread])).toEqual([
          { run_state: "failed", run_reason: "execution_lost" },
        ])
        expect(yield* attempts(f)).toStrictEqual([])
        expect(yield* claims(f, claim.id)).toEqual([{ flow_id: null, attempts: 1 }])
        return claim
      }),
    )
    yield* waitForReceipt(f, old.id)
    yield* closeChat(owner)
    const records = yield* attempts(f)
    expect(records).toStrictEqual([{ key: f.key, flow: expect.any(String), pid: owner.pid }])
    expect(records[0]?.flow).not.toBe(old.flow)
  }).pipe(Effect.timeout("25 seconds"), Effect.scoped, Effect.provide(PlatformLive))

const staleSettlement = () =>
  Effect.gen(function* () {
    const f = yield* prepare
    const old = yield* openChat(f)
    const id = yield* schedule(f, { hold: true })
    yield* observe("the old handler", acted(f, old.pid))
    const oldClaim = yield* lease(f, id)
    expect(oldClaim).toEqual([{ flow_id: expect.any(String) }])
    const next = yield* whileFrozen(
      old,
      Effect.gen(function* () {
        yield* force(f)
        const next = yield* openChat(f)
        yield* observe("the replacement handler", acted(f, next.pid))
        const replacement = yield* lease(f, id)
        expect(replacement).toEqual([{ flow_id: expect.any(String) }])
        expect(replacement).not.toEqual(oldClaim)
        yield* touch(f.at(`finish-${old.pid}`))
        return { session: next, replacement }
      }),
    )
    expect(yield* observe("the stale callback to finish", exists(f.at(`returned-${old.pid}`)))).toBe(true)
    yield* closeChat(old)
    expect(yield* lease(f, id)).toEqual(next.replacement)
    expect(yield* query(f.db, "SELECT run_state,flow_id FROM threads WHERE id=?", [f.thread])).toEqual([
      { run_state: "running", flow_id: next.replacement[0]?.flow_id },
    ])
    yield* touch(f.at(`finish-${next.session.pid}`))
    yield* waitForReceipt(f, id)
    yield* closeChat(next.session)
    expect((yield* attempts(f)).map((r) => r.flow)).toStrictEqual([oldClaim[0]?.flow_id, next.replacement[0]?.flow_id])
  }).pipe(Effect.timeout("25 seconds"), Effect.scoped, Effect.provide(PlatformLive))

const refusedServer = () =>
  Effect.gen(function* () {
    const f = yield* prepare
    const server = yield* listen(f)
    const id = yield* whileFrozen(
      server.cli,
      Effect.gen(function* () {
        const id = yield* schedule(f)
        const before = yield* query(f.db, "SELECT * FROM effects WHERE id=?", [id])
        expect(before).toMatchObject([{ flow_id: null, attempts: 0, scheduled_at: 0 }])
        const contender = yield* servingOrExited(yield* spindle(f.gate, serveArgs(f.db)))
        expect.assert(contender.kind === "exited")
        yield* refusedBy(contender.cli, contender.code, server.cli.pid, f.db)
        expect(yield* query(f.db, "SELECT * FROM effects WHERE id=?", [id])).toEqual(before)
        expect(yield* attempts(f)).toStrictEqual([])
        return id
      }),
    )
    yield* waitForReceipt(f, id)
    yield* shutdown(server.cli, f.db)
    expect(yield* attempts(f)).toStrictEqual([{ key: f.key, pid: server.cli.pid, flow: expect.any(String) }])
  }).pipe(Effect.timeout("25 seconds"), Effect.scoped, Effect.provide(PlatformLive))

// Rule 38 and defect 14: a listening worker makes the first claim, so the replay counts the attempt it spent.
const lostReceipt = () =>
  Effect.gen(function* () {
    const f = yield* prepare
    const owner = yield* listen(f)
    const id = yield* schedule(f, { hold: true })
    yield* observe("the external action before its receipt", acted(f, owner.cli.pid))
    const first = yield* attempts(f)
    expect(first, owner.cli.err.join("\n")).toStrictEqual([
      { key: f.key, pid: owner.cli.pid, flow: expect.any(String) },
    ])
    expect(yield* content(f, f.key)).toBe(first[0]?.flow)
    expect(yield* claims(f, id)).toEqual([{ flow_id: first[0]?.flow, attempts: 1 }])
    yield* owner.cli.signal("SIGKILL")
    expect(yield* owner.cli.exit).toBe(-1)
    const next = yield* listen(f)
    yield* observe("the replayed action", acted(f, next.cli.pid))
    const replay = yield* attempts(f)
    expect(replay).toStrictEqual([first[0], { key: f.key, pid: next.cli.pid, flow: expect.any(String) }])
    expect(replay[1]?.flow).not.toBe(first[0]?.flow)
    expect(yield* claims(f, id)).toEqual([{ flow_id: replay[1]?.flow, attempts: 2 }])
    yield* touch(f.at(`finish-${next.cli.pid}`))
    yield* waitForReceipt(f, id)
    yield* shutdown(next.cli, f.db)
    expect(yield* attempts(f)).toStrictEqual(replay)
    expect(yield* content(f, f.key)).toBe(first[0]?.flow)
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

describe("scheduled effects across processes", () => {
  it.live("two chats polling one tree race one due row and only its owner acts", competingWorkers, 30_000)

  it.live("recover --force releases a frozen chat's pre-handler claim for one later poll", forcedRecovery, 30_000)

  it.live(
    "a stale handler finishing after a replacement claim cannot settle the replacement's row",
    staleSettlement,
    30_000,
  )

  it.live("a second serve refuses and leaves the due row for the serving process", refusedServer, 30_000)

  it.live("SIGKILL after the external action replays the handler with the same idempotency key", lostReceipt, 30_000)
})
