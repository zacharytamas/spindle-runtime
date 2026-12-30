import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import type { Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import * as Statement from "effect/sql/Statement"
import { TestClock } from "effect/testing"
import { copyFile, ensureAttachmentsDir } from "#runtime/store/copies.ts"
import { name, parent, parseFilePath } from "#runtime/store/file-path.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { external } from "#runtime/store/model.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { inMemory, storeAt, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

// FileStore: writeFile(id, parsedPath, bytes, mimeType, options, origin); readFile/unlinkFile(id, parsedPath, origin).
const newThread = () => ThreadStore.use((store) => store.createThread({ agentId: "assistant" }))
const mime = "application/octet-stream"
const MiB = 1024 * 1024
const path = parseFilePath("/sample")
const counts = (sql: SqlClient) => sql`SELECT (SELECT count(*) FROM files WHERE path <> '/') AS entries,
  (SELECT count(*) FROM file_chunks) AS chunks`

type StoreTest = Effect.gen.Return<void, unknown, Layer.Success<typeof inMemory>>
const inStore = (body: () => StoreTest) => Effect.gen(body).pipe(Effect.provide(inMemory))

describe("Thread file store", () => {
  it("path rules 1, 2, 4: parsing yields canonical paths and splits only on forward slashes", () => {
    for (const input of ["a/b\\c", "/a/b\\c/"]) {
      const parsed = parseFilePath(input)
      expect(parsed).toBe("/a/b\\c")
      expect(name(parsed)).toBe("b\\c")
      expect(parent(parsed)).toBe("/a")
    }
    expect(parent(parseFilePath("a"))).toBe("/")
    expect(parseFilePath("/")).toBe("/")
  })

  it.effect("storage rule 1: files use a strict rowid-free table and chunks a strict rowid table", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient
      expect(
        yield* sql`SELECT name, wr, strict FROM pragma_table_list
        WHERE name IN ('files', 'file_chunks') ORDER BY name`,
      ).toEqual([
        { name: "file_chunks", wr: 0, strict: 1 },
        { name: "files", wr: 1, strict: 1 },
      ])
    }).pipe(Effect.provide(inMemory)),
  )

  it.effect("path rule 3: the store refuses moving or removing an empty root", () =>
    inStore(function* () {
      const files = yield* FileStore
      const { id } = yield* newThread()
      const root = parseFilePath("/")
      const refused = { _tag: "Failure", failure: { _tag: "FileRefused" } }
      expect(yield* Effect.result(files.moveFile(id, root, path, external))).toMatchObject(refused)
      expect(yield* Effect.result(files.rmdirFile(id, root, external))).toMatchObject(refused)
      expect(yield* files.statFile(id, root, external)).toMatchObject({ path: "/", isDirectory: true })
    }),
  )

  it.effect("performance guard 4: move searches descendants by an indexed path range", () =>
    inStore(function* () {
      const sql = yield* SqlClient
      const files = yield* FileStore
      const { id } = yield* newThread()
      yield* files.writeFile(id, parseFilePath("dir/file"), Uint8Array.of(1), mime, undefined, external)
      let descendant: Statement.Statement<unknown> | undefined
      const observe: Statement.Transformer = (statement) => {
        if (/^\s*SELECT\s+max\(/iu.test(statement.compile()[0])) {
          descendant = statement
        }
        return Effect.succeed(statement)
      }
      yield* files
        .moveFile(id, parseFilePath("dir"), path, external)
        .pipe(Effect.provideService(Statement.CurrentTransformer, observe))
      expect.assert(descendant !== undefined, "move did not query descendant path lengths")
      const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN ${descendant}`
      const details = plan.map((row) => row.detail)
      expect(details).toContainEqual(expect.stringMatching(/path>\? AND path<\?/iu))
      expect(details).not.toContainEqual(expect.stringMatching(/SCAN files\b|\(thread_id=\?\)/iu))
    }),
  )

  it.effect("rules 1, 4, 10: replace keeps creation microseconds, versions identical bytes and drops old chunks", () =>
    inStore(function* () {
      const files = yield* FileStore
      const sql = yield* SqlClient
      const { id } = yield* newThread()
      const bytes = new Uint8Array(MiB + 2)
      bytes.set([1, 2], MiB)
      yield* TestClock.adjust("1 second")
      const first = yield* files.writeFile(id, path, bytes, mime, undefined, external)
      expect(first).toMatchObject({ createdAt: 1_000_000, updatedAt: 1_000_000 })
      const chunks = () => sql<{ content_id: string; idx: number; size: number }>`
        SELECT content_id, idx, length(data) AS size FROM file_chunks ORDER BY idx`
      const original = yield* chunks()
      const oldId = original[0]?.content_id
      expect(oldId).toStrictEqual(expect.any(String))
      expect(original).toEqual([
        { content_id: oldId, idx: 0, size: MiB },
        { content_id: oldId, idx: 1, size: 2 },
      ])
      yield* TestClock.adjust("2 seconds")
      const next = yield* files.writeFile(id, path, bytes, mime, undefined, external)
      expect(next).toMatchObject({ createdAt: first.createdAt, updatedAt: 3_000_000 })
      const current = yield* chunks()
      const newId = current[0]?.content_id
      expect(newId).toStrictEqual(expect.any(String))
      expect(newId).not.toBe(oldId)
      expect(current).toEqual(original.map((row) => ({ ...row, content_id: newId })))
      expect(yield* sql`SELECT content_id FROM files WHERE thread_id = ${id} AND path = ${path}`).toEqual([
        { content_id: newId },
      ])
    }),
  )
})

describe("Thread file transactions", () => {
  it.effect("rules 1, 2; failure 1: a second-chunk storage failure rolls back chunks, file and new parents", () =>
    inStore(function* () {
      const sql = yield* SqlClient
      const files = yield* FileStore
      const { id } = yield* newThread()
      yield* sql`CREATE TRIGGER fail_chunk BEFORE INSERT ON file_chunks WHEN NEW.idx = 1
        BEGIN SELECT RAISE(ABORT, 'second chunk refused'); END`
      const write = files.writeFile(id, parseFilePath("new/leaf"), new Uint8Array(MiB + 1), mime, undefined, external)
      expect(yield* Effect.flip(write)).toMatchObject({ _tag: "SqlError" })
      expect(yield* counts(sql)).toEqual([{ entries: 0, chunks: 0 }])
    }),
  )

  it.effect("rules 1, 2; write fence: expiry during chunk insertion rolls back bytes and parents", () =>
    inStore(function* () {
      const sql = yield* SqlClient
      const files = yield* FileStore
      const { id } = yield* newThread()
      let expired = false
      const origin: WriteOrigin = { kind: "handle", flowId: null, terminated: null, expired: () => expired }
      const expireOnChunk: Statement.Transformer = (statement) => {
        if (/\binsert\b[\s\S]*?\bfile_chunks\b/iu.test(statement.compile()[0])) {
          expired = true
        }
        return Effect.succeed(statement)
      }
      const write = files.writeFile(id, parseFilePath("new/leaf"), new Uint8Array(MiB + 1), mime, undefined, origin)
      expect(
        yield* Effect.flip(write.pipe(Effect.provideService(Statement.CurrentTransformer, expireOnChunk))),
      ).toMatchObject({
        _tag: "HandleExpired",
      })
      expect(yield* counts(sql)).toEqual([{ entries: 0, chunks: 0 }])
    }),
  )

  for (const drop of ["replace", "unlink"] as const) {
    it.effect(
      `storage rule 1; rules 4, 11: ${drop} keeps chunks referenced by a second thread until its last unlink`,
      () =>
        inStore(function* () {
          const sql = yield* SqlClient
          const files = yield* FileStore
          const first = yield* newThread()
          const second = yield* newThread()
          const bytes = Uint8Array.of(11, 0, 255)
          yield* files.writeFile(first.id, path, bytes, mime, undefined, external)
          yield* sql`INSERT INTO files (thread_id, path, parent, name, is_directory, mime_type, size, content_id,
            metadata, width, height, created_at, updated_at)
          SELECT ${second.id}, path, parent, name, is_directory, mime_type, size, content_id,
            metadata, width, height, created_at, updated_at FROM files WHERE thread_id = ${first.id} AND path = ${path}`
          const shared = yield* sql<{
            content_id: string
          }>`SELECT content_id FROM files WHERE thread_id = ${second.id} AND path = ${path}`
          const contentId = shared[0]?.content_id
          expect(contentId).toStrictEqual(expect.any(String))
          const chunks = () => sql`SELECT idx, data FROM file_chunks WHERE content_id = ${contentId} ORDER BY idx`
          yield* drop === "replace"
            ? files.writeFile(first.id, path, Uint8Array.of(99), mime, undefined, external)
            : files.unlinkFile(first.id, path, external)
          expect(yield* chunks()).toEqual([{ idx: 0, data: bytes }])
          expect(yield* files.readFile(second.id, path, external)).toStrictEqual(bytes.buffer)
          yield* files.unlinkFile(second.id, path, external)
          expect(yield* chunks()).toStrictEqual([])
        }),
    )
  }

  // Two crossings of one file make two rows with one content id, so the content id alone cannot tell them apart.
  it.effect("rule 10: a second copy of the same content moved into the path invalidates a stream", () =>
    inStore(function* () {
      const sql = yield* SqlClient
      const files = yield* FileStore
      const { id } = yield* newThread()
      const source = parseFilePath("/source")
      yield* files.writeFile(id, source, Uint8Array.of(1), mime, undefined, external)
      yield* ensureAttachmentsDir(sql, id, 1)
      const copy = Effect.gen(function* () {
        const row = yield* copyFile(
          sql,
          { threadId: id, path: source },
          { threadId: id, mimeType: mime, metadata: "{}" },
          1,
        )
        expect.assert(row !== undefined)
        return parseFilePath(row.path)
      })
      const [first, second] = [yield* copy, yield* copy]
      yield* files.moveFile(id, first, path, external)
      const stream = yield* files.openStream(id, path, external)
      expect.assert(stream !== null)
      expect(yield* files.readChunk(id, path, stream, 0, external)).toEqual(Uint8Array.of(1))
      yield* files.unlinkFile(id, path, external)
      yield* files.moveFile(id, second, path, external)
      expect(yield* Effect.flip(files.readChunk(id, path, stream, 0, external))).toMatchObject({
        _tag: "FileRefused",
        reason: "changed while it was being read",
      })
    }),
  )
})

// Acquire both connections before taking the lock: opening a store also runs migrations.
const withWriterLock = (check: (id: string) => StoreTest) =>
  withDatabaseFile((filename) =>
    Effect.gen(function* (): StoreTest {
      const writer = yield* SqlClient
      const { id } = yield* newThread()
      const bytes = Uint8Array.of(1, 2, 3)
      const files = yield* FileStore
      yield* files.writeFile(id, path, bytes, mime, undefined, external)
      yield* Effect.gen(function* () {
        const reader = yield* SqlClient
        yield* reader`PRAGMA busy_timeout = 0`
        yield* writer`BEGIN IMMEDIATE`
        yield* Effect.gen(() => check(id)).pipe(Effect.ensuring(Effect.orDie(writer`ROLLBACK`)))
      }).pipe(Effect.provide(storeAt(filename)))
    }).pipe(Effect.provide(storeAt(filename))),
  )

describe("Thread file lock boundaries", () => {
  it.effect("rule 7: reading committed bytes does not need a write lock", () =>
    withWriterLock(function* (id) {
      const files = yield* FileStore
      expect(yield* files.readFile(id, path, external)).toStrictEqual(Uint8Array.of(1, 2, 3).buffer)
    }),
  )

  it.effect("storage rule 1 (256 MiB limit): an oversized write is refused before taking the write lock", () =>
    withWriterLock(function* (id) {
      const files = yield* FileStore
      const sql = yield* SqlClient
      const tooLarge = new Uint8Array(256 * MiB + 1)
      const write = files.writeFile(id, parseFilePath("new/large"), tooLarge, mime, undefined, external)
      expect(yield* Effect.flip(write)).toMatchObject({ message: expect.stringMatching(/256\s*MiB|268435456/iu) })
      expect(yield* counts(sql)).toEqual([{ entries: 1, chunks: 1 }])
    }),
  )
})
