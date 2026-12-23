import { describe, expect, it } from "@effect/vitest"
import { Duration, Effect, Exit, Layer } from "effect"
import * as Migrator from "effect/sql/Migrator"
import { SqlClient } from "effect/sql/SqlClient"
import { CurrentTransformer } from "effect/sql/Statement"
import type { Statement } from "effect/sql/Statement"
import { TestClock } from "effect/testing"
import { SqliteLive } from "#platform"
import { appendMessages } from "#runtime/scripts/store-fixtures.ts"
import { InvocationRounds } from "#runtime/store/invocation-rounds.ts"
import type { Owner, Round, RoundRefused } from "#runtime/store/invocation-rounds.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import stop from "#runtime/store/migrations/0029_stop.ts"
import deletion from "#runtime/store/migrations/0030_deletion.ts"
import deletionRoots from "#runtime/store/migrations/0031_deletion_roots.ts"
import modelCalls from "#runtime/store/migrations/0032_model_calls.ts"
import skills from "#runtime/store/migrations/0033_skills.ts"
import { external } from "#runtime/store/model.ts"
import { keyed } from "#runtime/store/sealed.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { inMemory, storeAt, user, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { openSchema28 } from "#runtime/test/store/schema-28-fixture.ts"
import { bytesOf, opened, randomKey, raw } from "#runtime/test/store/sealed-fixtures.ts"

const conversation = { store: "0".repeat(32), digest: "registration-digest", agent: "assistant" }
const question = { stopTool: "ask_caller", stopToolResponseProperty: "question\u0000key" }
const ttl = Duration.seconds(10)
const justBefore = Duration.subtract(ttl, Duration.micros(1n))
const owner: Owner = { worker: "worker-1", pid: 101, started: "start-1" }
const answers = JSON.stringify([{ id: "target", answer: "plaintext answer 24" }])
const initial = { id: "first", questionIds: ["target"] }
const place = { session: "session-1", due: "b" } as const

const rounds = InvocationRounds.useSync((make) => make(conversation))

const parked = Effect.gen(function* () {
  const sql = yield* SqlClient
  const { id: root } = yield* (yield* ThreadStore).createThread({ agentId: "assistant" })
  yield* appendMessages(root, [user("start")])
  yield* sql`UPDATE threads SET session_id = ${place.session}, session_due = ${place.due} WHERE id = ${root}`
  const store = yield* rounds
  yield* store.start(root, question, initial, ttl)
  return { root, store, sql }
})

const refusal = (reason: RoundRefused["reason"]) => ({ _tag: "RoundRefused", reason })

describe("invocation rounds", () => {
  it.effect("a failed upgrade leaves schema 33 intact and a retry preserves the existing history", () =>
    withDatabaseFile((file) =>
      Effect.gen(function* () {
        const key = randomKey()
        yield* Effect.gen(function* () {
          const sql = keyed(yield* SqlClient, bytesOf(key))
          yield* openSchema28
          yield* Migrator.make({})({
            table: "spindle_schema_migrations",
            loader: Migrator.fromRecord({
              "0029_stop": stop,
              "0030_deletion": deletion,
              "0031_deletion_roots": deletionRoots,
              "0032_model_calls": modelCalls,
              "0033_skills": skills,
            }),
          })
          yield* sql`INSERT INTO threads(id,agent_id,arguments,created_at) VALUES('root','assistant','{}',1)`
          yield* sql`INSERT INTO messages(id,thread_id,role,content,created_at) VALUES('m','root','user','keep',1)`
          yield* sql`CREATE TABLE invocation_rounds (blocker TEXT)`
        }).pipe(Effect.provide(SqliteLive({ filename: file })))
        const upgrade = ThreadStore.pipe(Effect.provide(opened(file, key)))
        expect(yield* Effect.flip(upgrade)).toMatchObject({ _tag: "MigrationError", kind: "Failed" })
        yield* raw(file, (sql) =>
          Effect.gen(function* () {
            expect(yield* sql`SELECT max(migration_id) AS version FROM spindle_schema_migrations`).toEqual([
              { version: 33 },
            ])
            expect(yield* sql`SELECT name FROM sqlite_schema WHERE name = 'invocation_conversation'`).toEqual([])
            yield* sql`DROP TABLE invocation_rounds`
          }),
        )
        yield* upgrade
        yield* raw(file, (sql) =>
          Effect.gen(function* () {
            expect(yield* sql`SELECT thread_id, content FROM messages`).toEqual([
              { thread_id: "root", content: "keep" },
            ])
            expect(yield* sql`SELECT id FROM invocation_rounds`).toEqual([])
          }),
        )
      }),
    ),
  )

  it.effect("keeps each round's place and sealed record from question to published receipt", () =>
    Effect.gen(function* () {
      const { root, store } = yield* parked
      const first = { ...initial, ...place, revision: 1, root, binding: question }
      expect(yield* store.get("first")).toEqual({ ...first, state: "waiting", expiresAt: 10_000_000 })
      expect(yield* store.accept("first", answers, owner)).toBe(true)
      expect(yield* store.get("first")).toEqual({ ...first, state: "accepted", owner, answers, expiresAt: null })
      yield* appendMessages(root, [user(answers)])
      yield* TestClock.adjust("1 second")
      const next = { id: "second", questionIds: ["compat"] }
      yield* store.publish("first", { owner, response: "plaintext response", ttl, next })
      const receipt: Round = {
        ...first,
        state: "published",
        owner,
        answers,
        response: "plaintext response",
        expiresAt: 11_000_000,
      }
      expect(yield* store.get("first")).toEqual(receipt)
      expect(yield* store.get("second")).toEqual({
        ...next,
        root,
        binding: question,
        ...place,
        revision: 2,
        state: "waiting",
        expiresAt: 11_000_000,
      })
      expect(yield* store.accept("second", "[]", owner)).toBe(true)
      yield* store.publish("second", { owner, response: "{}", ttl })
      expect(yield* store.get("first")).toEqual(receipt)
    }).pipe(Effect.provide(inMemory)),
  )

  it.effect("seals the questions, answers and response for their own round and purpose", () =>
    Effect.gen(function* () {
      const { store, sql } = yield* parked
      expect(yield* store.accept("first", answers, owner)).toBe(true)
      const next = { id: "second", questionIds: ["compat"] }
      yield* store.publish("first", { owner, response: "plaintext response", ttl, next })
      const stored = JSON.stringify(yield* sql`SELECT * FROM invocation_rounds`)
      for (const plain of ["target", "compat", "plaintext"]) {
        expect(stored).not.toContain(plain)
      }
      yield* sql`UPDATE invocation_rounds SET questions = (SELECT questions FROM invocation_rounds WHERE id = 'first')
        WHERE id = 'second'`
      expect(Exit.hasDies(yield* Effect.exit(store.get("second")))).toBe(true)
      yield* sql`UPDATE invocation_rounds SET response = answers WHERE id = 'first'`
      expect(Exit.hasDies(yield* Effect.exit(store.get("first")))).toBe(true)
    }).pipe(Effect.provide(inMemory)),
  )

  it.effect("admits a waiting round once before its exact expiry and reserves it for its owner", () =>
    Effect.gen(function* () {
      const { store } = yield* parked
      yield* TestClock.adjust(justBefore)
      expect(yield* store.accept("first", answers, owner)).toBe(true)
      expect(yield* store.accept("first", answers, { worker: "worker-2", pid: 202, started: null })).toBe(false)
      yield* TestClock.adjust("1 hour")
      expect(yield* store.get("first")).toMatchObject({ state: "accepted", owner })
      for (const other of [
        { ...owner, worker: "worker-2" },
        { ...owner, pid: 202 },
      ]) {
        expect(yield* Effect.flip(store.publish("first", { owner: other, response: "{}", ttl }))).toMatchObject(
          refusal("conflict"),
        )
      }
      yield* store.publish("first", { owner, response: "once", ttl, next: { id: "late", questionIds: ["compat"] } })
      for (const id of ["first", "late"]) {
        expect(yield* Effect.flip(store.publish(id, { owner, response: "twice", ttl }))).toMatchObject(
          refusal("conflict"),
        )
      }
      yield* TestClock.adjust(justBefore)
      expect(yield* store.get("first")).toMatchObject({ state: "published", response: "once" })
      expect(yield* store.get("late")).toMatchObject({ state: "waiting" })
      yield* TestClock.adjust(Duration.micros(1n))
      expect(yield* Effect.flip(store.get("first"))).toMatchObject(refusal("expired"))
      expect(yield* store.accept("late", answers, owner)).toBe(false)
      expect(yield* Effect.flip(store.get("late"))).toMatchObject(refusal("expired"))
      expect(yield* Effect.flip(store.get("missing"))).toMatchObject(refusal("unknown"))
    }).pipe(Effect.provide(inMemory)),
  )

  it.effect("starts a lost owner's retention once, without reopening admission or allowing a late publication", () =>
    Effect.gen(function* () {
      const { store } = yield* parked
      yield* store.markLost("first", owner, ttl)
      expect(yield* store.get("first")).toMatchObject({ state: "waiting", expiresAt: Duration.toMicros(ttl) })
      expect(yield* store.accept("first", answers, owner)).toBe(true)
      yield* TestClock.adjust("1 second")
      for (const other of [
        { ...owner, worker: "worker-2" },
        { ...owner, pid: 202 },
      ]) {
        yield* store.markLost("first", other, ttl)
      }
      expect(yield* store.get("first")).toMatchObject({ state: "accepted", expiresAt: null })
      yield* store.markLost("first", owner, ttl)
      const expiresAt = 1_000_000 + Duration.toMicros(ttl)
      yield* TestClock.adjust("1 second")
      yield* store.markLost("first", owner, ttl)
      expect(yield* store.get("first")).toMatchObject({ state: "accepted", owner, expiresAt })
      expect(yield* store.accept("first", answers, owner)).toBe(false)
      expect(yield* Effect.flip(store.publish("first", { owner, response: "{}", ttl }))).toMatchObject(
        refusal("conflict"),
      )
      yield* TestClock.adjust(Duration.subtract(justBefore, Duration.seconds(1)))
      expect(yield* store.get("first")).toMatchObject({ state: "accepted", expiresAt })
      yield* TestClock.adjust(Duration.micros(1n))
      expect(yield* Effect.flip(store.get("first"))).toMatchObject(refusal("expired"))
      expect(yield* store.accept("first", answers, owner)).toBe(false)
    }).pipe(Effect.provide(inMemory)),
  )

  it.effect("leaves a published round and a deleting root's round as they are when an owner is marked lost", () =>
    Effect.gen(function* () {
      const { root, store } = yield* parked
      expect(yield* store.accept("first", answers, owner)).toBe(true)
      yield* store.publish("first", { owner, response: "once", ttl, next: { id: "second", questionIds: ["compat"] } })
      yield* TestClock.adjust("1 second")
      yield* store.markLost("first", owner, ttl)
      expect(yield* store.get("first")).toMatchObject({ state: "published", response: "once", expiresAt: 10_000_000 })
      expect(yield* store.accept("second", answers, owner)).toBe(true)
      yield* (yield* ThreadStore).markDeletion(root, Effect.void)
      expect(yield* Effect.flip(store.markLost("second", owner, ttl))).toMatchObject(refusal("binding"))
    }).pipe(Effect.provide(inMemory)),
  )

  it.effect("admits only while the root shows the registered agent and the round's session, side and position", () =>
    Effect.gen(function* () {
      const { root, store, sql } = yield* parked
      const attempt = store.accept("first", answers, owner)
      yield* sql`UPDATE threads SET agent_id = 'other' WHERE id = ${root}`
      expect(yield* attempt).toBe(false)
      yield* sql`UPDATE threads SET agent_id = ${conversation.agent}, session_due = 'a' WHERE id = ${root}`
      expect(yield* attempt).toBe(false)
      yield* sql`UPDATE threads SET session_due = 'b', session_id = 'session-2' WHERE id = ${root}`
      expect(yield* attempt).toBe(false)
      yield* sql`UPDATE threads SET session_id = ${place.session}, terminated_at = 1 WHERE id = ${root}`
      expect(yield* attempt).toBe(false)
      yield* sql`UPDATE threads SET terminated_at = NULL, run_state = 'running' WHERE id = ${root}`
      expect(yield* attempt).toBe(false)
      yield* sql`UPDATE threads SET run_state = 'idle' WHERE id = ${root}`
      yield* appendMessages(root, [user("later")])
      expect(yield* attempt).toBe(false)
      expect(yield* store.get("first")).toMatchObject({ state: "waiting" })
    }).pipe(Effect.provide(inMemory)),
  )

  it.effect("deleting a later root message cannot make a stale round admissible again", () =>
    withDatabaseFile((file) =>
      Effect.gen(function* () {
        const { root } = yield* Effect.provide(parked, storeAt(file))
        yield* Effect.gen(function* () {
          const [later] = yield* appendMessages(root, [user("later")])
          expect(yield* (yield* MessageStore).deleteMessage(root, later?.id ?? "", external)).toBe(true)
        }).pipe(Effect.provide(storeAt(file)))
        const attempt = Effect.flatMap(rounds, (store) => store.accept("first", answers, owner))
        expect(yield* Effect.provide(attempt, storeAt(file))).toBe(false)
      }),
    ),
  )

  it.effect("child messages and rolled-back root writes leave a waiting round admissible", () =>
    Effect.gen(function* () {
      const { root, store, sql } = yield* parked
      const child = yield* (yield* ThreadStore).createThread({ agentId: "assistant", parentId: root })
      yield* appendMessages(child.id, [user("child")])
      const write = sql.withTransaction(Effect.andThen(appendMessages(root, [user("discard")]), Effect.fail("undo")))
      expect(yield* Effect.flip(write)).toBe("undo")
      expect(yield* store.accept("first", answers, owner)).toBe(true)
    }).pipe(Effect.provide(inMemory)),
  )

  it.effect("rolls an admission back with its send, and a publication with its failed next round", () =>
    Effect.gen(function* () {
      const { root, store, sql } = yield* parked
      const send = sql.withTransaction(Effect.andThen(store.accept("first", answers, owner), Effect.fail("not queued")))
      expect(yield* Effect.flip(send)).toBe("not queued")
      expect(yield* store.get("first")).toMatchObject({ state: "waiting" })
      expect(yield* store.accept("first", answers, owner)).toBe(true)

      const publish = (id: string) =>
        Effect.flip(store.publish("first", { owner, response: "{}", ttl, next: { id, questionIds: ["compat"] } }))
      expect(yield* publish("first")).toMatchObject(refusal("conflict"))
      yield* sql`UPDATE threads SET session_id = NULL WHERE id = ${root}`
      expect(yield* publish("second")).toMatchObject(refusal("conflict"))
      expect(yield* store.get("first")).toMatchObject({ state: "accepted" })
      expect(yield* Effect.flip(store.get("second"))).toMatchObject(refusal("unknown"))
    }).pipe(Effect.provide(inMemory)),
  )

  it.effect("binds once to a live root and refuses mismatched stores, children and deleting roots", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadStore
      const sql = yield* SqlClient
      const store = yield* rounds
      const { id: root } = yield* threads.createThread({ agentId: "assistant" })
      const { id: child } = yield* threads.createThread({ agentId: "assistant", parentId: root })
      for (const target of [child, "missing"]) {
        expect(yield* Effect.flip(store.start(target, question, initial, ttl))).toMatchObject(refusal("binding"))
      }
      expect(yield* Effect.flip(store.start(root, question, initial, ttl))).toMatchObject(refusal("conflict"))
      expect(yield* Effect.flip(store.get("first"))).toMatchObject(refusal("binding"))
      yield* sql`UPDATE threads SET session_id = ${place.session}, session_due = ${place.due} WHERE id = ${root}`
      yield* store.start(root, question, initial, ttl)
      const concurrent = { id: "second", questionIds: ["target"] }
      expect(yield* Effect.flip(store.start(root, question, concurrent, ttl))).toMatchObject(refusal("binding"))
      expect(yield* Effect.flip(store.get("second"))).toMatchObject(refusal("unknown"))
      expect((yield* Effect.flip(sql`UPDATE invocation_conversation SET digest = 'other'`))._tag).toBe("SqlError")

      for (const other of [
        { ...conversation, store: "1".repeat(32) },
        { ...conversation, digest: "other-digest" },
      ]) {
        const mismatched = yield* InvocationRounds.useSync((make) => make(other))
        expect(yield* Effect.flip(mismatched.get("first"))).toMatchObject(refusal("binding"))
        expect(yield* mismatched.accept("first", answers, owner)).toBe(false)
      }

      const members = yield* threads.markDeletion(root, Effect.void)
      expect(yield* Effect.flip(store.get("first"))).toMatchObject(refusal("binding"))
      expect(yield* store.accept("first", answers, owner)).toBe(false)
      expect(yield* Effect.flip(store.publish("first", { owner, response: "{}", ttl }))).toMatchObject(
        refusal("binding"),
      )
      yield* threads.purgeDeletion(root, members)
      expect(yield* sql`SELECT id FROM invocation_rounds`).toEqual([])
      expect(yield* sql`SELECT root_id FROM invocation_conversation`).toEqual([])
    }).pipe(Effect.provide(inMemory)),
  )

  const plans = (count: number) =>
    Effect.gen(function* () {
      const { root, store, sql } = yield* parked
      yield* sql`WITH RECURSIVE n(k) AS (SELECT 1 WHERE ${count} > 1 UNION ALL SELECT k + 1 FROM n WHERE k + 1 < ${count})
        INSERT INTO invocation_rounds (id, root_id, session, due, revision, questions, state, expires_at, answers, owner_worker, owner_pid, response)
        SELECT 'prior-' || k, ${root}, ${place.session}, ${place.due}, k, 'sealed', 'published', k, 'sealed', 'worker', 1, 'sealed' FROM n`
      const statements: ReturnType<Statement<unknown>["compile"]>[] = []
      yield* Effect.gen(function* () {
        yield* store.get("first")
        expect(yield* store.accept("first", answers, owner)).toBe(true)
        yield* store.markLost("first", { ...owner, worker: "worker-2" }, ttl)
        yield* store.publish("first", { owner, response: "{}", ttl, next: { id: "second", questionIds: ["compat"] } })
      }).pipe(
        Effect.provideService(CurrentTransformer, (statement) => {
          statements.push(statement.compile())
          return Effect.succeed(statement)
        }),
      )
      const details: string[][] = []
      for (const [query, args] of statements) {
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, args)
        details.push(plan.map((row) => row.detail))
      }
      return details
    }).pipe(Effect.provide(inMemory))

  it.effect("finds a round and its root by key whatever the conversation's length", () =>
    Effect.gen(function* () {
      const short = yield* plans(1)
      expect(short.flat()).toContainEqual(expect.stringMatching(/SEARCH .+invocation_rounds/u))
      expect(short.flat().filter((detail) => /^SCAN\b/u.test(detail))).toEqual([])
      expect(yield* plans(1000)).toEqual(short)
    }),
  )

  it.effect("two connections admit a round once, and a fresh reader sees a whole publication or none", () =>
    withDatabaseFile((file) =>
      Effect.gen(function* () {
        const first = yield* Layer.build(storeAt(file))
        const { store } = yield* Effect.provide(parked, first)
        const peer = yield* Effect.provide(rounds, yield* Layer.build(storeAt(file)))
        const other = { worker: "worker-2", pid: 202, started: null }
        const [won, peerWon] = yield* Effect.all(
          [store.accept("first", answers, owner), peer.accept("first", answers, other)],
          { concurrency: "unbounded" },
        )
        expect(won).not.toBe(peerWon)
        const winner = won ? owner : other
        const reader = (id: string) =>
          Effect.provide(
            Effect.flatMap(rounds, (store) => store.get(id)),
            storeAt(file),
          )
        expect(yield* reader("first")).toMatchObject({ state: "accepted", owner: winner })
        const publish = (next: string) =>
          (won ? store : peer).publish("first", {
            owner: winner,
            response: "{}",
            ttl,
            next: { id: next, questionIds: ["compat"] },
          })
        expect(yield* Effect.flip(publish("first"))).toMatchObject(refusal("conflict"))
        expect(yield* reader("first")).toMatchObject({ state: "accepted" })
        expect(yield* Effect.flip(reader("second"))).toMatchObject(refusal("unknown"))
        yield* publish("second")
        expect(yield* reader("first")).toMatchObject({ state: "published", response: "{}" })
        expect(yield* reader("second")).toMatchObject({ state: "waiting", questionIds: ["compat"] })
      }),
    ),
  )
})
