import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import * as Statement from "effect/sql/Statement"
import { attempt } from "#conformance/scenarios/harness.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { parseFilePath } from "#runtime/store/file-path.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { external, HandleExpired, originFlow } from "#runtime/store/model.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { childHandle, invoke, seedChild, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory, storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const path = parseFilePath("/sample")
const mime = "application/octet-stream"
const rows = SqlClient.use(
  (sql) => sql`SELECT
  (SELECT count(*) FROM files WHERE is_directory=0) files, (SELECT count(*) FROM files WHERE is_directory=1) dirs,
  (SELECT count(*) FROM file_chunks) chunks, (SELECT count(*) FROM queue) queued,
  (SELECT count(*) FROM messages) messages, (SELECT count(*) FROM threads) threads,
  (SELECT count(*) FROM subagents) children, (SELECT count(*) FROM subagent_waits) waits`,
)

it.effect("chunk lifetime follows the last copy after replacement and unlink of its source", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const files = yield* FileStore
    const sql = yield* SqlClient
    const data = new Uint8Array(1024 * 1024 + 17)
    data.set([251, 252, 253], 0)
    data.set([23, 24, 25], data.length - 3)
    const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", data))
    const child = (yield* seedChild(id)).id
    // The two sources have equal bytes but independent content IDs. Each starts with two chunks.
    const paths = [path, parseFilePath("/other")]
    for (const from of paths) {
      yield* files.writeFile(id, from, data, mime, undefined, external)
    }
    const sources = yield* sql<{
      path: string
      content_id: string
    }>`SELECT path,content_id FROM files WHERE thread_id=${id}`
    const chunkCounts = () =>
      sql`SELECT content_id,count(*) AS n FROM file_chunks GROUP BY content_id ORDER BY content_id`
    const before = yield* chunkCounts()
    expect(before.map((r) => r.n)).toStrictEqual([2, 2])
    const sent = yield* invoke(id, "subagent_message", {
      agent: "asker",
      reference: child,
      content: "files",
      attachments: paths,
    })
    expect(sent, sent.error).toMatchObject({ status: "success" })
    yield* settled(child)
    const msg = (yield* storedMessages(child)).messages.find((m) => m.content === "files")
    const refs = msg?.attachments ?? []
    expect(refs.map((r) => r.id)).toStrictEqual(paths.map((p) => sources.find((r) => r.path === p)?.content_id))
    expect(yield* chunkCounts()).toStrictEqual(before)
    yield* files.writeFile(id, path, Uint8Array.of(3), mime, undefined, external)
    yield* files.unlinkFile(id, parseFilePath("/other"), external)
    for (const ref of refs) {
      const target = parseFilePath(ref.path)
      const count = () => sql`SELECT count(*) AS n FROM file_chunks WHERE content_id=${ref.id}`
      expect(yield* count()).toEqual([{ n: 2 }])
      const content = yield* files.readFile(child, target, external)
      expect.assert(content)
      expect(new Uint8Array(yield* Effect.promise(() => crypto.subtle.digest("SHA-256", content)))).toStrictEqual(
        new Uint8Array(digest),
      )
      yield* files.unlinkFile(child, target, external)
      expect(yield* count()).toEqual([{ n: 0 }])
    }
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("a regular file at the target /attachments refuses the copy and remains readable", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const child = (yield* seedChild(id)).id
    const files = yield* FileStore
    const occupied = parseFilePath("/attachments")
    yield* files.writeFile(id, path, Uint8Array.of(65), mime, undefined, external)
    yield* files.writeFile(child, occupied, Uint8Array.of(66), mime, undefined, external)
    const before = yield* rows
    const sent = yield* invoke(id, "subagent_message", {
      agent: "asker",
      reference: child,
      content: "no room",
      attachments: [path],
    })
    expect(yield* rows).toStrictEqual(before)
    const content = yield* files.readFile(child, occupied, external)
    expect(content && new Uint8Array(content)).toStrictEqual(Uint8Array.of(66))
    expect(sent.status).toBe("error")
    expect(sent.error).toContain("/attachments")
  }).pipe(Effect.provide(treeSetup().layer)),
)

// Observe the real store transaction. The handle expires as soon as both the copy and its admission
// (or blocking wait) have reached SQL, whichever statement runs last.
const cutAtCommit = (operation: "create" | "relay") => {
  let admitted = false
  let copied = false
  let refusedByFence = false
  const recordRefusal = (error: unknown) =>
    Effect.sync(() => {
      refusedByFence ||= error instanceof HandleExpired
    })
  const inserts: { sql: string; params: readonly unknown[] }[] = []
  const observe: Statement.Transformer = (statement) => {
    const [text, params] = statement.compile()
    const sql = text.replaceAll('"', "").replaceAll(/\s+/gu, " ").trim()
    if (params.includes(path) && /\binsert\b.*\binto files\b.*\bselect\b.*\bfrom files\b/iu.test(sql)) {
      copied = true
      inserts.push({ sql, params })
    }
    if ((operation === "relay" ? /\binsert\s+into\s+queue\b/iu : /\binsert\s+into\s+subagent_waits\b/iu).test(sql)) {
      admitted = true
    }
    return Effect.succeed(statement)
  }
  const expired = () => copied && admitted
  const fenced = (origin: WriteOrigin): WriteOrigin => ({
    ...(origin.kind === "handle" ? origin : { kind: "handle", flowId: originFlow(origin), terminated: null }),
    expired: () => expired() || (origin.kind === "handle" && origin.expired()),
  })
  const create = Layer.effect(
    SubagentStore,
    SubagentStore.use((s) =>
      Effect.succeed(
        SubagentStore.of({
          ...s,
          create: (id, given, origin, ...rest) =>
            s
              .create(id, given, fenced(origin), ...rest)
              .pipe(Effect.provideService(Statement.CurrentTransformer, observe), Effect.tapError(recordRefusal)),
        }),
      ),
    ),
  )
  const relay = Layer.effect(
    RunStore,
    RunStore.use((s) =>
      Effect.succeed(
        RunStore.of({
          ...s,
          admit: (id, entry, claim, origin, ...rest) =>
            s
              .admit(id, entry, claim, fenced(origin), ...rest)
              .pipe(Effect.provideService(Statement.CurrentTransformer, observe), Effect.tapError(recordRefusal)),
        }),
      ),
    ),
  )
  const relationship = { agent: "asker", blocking: true, maxInstances: 1, initAttachmentsProperty: "files" }
  const services = operation === "create" ? Layer.provideMerge(create, inMemory) : Layer.provideMerge(relay, inMemory)
  return {
    layer: makeLayer(treeSetup({}, { side: { subagents: [relationship] } }).setup, { stores: services }),
    inserts,
    expired,
    refusedByFence: () => refusedByFence,
  }
}

for (const kind of ["new child", "continued singleton", "subagent_message", "relayed ref"] as const) {
  it.effect(`the final fence rolls back the ${kind} copy and its admission`, () => {
    const relay = kind === "relayed ref"
    const cut = cutAtCommit(relay || kind === "subagent_message" ? "relay" : "create")
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const child = kind === "new child" ? undefined : (yield* seedChild(id)).id
      const files = yield* FileStore
      yield* files.writeFile(id, path, Uint8Array.of(65), mime, undefined, external)
      const ref = yield* files.attachmentRef(id, path, external)
      expect.assert(ref)
      const state = yield* stateAtRest(id)
      const before = yield* rows
      if (relay && child) {
        const target = yield* Effect.promise(() => childHandle(state, child))
        const outcome = yield* Effect.promise(() =>
          attempt(() => target.queueMessage({ role: "user", content: "copy", attachments: [ref] })),
        )
        expect(outcome).toBe("HandleExpired")
      } else {
        // A direct lifecycle call can surface expiration as a rejected handle or as an unsuccessful tool result.
        const call = () =>
          kind === "subagent_message"
            ? state.invokeTool("subagent_message", {
                agent: "asker",
                reference: child,
                content: "blocked",
                attachments: [path],
              })
            : state.invokeTool("subagent_create", { agent: "asker", name: "blocked", arguments: { files: [path] } })
        const accepted = yield* Effect.promise(() =>
          call().then(
            (r) => r.status === "success",
            () => false,
          ),
        )
        expect(accepted).toBe(false)
      }
      expect(
        cut.expired(),
        "the transaction must reach the file insert and the admission before the fence expires",
      ).toBe(true)
      expect(cut.refusedByFence()).toBe(true)
      expect(yield* rows).toStrictEqual(before)
      if (relay) {
        expect(cut.inserts).toHaveLength(1)
        const [insert] = cut.inserts
        expect(insert?.sql).toMatch(/\bwhere\b.*\bcontent_id\s*=\s*\?/iu)
        expect(insert?.params).toStrictEqual(expect.arrayContaining([id, path, ref.id]))
      }
    }).pipe(Effect.provide(cut.layer))
  })
}
