import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { appLayer, json } from "#runtime/test/server/app.ts"
import { listing, thread } from "#runtime/test/server/listing-fixtures.ts"
import { classify, insert } from "#runtime/test/server/message-file-fixtures.ts"

const sample = decodeURIComponent(new URL("../../../conformance/fixtures/client-api", import.meta.url).pathname)

describe("client listing projection", () => {
  it.effect("returns the exact entry, uses the run state alone and exposes the reason only for failure", () =>
    Effect.gen(function* () {
      const { sql, page } = yield* listing
      yield* thread("root", { agent: "other", owner: "key:operator" })
      yield* thread("child", { parent: "root" })
      yield* sql`UPDATE threads SET tags='["one","two"]', run_reason='handoff' WHERE id='child'`
      const read = page("?agent_id=assistant")
      expect(yield* read).toEqual({
        total: 1,
        hasMore: false,
        threads: [
          {
            id: "child",
            parent: "root",
            user_id: "key:operator",
            agent_id: "assistant",
            tags: ["one", "two"],
            created_at: 1,
            last_activity_at: 1,
            terminated: null,
            last_message_at: null,
            last_message_preview: null,
            status: "idle",
            status_reason: null,
            agent: { name: "assistant", title: "assistant", side_a_backing: "prompt", side_b_backing: "human" },
          },
        ],
      })
      yield* sql`UPDATE threads SET run_state='running', run_reason=NULL WHERE id='child'`
      expect((yield* read).threads).toMatchObject([{ status: "running", status_reason: null }])
      yield* sql`UPDATE threads SET run_state='failed', run_reason='vendor.failure', terminated_at=8999888 WHERE id='child'`
      expect((yield* read).threads).toMatchObject([
        { status: "failed", status_reason: "vendor.failure", terminated: 8_999_888 },
      ])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("falls back to the stored agent id for both name and title when its definition is gone", () =>
    Effect.gen(function* () {
      const { page } = yield* listing
      yield* thread("old", { agent: "retired/archivist" })
      expect((yield* page()).threads).toMatchObject([
        { agent_id: "retired/archivist", agent: { name: "retired/archivist", title: "retired/archivist" } },
      ])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("projects tags and agent labels with each listed thread's current secrets", () =>
    Effect.gen(function* () {
      const { sql, page } = yield* listing
      const marker = "fixture-label"
      for (const id of ["public", "private"]) {
        yield* thread(id, { agent: "sample/labeled" })
      }
      yield* sql`UPDATE threads SET tags='["fixture-label","visible"]'`
      yield* classify("private", marker)
      expect((yield* page()).threads).toMatchObject(
        [
          ["public", marker],
          ["private", "[redacted]"],
        ].map(([id, label]) => ({
          id,
          tags: [label, "visible"],
          agent: {
            title: label,
            description: `Description with ${label}`,
            icon: label,
            side_a_backing: "human",
            side_b_backing: "handler",
          },
        })),
      )
    }).pipe(Effect.provide(appLayer([], sample))),
  )

  it.effect("previews the newest visible message by time and screens again after collapsing whitespace", () =>
    Effect.gen(function* () {
      const { page } = yield* listing
      yield* thread("room")
      const secret = "private phrase"
      yield* insert("room", "first", 5_999_999)
      yield* insert("room", "visible", 5_999_999, { content: "  Read\t private\n\tphrase   here.  " })
      yield* insert("room", "later-insert", 3_000_000)
      yield* insert("room", "silent", 6_000_000, { silent: true })
      yield* insert("room", "nested", 7_000_000, { depth: 1, parent_id: "visible" })
      expect((yield* page()).threads).toMatchObject([
        { last_message_preview: "Read private phrase here.", last_message_at: 5 },
      ])
      yield* classify("room", secret)
      expect((yield* page()).threads).toMatchObject([
        {
          last_message_preview: "Read [redacted] here.",
          last_message_at: 5,
          last_activity_at: 7,
        },
      ])
      yield* insert("room", "literal", 8_000_000, { content: "Read exact\tspacing here." })
      yield* classify("room", "exact\tspacing")
      expect((yield* page()).threads).toMatchObject([{ last_message_preview: "Read [redacted] here." }])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("returns null preview for a newest visible message with empty or null content", () =>
    Effect.gen(function* () {
      const { page } = yield* listing
      yield* thread("room")
      yield* insert("room", "older", 2_000_000)
      for (const [id, content, seconds] of [
        ["empty", "", 3],
        ["null", null, 4],
      ] as const) {
        yield* insert("room", id, seconds * 1_000_000, { content })
        expect((yield* page()).threads).toMatchObject([{ last_message_preview: null, last_message_at: seconds }])
      }
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("cuts previews at 200 Unicode code points and keeps redaction markers whole at the cut", () =>
    Effect.gen(function* () {
      const { page } = yield* listing
      yield* thread("room")
      const secret = "classified-value"
      yield* classify("room", secret)
      const faces = "🐟".repeat(200)
      for (const [id, at, content, expected] of [
        ["long", 1, `${faces}Z`, faces],
        ["fits", 2, `${"🐟".repeat(190) + secret}Z`, `${"🐟".repeat(190)}[redacted]`],
        ["crosses", 3, `${"🐟".repeat(195) + secret}Z`, "🐟".repeat(195)],
      ] as const) {
        yield* insert("room", id, at, { content })
        expect((yield* page()).threads).toMatchObject([{ last_message_preview: expected }])
      }
    }).pipe(Effect.provide(appLayer())),
  )

  for (const [field, value] of [
    ["id", "entry-identifier"],
    ["agent_id", "assistant"],
    ["user_id", "owner-identifier"],
    ["parent", "parent-identifier"],
  ] as const) {
    it.effect(`refuses a page with a classified ${field} without disclosing the identifier`, () =>
      Effect.gen(function* () {
        const { get } = yield* listing
        yield* thread("parent-identifier", { agent: "other", owner: "key:owner-identifier" })
        yield* thread("entry-identifier", { parent: "parent-identifier" })
        yield* classify("entry-identifier", value)
        const r = yield* get("?agent_id=assistant")
        const body = yield* json(r)
        expect([r.status, body]).toEqual([500, { error: { code: expect.any(String), message: expect.any(String) } }])
        expect(JSON.stringify(body)).not.toContain(value)
      }).pipe(Effect.provide(appLayer())),
    )
  }
})
