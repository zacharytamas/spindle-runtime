import { expect, it } from "@effect/vitest"
import { definePrompt, defineTool } from "@standardagents/spec"
import type { AttachmentRef, ThreadState } from "@standardagents/spec"
import { Effect, Fiber, FileSystem } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { attempt, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { PlatformLive } from "#platform"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { parseFilePath } from "#runtime/store/file-path.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { external } from "#runtime/store/model.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { conformanceModules, fixture } from "#runtime/test/cli/chat-process.ts"
import { exists, query, setupWithPrefix, spindle, threadIn, until } from "#runtime/test/cli/processes.ts"
import {
  childHandle,
  createCall,
  invoke,
  results,
  row,
  settled,
  treeSetup,
} from "#runtime/test/execution/tree-fixtures.ts"
import { calls, childOf, pending, resultText, upwardSetup } from "#runtime/test/execution/upward-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"
import { plainSelectAt, sealedFor } from "#runtime/test/store/env-rows.ts"

const token = "writer-only-7e45c91"
const privatePath = `/notes/draft-${token}.txt`
// M3b-6a fix round 1, R2: a relayed queueMessage refuses a classified selector, so a relay copies from a public path.
const publicPath = "/notes/draft.txt"
const visiblePath = "/notes/draft-[redacted].txt"
const rawMeta = { [`key-${token}`]: { tags: [`from ${token}`, "public"] } }
const safeMeta = { "key-[redacted]": { tags: ["from [redacted]", "public"] } }
const fallbackMime = "application/octet-stream"
const bytes = Uint8Array.of(0, 255, 65)
const copyPath = /^\/attachments\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu

const sourceFile = (id: string, path = privatePath, data = bytes) =>
  Effect.gen(function* () {
    const files = yield* FileStore
    const record = yield* files.writeFile(
      id,
      parseFilePath(path),
      data,
      `application/x-${token}`,
      { metadata: rawMeta, width: 17, height: 23 },
      external,
    )
    const sql = yield* SqlClient
    const [source] = yield* sql<{
      content_id: string
    }>`SELECT content_id FROM files WHERE thread_id=${id} AND path=${path}`
    expect.assert(source)
    return {
      type: "file",
      id: source.content_id,
      path,
      name: record.name,
      mimeType: record.mimeType,
      size: record.size,
      width: 17,
      height: 23,
    } satisfies AttachmentRef
  })

const classify = (id: string) =>
  Effect.flatMap(stateAtRest(id), (state) => Effect.promise(() => state.setEnv("TOKEN", token, { type: "secret" })))
const chunks = SqlClient.use((sql) =>
  Effect.map(sql<{ n: number }>`SELECT count(*) AS n FROM file_chunks`, ([r]) => r?.n),
)
const effects = SqlClient.use(
  (sql) => sql`SELECT
  (SELECT count(*) FROM threads) threads, (SELECT count(*) FROM subagents) children,
  (SELECT count(*) FROM files WHERE is_directory=0) files, (SELECT count(*) FROM files WHERE is_directory=1) dirs,
  (SELECT count(*) FROM queue) admissions, (SELECT count(*) FROM messages) messages,
  (SELECT count(*) FROM subagent_waits) waits, (SELECT count(*) FROM file_chunks) chunks`,
)
const copies = (id: string) =>
  SqlClient.use(
    (sql) =>
      sql<{ path: string }>`SELECT path FROM files WHERE thread_id=${id} AND parent='/attachments' ORDER BY path`,
  )

// The supervisor can dequeue before the assertion. Capture the payload exactly as SQLite first stored it.
const captureAdmissions = Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`CREATE TEMP TABLE admission_payloads (thread_id TEXT, payload TEXT)`
  yield* sql`CREATE TEMP TRIGGER capture_admission AFTER INSERT ON queue
    BEGIN INSERT INTO admission_payloads VALUES(NEW.thread_id, NEW.payload); END`
  return (id: string, content: string, refs: AttachmentRef[] | null | undefined) =>
    Effect.gen(function* () {
      const records = yield* sql<{
        payload: string
      }>`SELECT payload FROM admission_payloads WHERE thread_id=${id} AND json_extract(payload,'$.content')=${content}`
      expect(records).toHaveLength(1)
      expect(records[0]?.payload).not.toContain(token)
      expect(JSON.parse(records[0]?.payload ?? "null")).toMatchObject({ attachments: refs })
    })
})

const verifyCopy = (
  id: string,
  ref: AttachmentRef | undefined,
  source: AttachmentRef,
  expectedName: string,
  description?: string,
  expectedBytes = bytes,
) =>
  Effect.gen(function* () {
    expect.assert(ref, "the recipient did not get an attachment")
    expect(ref).toStrictEqual({
      ...source,
      path: expect.stringMatching(copyPath),
      name: expectedName,
      mimeType: fallbackMime,
      ...(description !== undefined && { description }),
    })
    const target = yield* stateAtRest(id)
    const listing = yield* Effect.promise(() => target.readdirFile("/"))
    expect(listing.entries).toContainEqual(expect.objectContaining({ name: "attachments", isDirectory: true }))
    const entries = yield* Effect.promise(() => target.readdirFile("/attachments"))
    expect(entries.entries).toContainEqual(
      expect.objectContaining({
        path: ref.path,
        name: ref.path.split("/").at(-1),
        mimeType: fallbackMime,
        metadata: safeMeta,
        width: 17,
        height: 23,
        size: expectedBytes.length,
        isDirectory: false,
      }),
    )
    const sql = yield* SqlClient
    expect(yield* sql`SELECT content_id FROM files WHERE thread_id=${id} AND path=${ref.path}`).toEqual([
      { content_id: source.id },
    ])
    const content = yield* Effect.promise(() => target.readFile(ref.path))
    expect.assert(content)
    expect(new Uint8Array(content)).toStrictEqual(expectedBytes)
  })

const attachmentRelationship = { agent: "asker", initUserMessageProperty: "topic", initAttachmentsProperty: "files" }
const createSetup = (continuation: boolean, rewrite: boolean, saw: unknown[]) => {
  const requiredSchema = z.object({ topic: z.string(), files: z.array(z.string()) }).overwrite((args) => {
    saw.push(args.files)
    return { ...args, topic: args.topic.toUpperCase(), files: rewrite ? ["/rewritten.txt"] : args.files }
  })
  const env = upwardSetup([calls("finish", { result: "received" })], {
    setup: {
      side: {
        stopOnResponse: true,
        subagents: [
          { ...attachmentRelationship, blocking: continuation, maxInstances: 1, parentCommunication: "explicit" },
        ],
      },
    },
  })
  return makeLayer({
    ...env.setup,
    prompts: [
      definePrompt({
        name: "worker",
        model: "worker",
        prompt: "Review the files.",
        toolDescription: "review",
        tools: ["finish"],
        requiredSchema,
      }),
    ],
  })
}

for (const continuation of [false, true]) {
  const crossing = continuation ? "singleton continuation" : "create"

  it.effect(`${crossing} copies the raw selector while the schema and child see the redacted argument`, () => {
    const seen: unknown[] = []
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const existing = continuation ? yield* childOf(id, "explicit") : undefined
      if (existing) {
        yield* sourceFile(existing, privatePath, Uint8Array.of(67))
      }
      const raw = yield* sourceFile(id)
      yield* sourceFile(id, visiblePath, Uint8Array.of(66))
      yield* classify(id)
      const admission = yield* captureAdmissions
      const before = yield* chunks
      const result = yield* invoke(
        id,
        "subagent_create",
        createCall("asker", "worker", { topic: "inspect", files: [privatePath] }).arguments,
      )
      expect(result, result.error).toMatchObject({ status: "success" })
      const { children } = yield* stateAtRest(id)
      expect(children).toHaveLength(1)
      const child = children[0]?.reference
      expect.assert(child)
      if (existing) {
        expect(child).toBe(existing)
        expect(result.result).toBe("received")
      } else {
        expect(children[0]?.initialArguments).toStrictEqual({ topic: "INSPECT", files: [visiblePath] })
        expect((yield* row(child))?.arguments).toContain(visiblePath)
      }
      expect(seen).toContainEqual([visiblePath])
      yield* settled(child)
      const { messages } = yield* storedMessages(child)
      const initial = messages.find((m) => m.content === "INSPECT")
      expect(initial).toMatchObject({
        role: "user",
        metadata: { forwarded_from: id },
        attachments: [expect.anything()],
      })
      yield* admission(child, "INSPECT", initial?.attachments)
      expect(JSON.stringify(messages)).not.toContain(token)
      yield* verifyCopy(child, initial?.attachments?.[0], raw, "draft-[redacted].txt")
      expect(yield* copies(child)).toHaveLength(1)
      expect(yield* chunks).toBe(before)
    }).pipe(Effect.provide(createSetup(continuation, false, seen)))
  })

  it.effect(`${crossing} refuses a selector changed by the child schema and commits nothing`, () => {
    const seen: unknown[] = []
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      if (continuation) {
        yield* childOf(id, "explicit")
      }
      yield* sourceFile(id)
      yield* sourceFile(id, "/rewritten.txt", Uint8Array.of(66))
      yield* sourceFile(id, visiblePath, Uint8Array.of(67))
      yield* classify(id)
      const before = yield* effects
      const result = yield* invoke(
        id,
        "subagent_create",
        createCall("asker", "worker", { topic: "inspect", files: [privatePath] }).arguments,
      )
      expect(yield* effects).toStrictEqual(before)
      expect(result.status).toBe("error")
      expect(seen).toContainEqual([visiblePath])
      expect(result.error).toMatch(/files|attachment/iu)
      expect(result.error).not.toContain(token)
    }).pipe(Effect.provide(createSetup(continuation, true, seen)))
  })
}

it.effect("subagent_message advertises paths and admits one child-local file for the model call", () => {
  let reference = ""
  const { providers, layer } = treeSetup({
    byModel: {
      lead: {
        responses: [
          () => calls("subagent_message", { agent: "asker", reference, content: "review", attachments: [privatePath] }),
          { text: "done" },
        ],
      },
    },
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    reference = yield* childOf(id)
    yield* sourceFile(reference, privatePath, Uint8Array.of(66))
    const source = yield* sourceFile(id)
    yield* classify(id)
    const before = yield* chunks
    const admission = yield* captureAdmissions
    const beforeInvalid = yield* effects
    const invalid = yield* invoke(id, "subagent_message", {
      agent: "asker",
      reference,
      content: "invalid",
      attachments: [source],
    })
    expect(invalid.status).toBe("error")
    expect(yield* effects).toStrictEqual(beforeInvalid)
    yield* sendMessage(id, "send it")
    const tool = providers.lead.requests[0]?.tools?.find((t) => t.function.name === "subagent_message")
    expect(tool?.function.parameters).toMatchObject({
      properties: { attachments: { type: "array", items: { type: "string" } } },
    })
    const [result] = yield* results(id)
    expect(result, result?.content ?? "").toMatchObject({ tool_status: "success" })
    yield* settled(reference)
    const msg = (yield* storedMessages(reference)).messages.find((m) => m.content === "review")
    expect(msg).toMatchObject({ role: "user", metadata: { forwarded_from: id }, attachments: [expect.anything()] })
    yield* admission(reference, "review", msg?.attachments)
    yield* verifyCopy(reference, msg?.attachments?.[0], source, "draft-[redacted].txt")
    expect(yield* copies(reference)).toHaveLength(1)
    expect(yield* chunks).toBe(before)
  }).pipe(Effect.provide(layer))
})

for (const kind of ["missing", "directory"] as const) {
  for (const name of ["subagent_message", "subagent_create"] as const) {
    it.effect(`${name} names a ${kind} second path safely and rolls back the batch`, () =>
      Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const ref = name === "subagent_message" ? yield* childOf(id) : undefined
        yield* sourceFile(id, "/valid")
        const bad = `/${kind}-${token}`
        if (kind === "directory") {
          yield* sourceFile(id, `${bad}/leaf`)
        }
        yield* classify(id)
        const paths = ["/valid", bad]
        const before = yield* effects
        const result = yield* invoke(
          id,
          name,
          ref
            ? { agent: "asker", reference: ref, content: "read", attachments: paths }
            : { agent: "asker", name: "worker", arguments: { files: paths } },
        )
        expect(yield* effects).toStrictEqual(before)
        expect(result.status).toBe("error")
        expect(result.error).toContain(`/${kind}-[redacted]`)
        expect(result.error).not.toContain(token)
      }).pipe(
        Effect.provide(treeSetup({}, { side: { subagents: [{ ...attachmentRelationship, blocking: true }] } }).layer),
      ),
    )
  }
}

for (const direction of ["down", "up"] as const) {
  it.effect(
    `two-hop relay ${direction} reads the writer's version, redacts live display fields and records the last hop`,
    () =>
      Effect.gen(function* () {
        const root = (yield* createThread("assistant")).id
        const mid = yield* childOf(root)
        const leaf = yield* childOf(mid)
        const [writer, target] = direction === "down" ? [root, leaf] : [leaf, root]
        const state = yield* stateAtRest(writer)
        const source = yield* sourceFile(writer, publicPath)
        yield* sourceFile(mid, publicPath, Uint8Array.of(66))
        yield* sourceFile(target, publicPath, Uint8Array.of(67))
        const before = yield* chunks
        const admission = yield* captureAdmissions
        const currentRow = direction === "up" ? "late-child-only-value" : "public"
        const input = {
          ...source,
          size: 99,
          width: 88,
          height: 77,
          mimeType: "text/plain",
          name: `diagram-${token}`,
          description: `caption ${token} ${currentRow}`,
        }
        const end = yield* Effect.promise(async () => {
          const middle = direction === "down" ? await state.getChildThread(mid) : await state.getParentThread()
          expect.assert(middle)
          const handle = direction === "down" ? await middle.getChildThread(leaf) : await middle.getParentThread()
          expect.assert(handle)
          await state.setEnv("WRITER", token, { type: "secret" })
          return handle
        })
        // A separate writer rotates the row after the handle was issued. Only the live set still knows the old value.
        const sql = yield* SqlClient
        const rotated = yield* sealedFor(sql, writer, "WRITER", direction === "up" ? currentRow : "rotated-away")
        yield* sql`UPDATE thread_env SET sealed=${rotated} WHERE thread_id=${writer} AND name='WRITER'`
        yield* Effect.promise(() =>
          expect(end.queueMessage({ role: "user", content: "relayed", attachments: [input] })).resolves.toBeUndefined(),
        )
        yield* settled(target)
        const msg = (yield* storedMessages(target)).messages.find((m) => m.content === "relayed")
        expect(msg).toMatchObject({
          metadata: direction === "down" ? { forwarded_from: mid } : { subagent_id: mid },
          attachments: [expect.anything()],
        })
        yield* admission(target, "relayed", msg?.attachments)
        if (direction === "up") {
          expect(msg?.subagent_id).toBe(mid)
        }
        yield* verifyCopy(
          target,
          msg?.attachments?.[0],
          source,
          "diagram-[redacted]",
          direction === "up" ? "caption [redacted] [redacted]" : "caption [redacted] public",
        )
        expect(yield* copies(target)).toHaveLength(1)
        expect(yield* copies(mid)).toStrictEqual([])
        expect(yield* chunks).toBe(before)
      }).pipe(Effect.provide(treeSetup().layer)),
  )
}

for (const kind of ["stale", "inline"] as const) {
  it.effect(`relay refuses a valid ref followed by ${kind} input without committing any part`, () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const child = yield* childOf(id)
      const state = yield* stateAtRest(id)
      const target = yield* Effect.promise(() => childHandle(state, child))
      const first = yield* sourceFile(id, "/good")
      const second = yield* sourceFile(id, "/changed")
      yield* sourceFile(id, second.path, Uint8Array.of(99))
      const inline = { name: `inline-${token}`, mimeType: "text/plain", data: "YQ==" }
      yield* Effect.promise(() => state.setEnv("LOCAL", token, { type: "secret" }))
      if (kind === "inline") {
        yield* Effect.promise(() => state.queueMessage({ role: "user", content: "local", attachments: [inline] }))
        const [local] = yield* pending(id)
        expect(local?.payload.attachments).toMatchObject([
          { name: "inline-[redacted]", path: expect.stringMatching(copyPath) },
        ])
        const buffer = yield* Effect.promise(() => state.readFile(local?.payload.attachments[0].path))
        expect(buffer && new Uint8Array(buffer)).toStrictEqual(Uint8Array.of(97))
      }
      const bad = kind === "stale" ? second : inline
      const before = yield* effects
      const problem = yield* Effect.promise(() =>
        target.queueMessage({ role: "user", content: "batch", attachments: [first, bad] }).then(
          () => undefined,
          (error: Error) => error.message,
        ),
      )
      expect(yield* effects).toStrictEqual(before)
      expect(problem).toContain(kind === "stale" ? "/changed no longer holds" : "inline-[redacted]")
      expect(problem).not.toContain(token)
    }).pipe(Effect.provide(treeSetup().layer)),
  )
}

const closeTool = defineTool({
  description: "Close with mixed attachment inputs",
  args: z.object({ text: z.string(), files: z.array(z.unknown()) }),
  execute: async () => ({ status: "success", result: "ok" }),
})
const closeSide = {
  prompt: "worker",
  stopOnResponse: true,
  sessionStop: { name: "return_files", messageProperty: "text", attachmentsProperty: "files" },
  sessionFail: { name: "fail_files", messageProperty: "text", attachmentsProperty: "files" },
}
const closeConfig = { child: { sideA: closeSide }, tools: { return_files: closeTool, fail_files: closeTool } }

// The next dequeue continues this open session. Two already-taken entries have bound their callers to it.
const bindTwo = (child: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    const session = crypto.randomUUID()
    yield* sql`UPDATE threads SET session_id=${session},session_seq=1 WHERE id=${child}`
    for (const entry of [1, 2]) {
      yield* sql`INSERT INTO subagent_waits
    (wait_id,child,origin_flow,entry_seq,session_id,secret_names)
    VALUES(${crypto.randomUUID()},${child},${crypto.randomUUID()},${entry},${session},'[]')`
    }
  })
const answers = (child: string) =>
  SqlClient.use(
    (sql) =>
      sql<{
        wait_id: string
        result: string
        outcome: string
        attachments: string | null
      }>`SELECT wait_id,result,outcome,attachments
  FROM subagent_waits WHERE child=${child} ORDER BY entry_seq`,
  )

for (const mode of ["implicit", "explicit"] as const) {
  it.effect(`a valid ${mode} close copies once per input and shares those refs with every recipient`, () => {
    const late = "classified-during-settlement"
    let items: (string | AttachmentRef)[] = []
    const env = upwardSetup([() => calls("return_files", { text: "report ready", files: items })], closeConfig)
    return Effect.gen(function* () {
      const parent = yield* env.park
      const child = yield* childOf(parent.id, mode)
      yield* bindTwo(child)
      const raw = yield* sourceFile(child)
      const chart = Uint8Array.of(7, 8, 9, 10)
      const second = yield* sourceFile(child, "/chart.txt", chart)
      yield* Effect.promise(() => parent.state.writeFile("/chart.txt", "parent version", "text/plain"))
      items = [raw.path, { ...second, name: `chart-${token}`, description: `caption ${token} and ${late}` }]
      yield* classify(child)
      const sql = yield* SqlClient
      // Rotate the classified row inside settlement. The old value now exists only in the execution's live set.
      // A trigger cannot seal, so it writes the child's row sealed in advance (design note rule 32).
      const rotated = yield* sealedFor(sql, child, "TOKEN", "classified-during-settlement")
      yield* sql`CREATE TEMP TRIGGER rotate_at_close AFTER UPDATE OF session_id ON threads
        WHEN OLD.session_id IS NOT NULL AND NEW.session_id IS NULL
        BEGIN UPDATE thread_env SET sealed=${sql.literal(`'${rotated}'`)}
          WHERE thread_id=NEW.id AND thread_id=${sql.literal(`'${child}'`)} AND name='TOKEN'; END`
      const before = yield* chunks
      const close = yield* sendMessage(child, "finish")
      expect(close.outcome?.reason).toBe("session_stop")
      expect((yield* row(child))?.session_id).toBeNull()
      const waitRows = yield* answers(child)
      expect(waitRows).toMatchObject(
        [1, 2].map(() => ({ outcome: "success", result: "report ready", attachments: expect.any(String) })),
      )
      const [first, other] = waitRows
      expect.assert(first?.attachments && other?.attachments)
      const refs: AttachmentRef[] = JSON.parse(first.attachments)
      expect(refs).toHaveLength(2)
      expect(JSON.parse(other.attachments)).toStrictEqual(refs)
      const store = yield* SubagentStore
      for (const w of waitRows) {
        expect((yield* store.waitSnapshot(w.wait_id, child))?.answer).toMatchObject({ attachments: refs })
      }
      yield* verifyCopy(parent.id, refs[0], raw, "draft-[redacted].txt")
      yield* verifyCopy(parent.id, refs[1], second, "chart-[redacted]", "caption [redacted] and [redacted]", chart)
      expect(refs[0]?.path).not.toBe(refs[1]?.path)
      expect(yield* copies(parent.id)).toHaveLength(2)
      expect(yield* chunks).toBe(before)
      const entries = yield* pending(parent.id)
      if (mode === "implicit") {
        expect(entries).toMatchObject([
          { payload: { attachments: refs, subagent_id: child, content: resultText(child, "report ready") } },
        ])
      } else {
        expect(entries).toStrictEqual([])
      }
      const fields = [
        yield* sql`SELECT * FROM files WHERE thread_id=${parent.id}`,
        yield* sql`SELECT * FROM queue WHERE thread_id=${parent.id}`,
        yield* sql`SELECT * FROM subagent_waits WHERE child=${child}`,
      ]
      yield* parent.resume
      const messages = (yield* storedMessages(parent.id)).messages.filter((m) => m.subagent_id === child)
      expect(messages.map((m) => m.attachments)).toStrictEqual(mode === "implicit" ? [refs] : [])
      fields.push(yield* sql`SELECT * FROM messages WHERE thread_id=${parent.id}`)
      for (const secret of [token, late]) {
        expect(JSON.stringify(fields)).not.toContain(secret)
      }
    }).pipe(Effect.provide(env.layer))
  })
}

for (const bad of ["replaced ref", "inline data"] as const) {
  const failure = bad === "inline data"

  it.effect(
    `a ${failure ? "failed" : "successful"} close with ${bad} keeps the result and a safe omission note for both waits and the parent`,
    () => {
      let items: unknown[] = []
      const env = upwardSetup(
        [() => calls(failure ? "fail_files" : "return_files", { text: "analysis finished", files: items })],
        closeConfig,
      )
      return Effect.gen(function* () {
        const parent = yield* env.park
        const child = yield* childOf(parent.id)
        yield* bindTwo(child)
        const good = yield* sourceFile(child, "/first.txt")
        const ref = yield* sourceFile(child, `/second-${token}.txt`)
        yield* sourceFile(child, ref.path, Uint8Array.of(66))
        const inline = { name: `second-${token}.txt`, mimeType: "text/plain", data: "YQ==" }
        items = [good.path, failure ? inline : ref]
        yield* classify(child)
        const before = yield* chunks
        yield* sendMessage(child, "close")
        expect(yield* row(child)).toMatchObject({
          session_id: null,
          run_reason: failure ? "session_fail" : "session_stop",
        })
        expect(yield* SqlClient.use((sql) => sql`SELECT path FROM files WHERE thread_id=${parent.id}`)).toStrictEqual(
          [],
        )
        expect(yield* chunks).toBe(before)
        const waitRows = yield* answers(child)
        expect(waitRows).toHaveLength(2)
        const entries = yield* pending(parent.id)
        expect(entries).toHaveLength(1)
        const [entry] = entries
        expect(entry?.payload.subagent_id).toBe(child)
        expect(entry?.payload.content).toContain(failure ? "failed" : "returned")
        for (const text of [entry?.payload.content, ...waitRows.map((w) => w.result)]) {
          expect(text).toContain("analysis finished")
          expect(text).toContain("first.txt")
          expect(text).toContain("second-[redacted].txt")
          expect(text).not.toContain(token)
        }
        for (const w of waitRows) {
          expect(w.outcome).toBe(failure ? "failure" : "success")
          expect(JSON.parse(w.attachments ?? "[]") ?? []).toStrictEqual([])
        }
        expect(entry?.payload.attachments ?? []).toStrictEqual([])
        yield* parent.resume
        expect((yield* storedMessages(parent.id)).messages.find((m) => m.subagent_id === child)?.content).toBe(
          entry?.payload.content,
        )
      }).pipe(Effect.provide(env.layer))
    },
  )
}

it.effect(
  "a close copies a file for the live recipient only, skipping a terminated parent and an unobserved explicit close",
  () => {
    const env = upwardSetup(Array.from({ length: 3 }, () => calls("finish", { result: "done", files: ["/document"] })))
    return Effect.gen(function* () {
      const live = yield* env.park
      const other = (yield* createThread("assistant")).id
      const dead = yield* childOf(other)
      const sql = yield* SqlClient
      yield* sql`UPDATE threads SET terminated_at=1 WHERE id=${other}`
      yield* bindTwo(dead)
      const quiet = yield* childOf(live.id, "explicit")
      const heard = yield* childOf(live.id)
      for (const [child, parent, count] of [
        [dead, other, 0],
        [quiet, live.id, 0],
        [heard, live.id, 1],
      ] as const) {
        yield* sourceFile(child, "/document")
        yield* sendMessage(child, "finish")
        expect(yield* row(child)).toMatchObject({ session_id: null, run_reason: "session_stop" })
        const paths = yield* sql`SELECT path FROM files WHERE thread_id=${parent} ORDER BY path`
        if (count === 0) {
          expect(paths).toStrictEqual([])
          expect(yield* pending(parent)).toStrictEqual([])
        } else {
          expect(paths).toEqual([{ path: "/attachments" }, { path: expect.stringMatching(copyPath) }])
          expect((yield* pending(parent))[0]?.payload.attachments).toHaveLength(1)
        }
      }
      yield* live.resume
    }).pipe(Effect.provide(env.layer))
  },
)

for (const reason of ["session_stop", "session_fail"] as const) {
  it.effect(`the live blocking call gets the parent-local attachment on ${reason} in explicit mode`, () => {
    const failed = reason === "session_fail"
    const provider = new ScriptedProvider([
      calls("subagent_create", { agent: "asker", name: "review" }),
      { text: "finished" },
    ])
    const env = upwardSetup(
      [
        calls("prepare"),
        calls(failed ? "fail_files" : "return_files", { text: "review complete", files: ["/review"] }),
      ],
      {
        ...closeConfig,
        tools: {
          ...closeConfig.tools,
          prepare: defineTool({
            description: "Write the file before closing",
            execute: async (state: ThreadState) => {
              await state.writeFile("/review", "only in child", "text/plain")
              return ok("ready")
            },
          }),
        },
        setup: {
          provider,
          side: {
            stopOnResponse: true,
            subagents: [{ agent: "asker", blocking: true, parentCommunication: "explicit" }],
          },
        },
      },
    )
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* sendMessage(id, "review")
      const [result] = yield* results(id)
      expect(result).toMatchObject({
        name: "subagent_create",
        tool_status: failed ? "error" : "success",
        content: "review complete",
        attachments: [{ path: expect.stringMatching(copyPath), name: "review", mimeType: "text/plain" }],
      })
      const ref = result?.attachments?.[0]
      expect.assert(ref)
      const target = yield* stateAtRest(id)
      const content = yield* Effect.promise(() => target.readFile(ref.path))
      expect(content && new TextDecoder().decode(content)).toBe("only in child")
      expect((yield* Effect.promise(() => target.statFile(ref.path)))?.mimeType).toBe("text/plain")
      expect(yield* copies(id)).toEqual([{ path: ref.path }])
      const sql = yield* SqlClient
      expect(yield* sql`SELECT wait_id FROM subagent_waits`).toStrictEqual([])
      expect((yield* storedMessages(id)).messages.filter((m) => m.subagent_id)).toStrictEqual([])
    }).pipe(Effect.provide(env.layer))
  })
}

it.live(
  "SIGKILL before the parent stores its blocking result repairs the same attachment exactly once",
  () =>
    Effect.gen(function* () {
      const { db, gate, at } = yield* setupWithPrefix("spindle-result-file-")
      const fs = yield* FileSystem.FileSystem
      const defs = at("subagents")
      yield* fs.copy(fixture("subagents"), defs)
      yield* fs.symlink(conformanceModules, at("node_modules"))
      yield* fs.symlink(fixture("queue"), at("queue"))
      yield* fs.writeFileString(
        `${defs}/agents/agents/lead.ts`,
        `export default {
      name: "lead", hooks: ["relay_before"], sideB: { human: true },
      sideA: { prompt: "lead", stopOnResponse: true, subagents: [{ agent: "keeper", blocking: true, parentCommunication: "explicit" }] }
    }`,
      )
      yield* fs.writeFileString(
        `${defs}/agents/hooks/relay_before.ts`,
        `export default {
      id: "relay_before", hook: "before_create_message",
      execute: async (state, draft) => {
        if (draft.role === "tool" && draft.name === "subagent_create")
          await state.invokeTool("hold", {name: "unacknowledged"})
        return draft
      }
    }`,
      )
      const script = at("review.json")
      yield* fs.writeFileString(
        script,
        JSON.stringify({
          responses: [{ text: "done" }],
          byModel: {
            lead: {
              responses: [calls("subagent_create", { agent: "keeper", name: "private reviewer" }), { text: "done" }],
            },
            keeper: {
              responses: [calls("finish", { result: "review complete", files: ["/report-keeper-token-5d2f9e81.txt"] })],
            },
          },
        }),
      )
      const parent = yield* spindle(gate, [
        "run",
        "lead",
        "-m",
        "review",
        "--dir",
        defs,
        "--db",
        db,
        "--script",
        script,
      ])
      const exiting = yield* Effect.forkScoped(parent.exit)
      yield* until(
        "the tool-result hook or process exit",
        Effect.map(exists(at("tool-entered-unacknowledged")), (held) => held || !!exiting.pollUnsafe()),
      )
      expect(yield* exists(at("tool-entered-unacknowledged")), parent.err.join("\n")).toBe(true)
      const id = yield* threadIn(parent)
      const waits = yield* query(db, "SELECT origin_call,attachments,outcome FROM subagent_waits")
      expect(waits).toMatchObject([{ origin_call: expect.any(String), outcome: "success" }])
      yield* parent.signal("SIGKILL")
      yield* Fiber.join(exiting)
      const resultRows = () =>
        query(
          db,
          "SELECT tool_call_id,tool_status,content,attachments FROM messages WHERE thread_id=? AND role='tool' AND name='subagent_create'",
          [id],
        )
      expect(yield* resultRows()).toStrictEqual([])
      for (const _ of [1, 2]) {
        const reader = yield* spindle(gate, ["status", id, "--db", db])
        expect(yield* reader.exit, reader.err.join("\n")).toBe(0)
        const repaired = yield* resultRows()
        expect(repaired).toMatchObject([
          {
            tool_call_id: waits[0]?.origin_call,
            tool_status: "success",
            content: expect.stringContaining("review complete"),
            attachments: expect.any(String),
          },
        ])
        const refs = JSON.parse(String(repaired[0]?.attachments))
        expect(refs).toMatchObject([
          { path: expect.stringMatching(copyPath), name: "report-[redacted].txt", mimeType: fallbackMime },
        ])
        expect(refs).toStrictEqual(JSON.parse(String(waits[0]?.attachments)))
        expect(
          yield* query(
            db,
            "SELECT CAST(c.data AS TEXT) AS body FROM files f JOIN file_chunks c ON f.content_id=c.content_id WHERE f.thread_id=? AND f.path=?",
            [id, refs[0].path],
          ),
        ).toEqual([{ body: "keeper report" }])
        expect(yield* query(db, "SELECT wait_id FROM subagent_waits")).toStrictEqual([])
      }
    }).pipe(Effect.timeout("35 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  40_000,
)

it.effect("the same inline relay names the file while live and reports HandleExpired after the writer returns", () => {
  const inline = { name: "late.txt", mimeType: "text/plain", data: "YQ==" }
  const send = (target: ThreadState) => target.queueMessage({ role: "user", content: "inline", attachments: [inline] })
  let liveError: string | undefined
  let handle: ThreadState | undefined
  const remember = defineTool({
    description: "Retain the writer's child handle",
    execute: async (writer: ThreadState) => {
      const [child] = writer.children
      expect.assert(child)
      handle = await childHandle(writer, child.reference)
      liveError = await send(handle).then(
        () => undefined,
        (error: Error) => error.message,
      )
      return ok("retained")
    },
  })
  const { layer } = treeSetup({}, { tools: { remember } })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    yield* childOf(id)
    const before = yield* effects
    expect((yield* invoke(id, "remember")).result).toBe("retained")
    const expired = handle
    expect.assert(expired)
    const result = yield* Effect.promise(() => attempt(() => send(expired)))
    expect(yield* effects).toStrictEqual(before)
    expect(result).toBe("HandleExpired")
    expect(liveError).toContain("late.txt")
  }).pipe(Effect.provide(layer))
})

// Fix round 1, blocker 1: a second handle of the child classifies a value after the writer's handle was issued, by a
// row its definitions declare secret or by a secret row. The upward relay redacts it everywhere it persists.
const declaredField = defineTool({
  description: "Declare the child's field secret",
  variables: [{ name: "FIELD", type: "secret", required: false, description: "A field the child keeps private" }],
  execute: async () => ok("declared"),
})
for (const type of ["text", "secret"] as const) {
  it.effect(`an upward relay redacts a ${type} row the child classified after the handle, in message and file`, () => {
    const env = upwardSetup([], { tools: { declared: declaredField } })
    return Effect.gen(function* () {
      const parent = yield* env.park
      const child = yield* childOf(parent.id)
      const writer = yield* stateAtRest(child)
      const peer = yield* stateAtRest(child)
      const relay = yield* Effect.promise(() => writer.getParentThread())
      expect.assert(relay)
      const source = yield* sourceFile(child, publicPath)
      yield* Effect.promise(() => peer.setEnv("FIELD", token, { type }))
      expect(yield* Effect.promise(() => peer.envType("FIELD"))).toBe("secret")
      const admission = yield* captureAdmissions
      const before = yield* chunks
      const input = { role: "user", content: `ready ${token}`, metadata: { caption: token } } as const
      const attachments = [{ ...source, name: `draft-${token}.txt`, description: `caption ${token}` }]
      yield* Effect.promise(() => relay.queueMessage({ ...input, attachments }))
      yield* parent.resume
      const msg = (yield* storedMessages(parent.id)).messages.find((m) => m.subagent_id === child)
      expect(msg).toMatchObject({
        content: "ready [redacted]",
        metadata: { caption: "[redacted]", subagent_id: child },
        attachments: [expect.anything()],
      })
      yield* admission(parent.id, "ready [redacted]", msg?.attachments)
      yield* verifyCopy(parent.id, msg?.attachments?.[0], source, "draft-[redacted].txt", "caption [redacted]")
      expect(yield* chunks).toBe(before)
      const sql = yield* SqlClient
      const stored = [
        yield* sql`SELECT * FROM files WHERE thread_id=${parent.id}`,
        yield* sql`SELECT * FROM messages WHERE thread_id=${parent.id}`,
      ]
      expect(JSON.stringify(stored)).not.toContain(token)
    }).pipe(Effect.provide(env.layer))
  })
}

// Fix round 1, blocker 2: the parent's hook classifies the copy's path as a secret before the tool message is stored.
// The live insert drops the reference and says so, and recovery's repair after a SIGKILL must store the same.
for (const kill of [false, true]) {
  it.live(
    `a blocking result whose path the parent classified is dropped with a note when ${kill ? "repaired" : "live"}`,
    () =>
      Effect.gen(function* () {
        const { db, gate, at } = yield* setupWithPrefix("spindle-secret-path-")
        const fs = yield* FileSystem.FileSystem
        const defs = at("subagents")
        yield* fs.copy(fixture("subagents"), defs)
        yield* fs.symlink(conformanceModules, at("node_modules"))
        yield* fs.symlink(fixture("queue"), at("queue"))
        yield* fs.writeFileString(
          `${defs}/agents/agents/lead.ts`,
          `export default {
      name: "lead", hooks: ["relay_before"], sideB: { human: true },
      sideA: { prompt: "lead", stopOnResponse: true, subagents: [{ agent: "keeper", blocking: true, parentCommunication: "explicit" }] }
    }`,
        )
        yield* fs.writeFileString(
          `${defs}/agents/hooks/relay_before.ts`,
          `export default {
      id: "relay_before", hook: "before_create_message",
      execute: async (state, draft) => {
        if (draft.role === "tool" && draft.name === "subagent_create") {
          await state.setEnv("LAST_REPORT_PATH", draft.attachments[0].path, { type: "secret" })
          await state.invokeTool("hold", { name: "unacknowledged" })
        }
        return draft
      }
    }`,
        )
        const script = at("review.json")
        const files = ["/report-keeper-token-5d2f9e81.txt"]
        yield* fs.writeFileString(
          script,
          JSON.stringify({
            responses: [{ text: "done" }],
            byModel: {
              lead: {
                responses: [calls("subagent_create", { agent: "keeper", name: "private reviewer" }), { text: "done" }],
              },
              keeper: { responses: [calls("finish", { result: "review complete", files })] },
            },
          }),
        )
        const args = ["run", "lead", "-m", "review", "--dir", defs, "--db", db, "--script", script]
        const parent = yield* spindle(gate, args)
        const exiting = yield* Effect.forkScoped(parent.exit)
        yield* until(
          "the tool-result hook or process exit",
          Effect.map(exists(at("tool-entered-unacknowledged")), (held) => held || !!exiting.pollUnsafe()),
        )
        expect(yield* exists(at("tool-entered-unacknowledged")), parent.err.join("\n")).toBe(true)
        const id = yield* threadIn(parent)
        const [wait] = yield* query(db, "SELECT attachments FROM subagent_waits")
        const path = JSON.parse(String(wait?.attachments))[0]?.path
        expect(path).toMatch(copyPath)
        expect(yield* plainSelectAt(db, ["value"], (r) => r.thread_id === id && r.type === "secret")).toContainEqual({
          value: path,
        })
        if (kill) {
          yield* parent.signal("SIGKILL")
        } else {
          yield* fs.writeFileString(at("release-unacknowledged"), "")
        }
        yield* Fiber.join(exiting)
        for (const _ of [1, 2]) {
          const reader = yield* spindle(gate, ["status", id, "--db", db])
          expect(yield* reader.exit, reader.err.join("\n")).toBe(0)
          const rows = yield* query(
            db,
            "SELECT tool_status,content,attachments FROM messages WHERE thread_id=? AND role='tool' AND name='subagent_create'",
            [id],
          )
          expect(rows).toMatchObject([{ tool_status: "success", attachments: null }])
          expect(rows[0]?.content).toContain("review complete")
          expect(rows[0]?.content).toContain("because a stored path may not hold a secret value")
          expect(rows[0]?.content).not.toContain(path)
          expect(yield* query(db, "SELECT wait_id FROM subagent_waits")).toStrictEqual([])
        }
      }).pipe(Effect.timeout("35 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
    40_000,
  )
}

// Fix rule F4: the parent's hook deletes the copy of the child's file before the tool message is stored, and may
// classify the reference's name. The wait's reference is new on that message, so the live insert and recovery's repair
// after a SIGKILL both send it through D1's check, and both store the same error result without it.
for (const { kill, classify } of [
  { kill: false, classify: false },
  { kill: true, classify: false },
  { kill: false, classify: true },
  { kill: true, classify: true },
]) {
  it.live(
    `F4: a blocking result whose copy the parent deleted is stored as the same error when ${kill ? "repaired" : "live"}${classify ? ", with its name classified" : ""}`,
    () =>
      Effect.gen(function* () {
        const { db, gate, at } = yield* setupWithPrefix("spindle-deleted-copy-")
        const fs = yield* FileSystem.FileSystem
        const defs = at("subagents")
        yield* fs.copy(fixture("subagents"), defs)
        yield* fs.symlink(conformanceModules, at("node_modules"))
        yield* fs.symlink(fixture("queue"), at("queue"))
        yield* fs.writeFileString(
          `${defs}/agents/agents/lead.ts`,
          `export default {
      name: "lead", hooks: ["relay_before"], sideB: { human: true },
      sideA: { prompt: "lead", stopOnResponse: true, subagents: [{ agent: "keeper", blocking: true, parentCommunication: "explicit" }] }
    }`,
        )
        const label = classify
          ? 'await state.setEnv("REVIEW_LABEL", draft.attachments[0].name, { type: "secret" })'
          : ""
        yield* fs.writeFileString(
          `${defs}/agents/hooks/relay_before.ts`,
          `export default {
      id: "relay_before", hook: "before_create_message",
      execute: async (state, draft) => {
        if (draft.role === "tool" && draft.name === "subagent_create") {
          ${label}
          await state.unlinkFile(draft.attachments[0].path)
          await state.invokeTool("hold", { name: "unacknowledged" })
        }
        return draft
      }
    }`,
        )
        const script = at("review.json")
        const files = ["/report-keeper-token-5d2f9e81.txt"]
        yield* fs.writeFileString(
          script,
          JSON.stringify({
            responses: [{ text: "done" }],
            byModel: {
              lead: {
                responses: [calls("subagent_create", { agent: "keeper", name: "private reviewer" }), { text: "done" }],
              },
              keeper: { responses: [calls("finish", { result: "review complete", files })] },
            },
          }),
        )
        const args = ["run", "lead", "-m", "review", "--dir", defs, "--db", db, "--script", script]
        const parent = yield* spindle(gate, args)
        const exiting = yield* Effect.forkScoped(parent.exit)
        yield* until(
          "the tool-result hook or process exit",
          Effect.map(exists(at("tool-entered-unacknowledged")), (held) => held || !!exiting.pollUnsafe()),
        )
        expect(yield* exists(at("tool-entered-unacknowledged")), parent.err.join("\n")).toBe(true)
        const id = yield* threadIn(parent)
        const [wait] = yield* query(db, "SELECT attachments FROM subagent_waits")
        const [ref] = JSON.parse(String(wait?.attachments)) as AttachmentRef[]
        expect.assert(ref)
        expect(ref.path).toMatch(copyPath)
        expect(yield* query(db, "SELECT path FROM files WHERE thread_id=? AND path=?", [id, ref.path])).toStrictEqual(
          [],
        )
        if (kill) {
          yield* parent.signal("SIGKILL")
        } else {
          yield* fs.writeFileString(at("release-unacknowledged"), "")
        }
        yield* Fiber.join(exiting)
        const name = classify ? "[redacted]" : ref.name
        const note = `Spindle did not store the attachment ${name}, because the path ${JSON.stringify(ref.path)} does not exist, so a message cannot attach it`
        for (const _ of [1, 2]) {
          const reader = yield* spindle(gate, ["status", id, "--db", db])
          expect(yield* reader.exit, reader.err.join("\n")).toBe(0)
          const rows = yield* query(
            db,
            "SELECT tool_status,content,attachments FROM messages WHERE thread_id=? AND role='tool' AND name='subagent_create'",
            [id],
          )
          expect(rows).toEqual([{ tool_status: "error", content: `review complete\n\n${note}`, attachments: null }])
          expect(yield* query(db, "SELECT wait_id FROM subagent_waits")).toStrictEqual([])
        }
      }).pipe(Effect.timeout("35 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
    40_000,
  )
}

// Fix round 1, blocker 3: the selector's key is a parent secret, so redaction renames it, and the optional schema field
// drops the renamed key. Two absent values are not an unchanged selector, so the call commits nothing.
const selectorKey = "attachmentPaths"
const droppedSelectorSetup = (continuation: boolean) => {
  const env = upwardSetup([calls("finish", { result: "received" })], {
    setup: {
      side: {
        stopOnResponse: true,
        subagents: [
          {
            agent: "asker",
            initUserMessageProperty: "topic",
            initAttachmentsProperty: selectorKey,
            blocking: continuation,
            maxInstances: 1,
            parentCommunication: "explicit",
          },
        ],
      },
    },
  })
  const requiredSchema = z.object({ topic: z.string(), [selectorKey]: z.array(z.string()).optional() })
  return makeLayer({
    ...env.setup,
    prompts: [
      definePrompt({
        name: "worker",
        model: "worker",
        prompt: "Review the files.",
        toolDescription: "review",
        tools: ["finish"],
        requiredSchema,
      }),
    ],
  })
}
for (const continuation of [false, true]) {
  const crossing = continuation ? "singleton continuation" : "create"

  it.effect(`${crossing} refuses a supplied selector that redaction and the schema dropped`, () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      if (continuation) {
        yield* childOf(id, "explicit")
      }
      yield* sourceFile(id, "/review.txt")
      const state = yield* stateAtRest(id)
      yield* Effect.promise(() => state.setEnv("FIELD_NAME", selectorKey, { type: "secret" }))
      const before = yield* effects
      const result = yield* invoke(id, "subagent_create", {
        agent: "asker",
        name: "worker",
        arguments: { topic: "read", [selectorKey]: ["/review.txt"] },
      })
      expect(result.status).toBe("error")
      expect(result.error).not.toContain(selectorKey)
      expect(yield* effects).toStrictEqual(before)
    }).pipe(Effect.provide(droppedSelectorSetup(continuation))),
  )
}

// Fix round 1, blocker 4: an item that carries data is inline (decision D1), even when it also looks like a valid ref.
const withData = (ref: AttachmentRef) => ({ ...ref, data: btoa("after!") })

it.effect("a relay refuses a valid ref that also carries inline data and commits nothing", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const child = yield* childOf(id)
    const state = yield* stateAtRest(id)
    const target = yield* Effect.promise(() => childHandle(state, child))
    const ref = yield* sourceFile(id, `/report-${token}.txt`)
    yield* classify(id)
    const before = yield* effects
    const problem = yield* Effect.promise(() =>
      target.queueMessage({ role: "user", content: "revised", attachments: [withData(ref)] }).then(
        () => undefined,
        (error: Error) => error.message,
      ),
    )
    expect(yield* effects).toStrictEqual(before)
    expect(problem).toContain("report-[redacted].txt is new file data")
    expect(problem).not.toContain(token)
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("a close whose result names a valid ref with inline data degrades and copies nothing", () => {
  let items: unknown[] = []
  const env = upwardSetup([() => calls("return_files", { text: "analysis finished", files: items })], closeConfig)
  return Effect.gen(function* () {
    const parent = yield* env.park
    const child = yield* childOf(parent.id)
    const good = yield* sourceFile(child, "/first.txt")
    items = [good.path, withData(yield* sourceFile(child, `/second-${token}.txt`))]
    yield* classify(child)
    const before = yield* chunks
    yield* sendMessage(child, "close")
    expect(yield* row(child)).toMatchObject({ session_id: null, run_reason: "session_stop" })
    expect(yield* SqlClient.use((sql) => sql`SELECT path FROM files WHERE thread_id=${parent.id}`)).toStrictEqual([])
    expect(yield* chunks).toBe(before)
    const entries = yield* pending(parent.id)
    expect(entries).toHaveLength(1)
    const payload = entries[0]?.payload
    expect(payload?.attachments ?? []).toStrictEqual([])
    expect(payload?.content).toContain("analysis finished")
    expect(payload?.content).toContain("second-[redacted].txt is new file data")
    expect(payload?.content).not.toContain(token)
    yield* parent.resume
  }).pipe(Effect.provide(env.layer))
})

// Fix round 1, optional R2 item: a child schema that only reorders an object selector's keys keeps the selector.
it.effect("create keeps an object selector whose keys the child schema only reordered", () => {
  const refSchema = z.object({
    type: z.literal("file"),
    id: z.string(),
    path: z.string(),
    name: z.string(),
    mimeType: z.string(),
    size: z.number(),
  })
  const env = upwardSetup([{ text: "read" }], {
    setup: { side: { stopOnResponse: true, subagents: [{ agent: "asker", initAttachmentsProperty: "files" }] } },
  })
  const prompt = definePrompt({
    name: "worker",
    model: "worker",
    prompt: "Review the files.",
    toolDescription: "review",
    tools: ["finish"],
    requiredSchema: z.object({ files: z.array(refSchema) }),
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const { path, type, name, id: content, size, mimeType } = yield* sourceFile(id, "/review.txt")
    const files = [{ path, type, name, id: content, size, mimeType }]
    const result = yield* invoke(id, "subagent_create", { agent: "asker", name: "worker", arguments: { files } })
    expect(result, result.error).toMatchObject({ status: "success" })
    const [child] = (yield* stateAtRest(id)).children
    expect.assert(child)
    expect(yield* copies(child.reference)).toHaveLength(1)
  }).pipe(Effect.provide(makeLayer({ ...env.setup, prompts: [prompt] })))
})

// Fix round 2, item 1: another handle of the caller writes a row the caller's definitions declare secret after the
// caller's set was made. A create and a continuation redact it with the caller's classification, and a row written
// while the child's schema runs refuses the call at commit, which writes nothing.
const lateValue = "late-declared-5c1e09"
const lateRowSetup = (continuation: boolean, during?: () => Promise<unknown>) => {
  const env = upwardSetup([calls("finish", { result: "received" })], {
    tools: { declared: declaredField },
    setup: {
      side: {
        stopOnResponse: true,
        subagents: [
          { ...attachmentRelationship, blocking: continuation, maxInstances: 1, parentCommunication: "explicit" },
        ],
      },
    },
  })
  // The child declares nothing, so only the caller's classification can redact the value.
  const prompt = { name: "worker", model: "worker", prompt: "Review the files.", toolDescription: "review" }
  const topic = z.string().refine(async () => {
    await during?.()
    return true
  })
  const requiredSchema = z.object({ topic, files: z.array(z.string()) })
  const layer = makeLayer({ ...env.setup, prompts: [definePrompt({ ...prompt, tools: ["finish"], requiredSchema })] })
  return { park: env.park, layer }
}
const lateCall = { agent: "asker", name: "worker", arguments: { topic: `about ${lateValue}`, files: ["/public.txt"] } }
for (const continuation of [false, true]) {
  const crossing = continuation ? "singleton continuation" : "create"

  it.effect(`${crossing} redacts a row another handle of the caller classified, in its arguments and message`, () => {
    const env = lateRowSetup(continuation)
    return Effect.gen(function* () {
      const parent = yield* env.park
      const existing = continuation ? yield* childOf(parent.id, "explicit") : undefined
      yield* sourceFile(parent.id, "/public.txt")
      yield* classify(parent.id)
      const peer = yield* stateAtRest(parent.id)
      yield* Effect.promise(() => peer.setEnv("FIELD", lateValue, { type: "text" }))
      expect(yield* Effect.promise(() => peer.envType("FIELD"))).toBe("secret")
      const admission = yield* captureAdmissions
      const result = yield* Effect.promise(() => parent.state.invokeTool("subagent_create", lateCall))
      expect(result, result.error).toMatchObject({ status: "success" })
      const child: string = existing ?? JSON.parse(result.result ?? "null").reference
      yield* settled(child)
      const stored = JSON.parse(String((yield* row(child))?.creation_arguments))
      expect(stored).toStrictEqual(existing ? {} : { topic: "about [redacted]", files: ["/public.txt"] })
      const initial = (yield* storedMessages(child)).messages.find((m) => m.content === "about [redacted]")
      expect(initial).toMatchObject({ role: "user", attachments: [expect.anything()] })
      yield* admission(child, "about [redacted]", initial?.attachments)
      const sql = yield* SqlClient
      const written = [
        yield* sql`SELECT * FROM admission_payloads`,
        yield* sql`SELECT * FROM messages WHERE thread_id=${child}`,
        yield* sql`SELECT creation_arguments, arguments FROM threads WHERE id=${child}`,
        yield* sql`SELECT * FROM subagents WHERE reference=${child}`,
      ]
      expect(JSON.stringify(written)).not.toContain(lateValue)
      yield* parent.resume
    }).pipe(Effect.provide(env.layer))
  })

  it.effect(`${crossing} refuses arguments that a declared row written during validation would change`, () => {
    let peer: ThreadState | undefined
    const env = lateRowSetup(
      continuation,
      () => peer?.setEnv("FIELD", lateValue, { type: "text" }) ?? Promise.resolve(),
    )
    return Effect.gen(function* () {
      const parent = yield* env.park
      if (continuation) {
        yield* childOf(parent.id, "explicit")
      }
      yield* sourceFile(parent.id, "/public.txt")
      peer = yield* stateAtRest(parent.id)
      const before = yield* effects
      const result = yield* Effect.promise(() => parent.state.invokeTool("subagent_create", lateCall))
      expect(result.status).toBe("error")
      expect(JSON.stringify(result)).not.toContain(lateValue)
      // Recheck 2: the refusal is fixed text, so a relationship name that holds a secret is not echoed.
      expect(result.error).not.toContain("asker")
      expect(yield* effects).toStrictEqual(before)
      yield* parent.resume
    }).pipe(Effect.provide(env.layer))
  })
}

// Fix round 2, item 2: the selector refusal prints no property. The configured property is a value the caller
// classifies through a row another handle writes, before the call or while the child's schema runs.
const selectorName = "reportFiles"
for (const when of ["before the call", "during validation"] as const) {
  it.effect(`a selector refusal names no property the caller classified ${when}`, () => {
    let peer: ThreadState | undefined
    const classifyName = () => peer?.setEnv("FIELD", selectorName, { type: "text" }) ?? Promise.resolve()
    const env = upwardSetup([], {
      tools: { declared: declaredField },
      setup: { side: { stopOnResponse: true, subagents: [{ agent: "asker", initAttachmentsProperty: selectorName }] } },
    })
    const requiredSchema = z
      .object({})
      .loose()
      .refine(async () => {
        if (when === "during validation") {
          await classifyName()
        }
        return true
      })
      .overwrite(() => ({ [selectorName]: ["/changed.txt"] }))
    const prompt = { name: "worker", model: "worker", prompt: "Review the files.", toolDescription: "review" }
    const layer = makeLayer({ ...env.setup, prompts: [definePrompt({ ...prompt, tools: ["finish"], requiredSchema })] })
    return Effect.gen(function* () {
      const parent = yield* env.park
      yield* sourceFile(parent.id, "/public.txt")
      peer = yield* stateAtRest(parent.id)
      if (when === "before the call") {
        yield* Effect.promise(classifyName)
      }
      const before = yield* effects
      const result = yield* Effect.promise(() =>
        parent.state.invokeTool("subagent_create", {
          agent: "asker",
          name: "worker",
          arguments: { [selectorName]: ["/public.txt"] },
        }),
      )
      expect(yield* Effect.promise(() => (peer as ThreadState).envType("FIELD"))).toBe("secret")
      expect(result.status).toBe("error")
      expect(result.error).not.toContain(selectorName)
      expect(result.error).toMatch(/files|attachment/iu)
      expect(yield* effects).toStrictEqual(before)
      yield* parent.resume
    }).pipe(Effect.provide(layer))
  })
}

// Recheck 2 of M3b-4a: a schema's diagnostic is redacted with what the caller classifies when it returns, so a key or a
// value classified before the call or while the child's schema ran is not echoed to the caller.
for (const failure of ["a missing key", "a validator exception"] as const) {
  it.effect(`a create's schema diagnostic names no value the caller classified, for ${failure}`, () => {
    let peer: ThreadState | undefined
    const classifyValue = () => peer?.setEnv("FIELD", lateValue, { type: "text" }) ?? Promise.resolve()
    const env = upwardSetup([], {
      tools: { declared: declaredField },
      setup: { side: { stopOnResponse: true, subagents: [{ agent: "asker" }] } },
    })
    const requiredSchema =
      failure === "a missing key"
        ? z.object({ [lateValue]: z.string() })
        : z
            .object({ topic: z.string() })
            .loose()
            .refine(async () => {
              await classifyValue()
              throw new Error(`Could not parse ${lateValue}`)
            })
    const prompt = { name: "worker", model: "worker", prompt: "Review the files.", toolDescription: "review" }
    const layer = makeLayer({ ...env.setup, prompts: [definePrompt({ ...prompt, tools: ["finish"], requiredSchema })] })
    return Effect.gen(function* () {
      const parent = yield* env.park
      peer = yield* stateAtRest(parent.id)
      if (failure === "a missing key") {
        yield* Effect.promise(classifyValue)
      }
      const before = yield* effects
      const args = failure === "a missing key" ? { [lateValue]: "public" } : { topic: "public" }
      const result = yield* Effect.promise(() =>
        parent.state.invokeTool("subagent_create", { agent: "asker", name: "worker", arguments: args }),
      )
      expect(yield* Effect.promise(() => (peer as ThreadState).envType("FIELD"))).toBe("secret")
      expect(result.status).toBe("error")
      expect(JSON.stringify(result)).not.toContain(lateValue)
      expect(yield* effects).toStrictEqual(before)
      yield* parent.resume
    }).pipe(Effect.provide(layer))
  })
}
