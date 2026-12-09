import { describe, expect } from "@effect/vitest"
import { Effect } from "effect"
import { copyFile, ensureAttachmentsDir } from "#runtime/store/copies.ts"
import { parseFilePath } from "#runtime/store/file-path.ts"
import { text } from "#runtime/test/server/app.ts"
import { nextFrame } from "#runtime/test/server/durable-frame-fixtures.ts"
import {
  deleted,
  deleteWithStreams,
  gone,
  purgeServer,
  responseBody,
  seedNote,
  tree,
} from "#runtime/test/server/purge-fixtures.ts"
import { openStream, path, streamTest } from "#runtime/test/server/stream-fixtures.ts"

describe("DELETE thread", () => {
  streamTest(
    "checks credentials, existence and owner access in order",
    Effect.gen(function* () {
      const s = yield* purgeServer()
      yield* tree(s)
      const other = yield* s.issue("other", "owner")
      yield* s.sql`INSERT INTO threads(id,agent_id,arguments,created_at,owner,purged_at)
      VALUES ('tomb','assistant','{}',1,'key:owner',2)`
      for (const id of ["P", "absent", "tomb"]) {
        expect(yield* responseBody(yield* s.request(`threads/${id}`, "DELETE", null), 401)).toMatchObject({
          error: { code: "unauthenticated" },
        })
      }
      for (const id of ["absent", "tomb"]) {
        expect(yield* responseBody(yield* s.remove(id, other), 404)).toMatchObject({
          error: { code: "thread_not_found" },
        })
      }
      expect(yield* responseBody(yield* s.remove("P", other), 403)).toMatchObject({ error: { code: "forbidden" } })
      expect(yield* s.sql`SELECT id FROM threads WHERE deleting_at IS NOT NULL`).toEqual([])
    }),
  )

  for (const scope of ["owner", "admin"] as const) {
    streamTest(
      `lets the ${scope} delete a tree, closes its streams and returns 404 on every member route`,
      Effect.gen(function* () {
        const s = yield* purgeServer()
        yield* tree(s)
        const ids = ["P", "C", "G"] as const
        const peers = []
        for (const id of ids) {
          const peer = yield* openStream(s.port, path(id), s.owner)
          expect(yield* nextFrame(peer, "snapshot")).toMatchObject({ type: "thread_status" })
          peers.push(peer)
        }
        yield* deleteWithStreams(s, ids, peers, s[scope])
        for (const id of ids) {
          yield* gone(s, id)
        }
        expect(yield* responseBody(yield* s.request("threads"), 200)).toMatchObject({ threads: [], total: 0 })
        expect(yield* s.sql`SELECT id FROM threads`).toEqual([])
        expect(yield* s.sql`SELECT thread FROM deletion_members`).toEqual([])
      }),
    )
  }

  streamTest(
    "keeps the outside thread's file copy readable with its original chunks",
    Effect.gen(function* () {
      const s = yield* purgeServer()
      yield* tree(s)
      yield* seedNote(s, "C")
      yield* ensureAttachmentsDir(s.sql, "P", 1)
      const file = yield* copyFile(
        s.sql,
        { threadId: "C", path: parseFilePath("/note") },
        { threadId: "P", mimeType: "text/plain", metadata: "{}" },
        1,
      )
      expect.assert(file)
      expect(file.content_id).toBe("note-bytes")
      yield* deleted(yield* s.remove("C"), ["C", "G"])
      const r = yield* s.request(`threads/P/fs${file.path}`)
      expect([r.status, yield* text(r)]).toEqual([200, "note"])
      expect(yield* s.sql`SELECT thread_id, path FROM files WHERE content_id='note-bytes'`).toEqual([
        { thread_id: "P", path: file.path },
      ])
      expect(yield* s.sql`SELECT idx,hex(data) AS bytes FROM file_chunks WHERE content_id='note-bytes'`).toEqual([
        { idx: 0, bytes: "6E6F7465" },
      ])
    }),
  )
})
