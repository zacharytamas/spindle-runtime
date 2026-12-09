import { describe, expect } from "@effect/vitest"
import { Effect } from "effect"
import { z } from "zod"
import { external } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { json } from "#runtime/test/server/app.ts"
import { frameServer, insertMessage, messageFrame, nextFrame } from "#runtime/test/server/durable-frame-fixtures.ts"
import { bearer, prefix, streamTest } from "#runtime/test/server/stream-fixtures.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"

describe("durable stream capture", () => {
  streamTest(
    "emits the insert image even when deleted in the same transaction and emits no delete frame",
    Effect.gen(function* () {
      const { sql, subscribe } = yield* frameServer()
      const peer = yield* subscribe()
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* insertMessage(sql, "gone")
          yield* sql`DELETE FROM messages WHERE id='gone'`
          yield* insertMessage(sql, "after-delete")
        }),
      )
      expect(yield* sql`SELECT id FROM messages WHERE id='gone'`).toEqual([])
      expect(yield* messageFrame(peer, "gone")).toMatchObject({ content: "gone", status: "completed" })
      yield* messageFrame(peer, "after-delete")
    }),
  )

  streamTest(
    "delivers two updates to one message with their distinct event-time contents in order",
    Effect.gen(function* () {
      const { sql, subscribe } = yield* frameServer()
      yield* insertMessage(sql, "edited")
      const peer = yield* subscribe()
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE messages SET content='first edit' WHERE id='edited'`
          yield* sql`UPDATE messages SET content='second edit' WHERE id='edited'`
          yield* insertMessage(sql, "after-edits")
        }),
      )
      for (const content of ["first edit", "second edit"]) {
        expect(yield* messageFrame(peer, "edited")).toMatchObject({ content })
      }
      yield* messageFrame(peer, "after-edits")
    }),
  )

  streamTest(
    "delivers two edits of a child's message with the child's status at each edit",
    Effect.gen(function* () {
      const { sql, subscribe } = yield* frameServer()
      yield* sql`INSERT INTO threads (id, agent_id, parent_id, arguments, created_at)
        VALUES ('child', 'sample/labeled', 'mine', '{}', 1)`
      yield* sql`INSERT INTO subagents ${sql.insert({
        reference: "child",
        side: "a",
        relationship: "helper",
        agent: "sample/labeled",
        description: "helps",
        blocking: 0,
        thread_name: "helper",
        parent_communication: "implicit",
      })}`
      yield* insertMessage(sql, "reported")
      yield* sql`UPDATE messages SET subagent_id='child' WHERE id='reported'`
      const peer = yield* subscribe()
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE messages SET content='before review' WHERE id='reported'`
          yield* sql`UPDATE subagents SET status_text='reviewing' WHERE reference='child'`
          yield* sql`UPDATE messages SET content='after review' WHERE id='reported'`
        }),
      )
      for (const [content, status] of [
        ["before review", "idle"],
        ["after review", "reviewing"],
      ]) {
        expect(yield* messageFrame(peer, "reported")).toMatchObject({
          content,
          subagent_id: "child",
          subagent_name: "sample/labeled",
          subagent_status: status,
        })
      }
    }),
  )

  streamTest(
    "delivers only the committed message across a rolled-back write",
    Effect.gen(function* () {
      const { sql, subscribe } = yield* frameServer()
      const peer = yield* subscribe()
      const result = yield* sql
        .withTransaction(insertMessage(sql, "rolled-back").pipe(Effect.andThen(Effect.fail("rollback"))))
        .pipe(Effect.result)
      expect(result).toMatchObject({ _tag: "Failure", failure: "rollback" })
      yield* insertMessage(sql, "committed")
      expect(yield* sql`SELECT id FROM messages`).toEqual([{ id: "committed" }])
      yield* messageFrame(peer, "committed")
    }),
  )

  streamTest(
    "captures a watched write but no unwatched writes into temp.frames before drain",
    Effect.gen(function* () {
      const { sql, subscribe } = yield* frameServer()
      yield* subscribe()
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* insertMessage(sql, "unwatched", "theirs")
          yield* sql`UPDATE messages SET content='edit' WHERE id='unwatched'`
          yield* sql`UPDATE threads SET run_since=4567 WHERE id='theirs'`
          yield* sql`INSERT INTO queue(thread_id,kind,payload,queued_at,message_id)
          VALUES ('theirs','message','{"role":"user","content":"quiet"}',1,'quiet')`
          yield* sql`UPDATE queue SET disposition='failed_delivery' WHERE message_id='quiet'`
          expect(yield* sql`SELECT seq FROM temp.frames`).toHaveLength(0)
          yield* insertMessage(sql, "watched")
          expect(yield* sql`SELECT seq FROM temp.frames`).toHaveLength(1)
        }),
      )
    }),
  )

  streamTest(
    "delivers each committed run status in order with its classified reason redacted",
    Effect.gen(function* () {
      const { sql, subscribe, db } = yield* frameServer()
      const marker = "private-stream-reason"
      yield* ThreadStore.use((store) => store.setEnv("mine", "PRIVATE_REASON", marker, "secret", external)).pipe(
        Effect.provide(storeAt(db)),
      )
      const peer = yield* subscribe()
      const changes = [
        { state: "running", since: 800, reason: null },
        { state: "idle", since: 801, reason: null },
        { state: "running", since: 802, reason: null },
        { state: "failed", since: 803, reason: `error: ${marker}` },
        { state: "failed", since: 803, reason: `retry: ${marker}` },
        { state: "failed", since: 804, reason: `retry: ${marker}` },
      ]
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (const { state, since, reason } of changes) {
            yield* sql`UPDATE threads SET run_state=${state}, run_reason=${reason}, run_since=${since} WHERE id='mine'`
          }
        }),
      )
      for (const change of changes) {
        expect(yield* nextFrame(peer, change.state)).toEqual({
          type: "thread_status",
          status: { ...change, reason: change.reason?.replace(marker, "[redacted]") ?? null },
        })
      }
    }),
  )

  streamTest(
    "matches GET messages including decoded attachments, boolean silent and persisted reasoning on both subscriptions",
    Effect.gen(function* () {
      const s = yield* frameServer()
      const peers = [
        yield* s.subscribe("?includeSilent=true"),
        yield* s.subscribe("?includeSilent=true&reasoning=true"),
      ]
      const attachments = [
        { type: "file", id: "attachment", path: "/sample", name: "sample", mimeType: "text/plain", size: 4 },
      ]
      const details = '{"kind":"summary"}'
      for (const silent of [true, false]) {
        const id = silent ? "attached" : "plain"
        const refs = silent ? attachments : null
        yield* s.sql`INSERT INTO messages(id, thread_id, role, content, created_at, attachments, silent, reasoning_content, reasoning_details, status)
          VALUES (${id}, 'mine', 'assistant', 'answer', 1000, ${refs && JSON.stringify(refs)}, ${Number(silent)}, 'reasoning', ${details}, 'completed')`
        const page = yield* s.request(`${prefix}/threads/mine/messages?includeSilent=true`, { headers: bearer(s.key) })
        expect(page.status).toBe(200)
        const { messages } = z.object({ messages: z.array(z.looseObject({ id: z.string() })) }).parse(yield* json(page))
        const row = messages.find((message) => message.id === id)
        expect(row).toMatchObject({
          attachments: refs,
          silent,
          reasoning_content: "reasoning",
          reasoning_details: details,
        })
        for (const peer of peers) {
          expect(yield* messageFrame(peer, id)).toEqual(row)
        }
      }
    }),
  )
})
