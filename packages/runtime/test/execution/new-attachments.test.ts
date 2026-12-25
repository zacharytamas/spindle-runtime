import { describe, expect, it } from "@effect/vitest"
import { defineHook, defineTool } from "@standardagents/spec"
import type { AttachmentRef, Message, ThreadState, ToolAttachment, ToolResult } from "@standardagents/spec"
import { Clock, Duration, Effect, Fiber, Layer } from "effect"
import { Base64 } from "effect/encoding"
import { SqlClient } from "effect/sql/SqlClient"
import * as Statement from "effect/sql/Statement"
import { attempt, firstToolResult, gate, holding, ok, project, using } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { newSecrets } from "#runtime/execution/env.ts"
import { HookTimeout } from "#runtime/execution/hooks.ts"
import { CLOSING } from "#runtime/execution/run-status.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { registryOf, spindleDriver } from "#runtime/test/spindle-driver.ts"
import { storeAt, storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const MiB = 1024 * 1024
const attachmentPath = /^\/attachments\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu
const sample = { name: "sample.txt", mimeType: "text/plain", data: "aGVsbG8=" }
const hello = new TextEncoder().encode("hello").buffer
const result = (...attachments: ToolAttachment[]) => ({ ...ok("tool's own text"), attachments })
const call = { toolCalls: [{ id: "make-file", name: "make", arguments: {} }] }
const setup = (execute: (state: ThreadState) => Promise<ToolResult>, extra: Partial<Setup> = {}): Setup => ({
  provider: new ScriptedProvider([call, { text: "done" }]),
  tools: { make: defineTool({ description: "Make a file", execute }) },
  ...extra,
})
const relativePathFixture = () => {
  const relative = defineHook({
    id: "relative",
    hook: "before_create_message",
    execute: async (_, message) =>
      message.role === "tool" && message.attachments
        ? { ...message, attachments: message.attachments.map((ref) => ({ ...ref, path: ref.path.slice(1) })) }
        : message,
  })
  return setup(async () => result(sample), { hooks: [relative], prompt: { hooks: ["relative"] } })
}
const live = (fixture: Setup) =>
  Layer.merge(registryOf(project(fixture)), Layer.provideMerge(supervisorLayer(), storeAt(":memory:")))
const thread = Effect.gen(function* () {
  const { id } = yield* createThread("assistant")
  return { id, state: yield* stateAtRest(id), sql: yield* SqlClient }
})
// Hold the thread without a consumer so an accepted queue row stays visible to SQL.
const heldThread = Effect.gen(function* () {
  const current = yield* thread
  const supervisor = yield* ThreadSupervisor
  const flowId = "held-flow"
  yield* (yield* RunStore).claimDirect(current.id, { holder: supervisor.holderId, flowId })
  return { ...current, control: supervisor.control(current.id), flowId }
})
const counts = (sql: SqlClient) => sql`SELECT (SELECT count(*) FROM files WHERE path <> '/') AS entries,
  (SELECT count(*) FROM file_chunks) AS chunks`
const toolRow = (id: string) =>
  Effect.gen(function* () {
    const row = firstToolResult((yield* storedMessages(id)).messages)
    expect.assert(row, "expected a stored tool result")
    return row
  })
const onlyRef = (message: Message | undefined) => {
  expect(message?.attachments ?? [], "stored references").toHaveLength(1)
  const ref = message?.attachments?.[0]
  expect.assert(ref)
  return ref
}

describe("New file attachments", () => {
  it.effect("rule 19: a two-MiB attachment becomes a reference to the exact decoded bytes", () => {
    const bytes = new Uint8Array(2 * MiB)
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = (i % 251) ^ (i >>> 20)
    }
    const secret = "private-file-label"
    const image = {
      name: `${secret}.png`,
      data: Base64.encode(bytes),
      mimeType: "image/png",
      width: 13,
      height: 17,
      size: 1,
    }
    return Effect.gen(function* () {
      const { id, state, sql } = yield* thread
      yield* Effect.promise(() => state.setEnv("LABEL", secret))
      yield* sendMessage(id, "go")
      const row = yield* toolRow(id)
      const ref = onlyRef(row)
      expect(row.tool_status).toBe("success")
      expect(ref).toStrictEqual({
        type: "file",
        id: expect.any(String),
        path: expect.stringMatching(attachmentPath),
        name: "[redacted].png",
        mimeType: "image/png",
        size: bytes.length,
        width: 13,
        height: 17,
      })
      expect(yield* sql`SELECT content_id, name FROM files WHERE thread_id = ${id} AND path = ${ref.path}`).toEqual([
        { content_id: ref.id, name: ref.path.slice("/attachments/".length) },
      ])
      expect(
        yield* sql`SELECT idx, length(data) AS size FROM file_chunks WHERE content_id = ${ref.id} ORDER BY idx`,
      ).toEqual([
        { idx: 0, size: MiB },
        { idx: 1, size: MiB },
      ])
      const read = yield* Effect.promise(() => state.readFile(ref.path))
      expect.assert(read)
      const actual = new Uint8Array(read)
      expect(actual).toHaveLength(bytes.length)
      expect(bytes.every((byte, i) => byte === actual[i])).toBe(true)
    }).pipe(Effect.provide(live(setup(async () => result(image)))))
  })

  it.effect("rule 19: a zero-byte attachment becomes a reference to an empty file", () =>
    Effect.gen(function* () {
      const { id, state } = yield* thread
      yield* sendMessage(id, "go")
      const row = yield* toolRow(id)
      expect(row.tool_status).toBe("success")
      const ref = onlyRef(row)
      expect(ref).toMatchObject({ path: expect.stringMatching(attachmentPath), name: "empty.txt", size: 0 })
      expect(yield* Effect.promise(() => state.readFile(ref.path))).toStrictEqual(new ArrayBuffer(0))
    }).pipe(Effect.provide(live(setup(async () => result({ name: "empty.txt", mimeType: "text/plain", data: "" }))))),
  )

  it.effect("rule 19; failure 11: the secret name never reaches any message or file column", () => {
    const secret = "sensitive-name-token"
    return Effect.gen(function* () {
      const { id, state, sql } = yield* thread
      yield* Effect.promise(() => state.setEnv("FILE_NAME", secret))
      yield* sendMessage(id, "go")
      const messages = yield* sql`SELECT * FROM messages WHERE thread_id = ${id}`
      const files = yield* sql`SELECT * FROM files WHERE thread_id = ${id}`
      expect(holding([messages, files], secret)).toStrictEqual([])
      const ref = onlyRef(yield* toolRow(id))
      expect(ref.name).toBe("[redacted]")
      expect(ref.path).toMatch(attachmentPath)
      expect(files).toContainEqual(expect.objectContaining({ path: ref.path, content_id: ref.id }))
    }).pipe(Effect.provide(live(setup(async () => result({ ...sample, name: secret })))))
  })

  it.effect("rule 19: a MIME type that holds a secret is stored as application/octet-stream", () => {
    const secret = "sensitive-mime-token"
    const existing: AttachmentRef = {
      type: "file",
      id: "kept",
      path: "/kept.txt",
      name: "kept.txt",
      mimeType: `text/${secret}`,
      size: 4,
    }
    const fresh = { ...sample, mimeType: `text/${secret}` }
    return Effect.gen(function* () {
      const { id, state, sql } = yield* thread
      yield* Effect.promise(() => state.setEnv("FILE_TYPE", secret))
      yield* Effect.promise(() => state.writeFile(existing.path, "kept", "application/octet-stream"))
      yield* sendMessage(id, "go")
      const messages = yield* sql`SELECT * FROM messages WHERE thread_id = ${id}`
      const files = yield* sql`SELECT * FROM files WHERE thread_id = ${id}`
      expect(holding([messages, files], secret)).toStrictEqual([])
      const refs = (yield* toolRow(id)).attachments ?? []
      expect(refs.map((ref) => ref.mimeType)).toStrictEqual(["application/octet-stream", "application/octet-stream"])
      expect(files).toContainEqual(
        expect.objectContaining({ path: refs[1]?.path, mime_type: "application/octet-stream" }),
      )
    }).pipe(Effect.provide(live(setup(async () => ({ ...ok("tool's own text"), attachments: [existing, fresh] })))))
  })

  it.effect("rule 19: a hook can archive by redacted name but cannot store a secret path", () => {
    const secret = "private-archive-token"
    const names: string[] = []
    const archive = defineHook({
      id: "archive",
      hook: "before_create_message",
      execute: async (_, message) => {
        const ref = message.attachments?.[0]
        if (message.role !== "tool" || !ref) {
          return message
        }
        names.push(ref.name)
        return {
          ...message,
          attachments: [
            { ...ref, id: "archive", path: `/archive/${ref.name}` },
            { ...ref, id: "unsafe", path: `/backup/${secret}` },
          ],
        }
      },
    })
    const fixture = setup(async () => result({ ...sample, name: secret }), {
      hooks: [archive],
      prompt: { hooks: ["archive"] },
    })
    return Effect.gen(function* () {
      const { id, state, sql } = yield* thread
      yield* Effect.promise(() => state.setEnv("FILE_NAME", secret))
      yield* Effect.promise(() => state.writeFile("/archive/[redacted]", "archived", "text/plain"))
      yield* sendMessage(id, "go")
      const messages = yield* sql`SELECT * FROM messages WHERE thread_id = ${id}`
      const files = yield* sql`SELECT * FROM files WHERE thread_id = ${id}`
      const queue = yield* sql`SELECT * FROM queue WHERE thread_id = ${id}`
      expect(holding([messages, files, queue], secret)).toStrictEqual([])
      expect(names).toStrictEqual(["[redacted]"])
      const row = yield* toolRow(id)
      expect(onlyRef(row).path).toBe("/archive/[redacted]")
      expect(row.content).toMatch(/attachment|reference|path/iu)
    }).pipe(Effect.provide(live(fixture)))
  })

  it.effect("rule 19: a relative hook path cannot restore a secret in stored paths", () =>
    Effect.gen(function* () {
      const secret = "/attachments/"
      const { id, state, sql } = yield* thread
      yield* Effect.promise(() => state.setEnv("PRIVATE_PATH", secret))
      yield* sendMessage(id, "go")
      expect((yield* toolRow(id)).content).toContain("tool's own text")
      const refs = yield* sql`SELECT attachments FROM messages WHERE thread_id = ${id}`
      const files = yield* sql`SELECT path FROM files WHERE thread_id = ${id}`
      expect(holding([refs, files], secret)).toStrictEqual([])
    }).pipe(Effect.provide(live(relativePathFixture()))),
  )

  it.effect("rule 19: path-refusal notes cannot expose secrets across joined names or content", () => {
    const names = "partA912, partB375"
    const boundary = "tail-part\n\nSpindle did not"
    const refuse = defineHook({
      id: "refuse",
      hook: "before_create_message",
      execute: async (_, message) =>
        message.role === "tool" && message.attachments
          ? {
              ...message,
              content: "hook text ending in tail-part",
              attachments: message.attachments.map((ref) => ({ ...ref, path: `/${names}/${ref.name}` })),
            }
          : message,
    })
    const fixture = setup(async () => result({ ...sample, name: "partA912" }, { ...sample, name: "partB375" }), {
      hooks: [refuse],
      prompt: { hooks: ["refuse"] },
    })
    return Effect.gen(function* () {
      const { id, state, sql } = yield* thread
      yield* Effect.promise(() => state.setEnv("JOINED_NAMES", names))
      yield* Effect.promise(() => state.setEnv("JOINED_CONTENT", boundary))
      yield* sendMessage(id, "go")
      expect((yield* toolRow(id)).attachments ?? []).toStrictEqual([])
      const messages = yield* sql`SELECT * FROM messages WHERE thread_id = ${id}`
      expect([...holding(messages, names), ...holding(messages, boundary)]).toStrictEqual([])
    }).pipe(Effect.provide(live(fixture)))
  })

  it.effect(
    "rule 20; failure 9: only final paths select pending files; bytes own the facts, the hook owns the label",
    () => {
      const other = { data: "eA==", mimeType: "image/png", name: "other.png", width: 3, height: 4 }
      let mode: "drop" | "foreign" | "keep" | "redirect" = "drop"
      let selected = ""
      const foreign: AttachmentRef = {
        type: "file",
        path: "/elsewhere",
        id: "foreign",
        size: 42,
        name: "elsewhere",
        mimeType: "text/csv",
      }
      const rewrite = defineHook({
        id: "rewrite",
        hook: "before_create_message",
        execute: async (_, message) => {
          if (message.role !== "tool" || !message.attachments?.length) {
            return message
          }
          const [a, b] = message.attachments
          if (!a || !b) {
            throw new Error("expected two pending references")
          }
          selected = mode === "redirect" ? b.path : a.path
          const edited = {
            ...a,
            path: selected,
            id: "wrong",
            mimeType: "bad/type",
            size: 99,
            width: 99,
            height: 98,
            name: "renamed",
            description: "from the hook",
          }
          return { ...message, attachments: mode === "drop" ? [] : [mode === "foreign" ? foreign : edited] }
        },
      })
      const fixture = setup(async () => result(sample, other), {
        hooks: [rewrite],
        prompt: { hooks: ["rewrite"] },
        provider: new ScriptedProvider(Array.from({ length: 4 }, () => [call, { text: "done" }]).flat()),
      })
      return Effect.gen(function* () {
        for (mode of ["drop", "foreign", "keep", "redirect"] as const) {
          const { id, sql, state } = yield* thread
          if (mode === "foreign") {
            yield* Effect.promise(() => state.writeFile(foreign.path, "x".repeat(foreign.size), foreign.mimeType))
            const [file] = yield* sql<{ content_id: string }>`SELECT content_id FROM files
              WHERE thread_id = ${id} AND path = ${foreign.path}`
            foreign.id = file?.content_id ?? ""
          }
          yield* sendMessage(id, "go")
          const row = yield* toolRow(id)
          expect(row.tool_status, mode).toBe("success")
          if (mode === "drop" || mode === "foreign") {
            expect(row.attachments ?? []).toStrictEqual(mode === "drop" ? [] : [foreign])
            // The foreign file is the one row the test writes.
            const seeded = mode === "drop" ? 0 : 1
            expect(yield* counts(sql)).toEqual([{ entries: seeded, chunks: seeded }])
          } else {
            const ref = onlyRef(row)
            const image = mode === "redirect"
            expect(ref).toStrictEqual({
              type: "file",
              path: selected,
              id: expect.any(String),
              name: "renamed",
              description: "from the hook",
              mimeType: image ? other.mimeType : sample.mimeType,
              size: image ? 1 : 5,
              ...(image && { width: 3, height: 4 }),
            })
            expect(yield* sql`SELECT path, content_id FROM files WHERE thread_id = ${id} AND is_directory = 0`).toEqual(
              [{ path: selected, content_id: ref.id }],
            )
            const path = selected
            expect(yield* Effect.promise(() => state.readFile(path))).toStrictEqual(
              image ? Uint8Array.of(120).buffer : hello,
            )
            expect(
              yield* sql`SELECT count(*) AS orphans FROM file_chunks WHERE content_id NOT IN (SELECT content_id FROM files WHERE content_id IS NOT NULL)`,
            ).toEqual([{ orphans: 0 }])
          }
        }
      }).pipe(Effect.provide(live(fixture)))
    },
  )

  it.effect("rule 20: dropping the leading slash still stores the referenced file and bytes", () => {
    // A reference the hook adds names a file the test writes, and is stored with that file's facts.
    const added: AttachmentRef = {
      type: "file",
      id: "",
      path: "/made/up.txt",
      name: "made-up",
      mimeType: "text/plain",
      size: 0,
    }
    const relative = defineHook({
      id: "relative",
      hook: "before_create_message",
      execute: async (_, message) => {
        if (message.role !== "tool" || !message.attachments) {
          return message
        }
        const moved = message.attachments.map((ref) => ({ ...ref, path: ref.path.slice(1) }))
        return { ...message, attachments: [...moved, added] }
      },
    })
    const fixture = setup(async () => result(sample), { hooks: [relative], prompt: { hooks: ["relative"] } })
    return Effect.gen(function* () {
      const { id, sql, state } = yield* thread
      yield* Effect.promise(() => state.writeFile(added.path, "", added.mimeType))
      const [file] = yield* sql<{ content_id: string }>`SELECT content_id FROM files
        WHERE thread_id = ${id} AND path = ${added.path}`
      added.id = file?.content_id ?? ""
      yield* sendMessage(id, "go")
      const row = yield* toolRow(id)
      expect(row.attachments).toHaveLength(2)
      const [ref, stored] = row.attachments ?? []
      expect.assert(ref)
      expect(stored).toStrictEqual(added)
      expect(ref.id).toMatch(/.+/u)
      expect(yield* sql`SELECT path FROM files WHERE thread_id = ${id} AND content_id = ${ref.id}`).toHaveLength(1)
      expect(yield* Effect.promise(() => state.readFile(ref.path))).toStrictEqual(hello)
    }).pipe(Effect.provide(live(fixture)))
  })

  it("rule 20: an attachment added by after_tool_call_success is stored", async () => {
    const append = defineHook({
      id: "append",
      hook: "after_tool_call_success",
      execute: async (_, _call, returned) => ({ ...returned, attachments: [sample] }),
    })
    await using(
      spindleDriver,
      setup(async () => ok("original"), { hooks: [append], prompt: { hooks: ["append"] } }),
      async (session, id) => {
        await session.send(id, "go")
        const row = firstToolResult(await session.messages(id))
        expect(row).toMatchObject({ tool_status: "success", content: "original" })
        const ref = onlyRef(row)
        expect(ref).toMatchObject({ name: sample.name, mimeType: sample.mimeType, size: 5 })
        await expect((await session.state(id)).readFile(ref.path)).resolves.toStrictEqual(hello)
      },
    )
  })

  for (const problem of ["invalid base64", "aggregate over 256 MiB", "parent is a file"] as const) {
    it.effect(`rule 21: ${problem} preserves the tool text, rolls back all files and continues`, () => {
      const fixture = setup(async () => {
        if (problem === "invalid base64") {
          return result(sample, { ...sample, name: "bad.txt", data: "!!!!" })
        }
        if (problem === "parent is a file") {
          return result(sample)
        }
        // Each file is within the limit; the pair exceeds it. Share the valid base64 input rather than build two blobs.
        const data = "YWJj".repeat(Math.ceil((128 * MiB) / 3))
        return result({ ...sample, data }, { ...sample, name: "second.txt", data })
      })
      return Effect.gen(function* () {
        const { id, state, sql } = yield* thread
        if (problem === "parent is a file") {
          yield* Effect.promise(() => state.writeFile("/attachments", "kept", "text/plain"))
        }
        const before = yield* counts(sql)
        const { outcome } = yield* sendMessage(id, "go")
        expect(outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        const row = yield* toolRow(id)
        expect(row.tool_status).toBe("error")
        expect(row.content).toContain("tool's own text")
        expect(row.content).toContain(sample.name)
        if (problem === "invalid base64") {
          expect(row.content).toContain("bad.txt")
        }
        if (problem === "aggregate over 256 MiB") {
          expect(row.content).toContain("second.txt")
        }
        const expectedPattern: Record<string, RegExp> = {
          "invalid base64": /base64/iu,
          "aggregate over 256 MiB": /256\s*MiB|268435456/iu,
        }
        expect(row.content).toMatch(expectedPattern[problem] ?? /\/attachments/u)
        expect(row.attachments ?? []).toStrictEqual([])
        expect(yield* counts(sql)).toStrictEqual(before)
        if (problem === "parent is a file") {
          expect(yield* Effect.promise(() => state.readFile("/attachments"))).toStrictEqual(
            new TextEncoder().encode("kept").buffer,
          )
        }
        expect((yield* storedMessages(id)).messages.at(-1)?.content).toBe("done")
      }).pipe(Effect.provide(live(fixture)))
    })
  }

  it.effect("rule 21: refusing a relative hook path leaves no dangling attachment reference", () =>
    Effect.gen(function* () {
      const { id, state, sql } = yield* thread
      yield* Effect.promise(() => state.writeFile("/attachments", "kept", "text/plain"))
      yield* sendMessage(id, "go")
      const { messages } = yield* storedMessages(id)
      expect(firstToolResult(messages)?.tool_status).toBe("error")
      const files = yield* sql`SELECT path, content_id FROM files WHERE thread_id = ${id} AND is_directory = 0`
      for (const message of messages) {
        for (const ref of message.attachments ?? []) {
          expect(ref.id).toMatch(/.+/u)
          expect(files).toContainEqual({ path: ref.path, content_id: ref.id })
        }
      }
    }).pipe(Effect.provide(live(relativePathFixture()))),
  )

  it.effect("rule 21: file refusal runs before_create_message once per tool result", () => {
    let calls = 0
    const receipt = defineHook({
      id: "receipt",
      hook: "before_create_message",
      execute: async (_, message) =>
        message.role === "tool" ? { ...message, content: `${message.content}\nreceipt ${++calls}` } : message,
    })
    const fixture = setup(async () => result(sample), { hooks: [receipt], prompt: { hooks: ["receipt"] } })
    return Effect.gen(function* () {
      const { id, state } = yield* thread
      yield* Effect.promise(() => state.writeFile("/attachments", "kept", "text/plain"))
      yield* sendMessage(id, "go")
      const row = yield* toolRow(id)
      expect(row.tool_status).toBe("error")
      expect(calls).toBe(1)
      expect(row.content).toContain("receipt 1")
    }).pipe(Effect.provide(live(fixture)))
  })

  it.effect("rule 21: the refusal note names each file the store tried, by the name its final reference holds", () => {
    const rename = defineHook({
      id: "rename",
      hook: "before_create_message",
      execute: async (_, message) => {
        if (message.role !== "tool" || !message.attachments) {
          return message
        }
        const [first] = message.attachments
        return first ? { ...message, attachments: [{ ...first, name: "renamed.txt" }] } : message
      },
    })
    const fixture = setup(async () => result(sample, { ...sample, name: "dropped.txt" }), {
      hooks: [rename],
      prompt: { hooks: ["rename"] },
    })
    return Effect.gen(function* () {
      const { id, state } = yield* thread
      yield* Effect.promise(() => state.writeFile("/attachments", "kept", "text/plain"))
      yield* sendMessage(id, "go")
      const row = yield* toolRow(id)
      expect(row.tool_status).toBe("error")
      expect(row.content).toContain("Spindle did not store the new file renamed.txt, because")
      expect(row.content).not.toContain(sample.name)
      expect(row.content).not.toContain("dropped.txt")
    }).pipe(Effect.provide(live(fixture)))
  })

  it.effect("rule 21: untrusted getters are read at most once; accepted references agree with the first bytes", () => {
    const reads = { data: 0, name: 0, mimeType: 0 }
    const untrusted = {
      get data() {
        return ++reads.data === 1 ? sample.data : "eA=="
      },
      get name() {
        return ++reads.name === 1 ? sample.name : "changed.png"
      },
      get mimeType() {
        return ++reads.mimeType === 1 ? sample.mimeType : "image/png"
      },
    }
    let attachment: ToolAttachment = untrusted
    const fixture = setup(async () => result(attachment), {
      provider: new ScriptedProvider([call, { text: "done" }, call, { text: "done" }]),
    })
    return Effect.gen(function* () {
      const { id, sql, state } = yield* thread
      yield* sendMessage(id, "go")
      const row = yield* toolRow(id)
      for (const count of Object.values(reads)) {
        expect(count).toBeLessThanOrEqual(1)
      }
      if (row.tool_status === "error") {
        expect(row.attachments ?? []).toStrictEqual([])
        expect(yield* counts(sql)).toStrictEqual([{ entries: 0, chunks: 0 }])
        // Refusing accessors is allowed; refusing ordinary new files is not.
        attachment = sample
        const plain = yield* thread
        yield* sendMessage(plain.id, "go")
        expect((yield* toolRow(plain.id)).tool_status).toBe("success")
        return
      }
      expect(row.tool_status).toBe("success")
      expect(reads).toStrictEqual({ data: 1, name: 1, mimeType: 1 })
      const ref = onlyRef(row)
      expect(ref).toMatchObject({ name: sample.name, mimeType: sample.mimeType, size: hello.byteLength })
      expect(
        yield* sql`SELECT content_id, mime_type, size FROM files WHERE thread_id = ${id} AND path = ${ref.path}`,
      ).toEqual([{ content_id: ref.id, mime_type: ref.mimeType, size: ref.size }])
      expect(yield* Effect.promise(() => state.readFile(ref.path))).toStrictEqual(hello)
    }).pipe(Effect.provide(live(fixture)))
  })

  it("rule 22: invokeTool returns new attachments unchanged and only the outer result writes a file", async () => {
    const inner = defineTool({ description: "Make an attachment", execute: async () => result(sample) })
    let received: ToolResult | undefined
    let seen: string[] | undefined
    const outer = defineTool({
      description: "Forward the inner attachment",
      execute: async (state: ThreadState) => {
        received = await state.invokeTool("inner", {})
        seen = (await state.findFiles("**")).paths
        return received
      },
    })
    await using(
      spindleDriver,
      { provider: new ScriptedProvider([call, { text: "done" }]), tools: { make: outer, inner } },
      async (session, id) => {
        await session.send(id, "go")
        expect(received).toStrictEqual(result(sample))
        expect(seen).toStrictEqual([])
        const rows = (await session.messages(id)).filter((m) => m.role === "tool")
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ name: "make", tool_status: "success" })
        const ref = onlyRef(rows[0])
        const state = await session.state(id)
        await expect(state.findFiles("**")).resolves.toStrictEqual({ paths: [ref.path] })
        await expect(state.readFile(ref.path)).resolves.toStrictEqual(hello)
      },
    )
  })

  it.effect(
    "rule 23: queueMessage commits files with the queue row, delivers references, and rejects invalid data atomically",
    () => {
      const entered = gate()
      const release = gate()
      const provider = new ScriptedProvider([
        async () => {
          entered.release()
          await release.opened
          return { text: "first reply" }
        },
        { text: "delivered" },
      ])
      return Effect.gen(function* () {
        const { id, state, sql } = yield* thread
        const sending = yield* Effect.forkChild(sendMessage(id, "hold"))
        const queued = yield* Effect.gen(function* () {
          yield* Effect.promise(() => entered.opened)
          const queue = (content: string, ...attachments: ToolAttachment[]) =>
            state.queueMessage({ role: "user", content, attachments })
          yield* Effect.promise(() =>
            expect(queue("bad", sample, { ...sample, data: "!!!!" })).rejects.toThrow(/base64/iu),
          )
          yield* sql`CREATE TRIGGER refuse_queue BEFORE INSERT ON queue WHEN json_extract(NEW.payload, '$.content') = 'refused'
          BEGIN SELECT RAISE(ABORT, 'queue refused'); END`
          yield* Effect.promise(() => expect(queue("refused", sample)).rejects.toMatchObject({ _tag: "SqlError" }))
          expect(yield* sql`SELECT payload FROM queue WHERE thread_id = ${id}`).toStrictEqual([])
          expect(yield* counts(sql)).toEqual([{ entries: 0, chunks: 0 }])
          yield* Effect.promise(() => queue("enclosed", sample))
          const rows = yield* sql<{ payload: string }>`SELECT payload FROM queue WHERE thread_id = ${id}`
          expect(rows).toHaveLength(1)
          const payload = rows[0]?.payload
          expect.assert(payload)
          expect(payload).not.toContain(sample.data)
          const entry = JSON.parse(payload)
          const [ref] = entry.attachments as AttachmentRef[]
          expect.assert(ref)
          expect(entry).toStrictEqual({
            role: "user",
            content: "enclosed",
            attachments: [
              {
                type: "file",
                path: expect.stringMatching(attachmentPath),
                id: expect.any(String),
                name: sample.name,
                mimeType: sample.mimeType,
                size: 5,
              },
            ],
          })
          expect(
            yield* sql`SELECT f.content_id, c.data FROM files f JOIN file_chunks c USING (content_id) WHERE f.thread_id = ${id} AND f.path = ${ref.path}`,
          ).toEqual([{ content_id: ref.id, data: new Uint8Array(hello) }])
          return [ref]
        }).pipe(Effect.ensuring(Effect.sync(release.release)))
        yield* Fiber.join(sending)
        yield* (yield* ThreadSupervisor).settled(id)
        const delivered = (yield* storedMessages(id)).messages.find((row) => row.content === "enclosed")
        expect(delivered?.attachments).toStrictEqual(queued)
        const ref = onlyRef(delivered)
        expect(yield* Effect.promise(() => state.readFile(ref.path))).toStrictEqual(hello)
      }).pipe(Effect.provide(live({ provider })))
    },
  )

  it.effect("rule 23: queueMessage stores a zero-byte attachment as an empty file", () =>
    Effect.gen(function* () {
      const { id, state, sql, control, flowId } = yield* heldThread
      const empty = { name: "empty.txt", mimeType: "text/plain", data: "" }
      yield* control.queueMessage({ role: "user", content: "empty", attachments: [empty] }, newSecrets(), {
        kind: "handle",
        flowId,
        terminated: null,
        expired: () => false,
      })
      const [row] = yield* sql<{ payload: string }>`SELECT payload FROM queue WHERE thread_id = ${id}`
      expect.assert(row, "expected the queue row")
      const [ref] = JSON.parse(row.payload).attachments as AttachmentRef[]
      expect(ref).toMatchObject({ path: expect.stringMatching(attachmentPath), name: "empty.txt", size: 0 })
      expect(yield* Effect.promise(() => state.readFile(ref?.path ?? ""))).toStrictEqual(new ArrayBuffer(0))
    }).pipe(Effect.provide(live({ provider: new ScriptedProvider([]) }))),
  )

  it.effect("rule 23: queueMessage stores a new file whose MIME type holds a secret as application/octet-stream", () =>
    Effect.gen(function* () {
      const secret = "sensitive-queued-mime"
      const { id, sql, control, flowId } = yield* heldThread
      yield* control.queueMessage(
        { role: "user", content: "typed", attachments: [{ ...sample, mimeType: `text/${secret}` }] },
        newSecrets(new Set([secret])),
        { kind: "handle", flowId, terminated: null, expired: () => false },
      )
      const queue = yield* sql`SELECT * FROM queue WHERE thread_id = ${id}`
      const files = yield* sql`SELECT * FROM files WHERE thread_id = ${id}`
      expect(holding([queue, files], secret)).toStrictEqual([])
      const [ref] = JSON.parse(String(queue[0]?.payload)).attachments as AttachmentRef[]
      expect(ref?.mimeType).toBe("application/octet-stream")
      expect(files).toContainEqual(expect.objectContaining({ path: ref?.path, mime_type: "application/octet-stream" }))
    }).pipe(Effect.provide(live({ provider: new ScriptedProvider([]) }))),
  )

  it.effect("rule 23: queueMessage stores a new file whose name holds a secret under a redacted name", () =>
    Effect.gen(function* () {
      const secret = "sensitive-queued-name"
      const { id, sql, control, flowId } = yield* heldThread
      yield* control.queueMessage(
        { role: "user", content: "named", attachments: [{ ...sample, name: `${secret}.txt` }] },
        newSecrets(new Set([secret])),
        { kind: "handle", flowId, terminated: null, expired: () => false },
      )
      const queue = yield* sql`SELECT * FROM queue WHERE thread_id = ${id}`
      const files = yield* sql`SELECT * FROM files WHERE thread_id = ${id}`
      expect(holding([queue, files], secret)).toStrictEqual([])
      const [ref] = JSON.parse(String(queue[0]?.payload)).attachments as AttachmentRef[]
      expect(ref?.name).toBe("[redacted].txt")
    }).pipe(Effect.provide(live({ provider: new ScriptedProvider([]) }))),
  )

  it.effect("rule 23: expiry during a chunk insert commits neither queue row nor file", () =>
    Effect.gen(function* () {
      const { id, sql, control, flowId } = yield* heldThread
      let expired = false
      const expireOnChunk: Statement.Transformer = (statement) => {
        if (/^\s*INSERT INTO file_chunks\b/iu.test(statement.compile()[0])) {
          expired = true
        }
        return Effect.succeed(statement)
      }
      const admission = yield* control
        .queueMessage({ role: "user", content: "late", attachments: [sample] }, newSecrets(), {
          kind: "handle",
          flowId,
          terminated: null,
          expired: () => expired,
        })
        .pipe(Effect.provideService(Statement.CurrentTransformer, expireOnChunk), Effect.result)
      expect(yield* sql`SELECT seq FROM queue WHERE thread_id = ${id}`).toStrictEqual([])
      expect(yield* counts(sql)).toEqual([{ entries: 0, chunks: 0 }])
      expect(admission).toMatchObject({ _tag: "Failure", failure: { _tag: "HandleExpired" } })
    }).pipe(Effect.provide(live({ provider: new ScriptedProvider([]) }))),
  )

  it.effect("rule 23: expiry during the run claim refuses queueMessage and rolls back its file", () => {
    let admission: string | undefined
    let afterClaim: string | undefined
    // M4-3b fix round 2: the hook's deadline passes during the claim, so the run stops waiting for the hook there. The
    // test waits for the hook's own end before it reads what the hook saw.
    const returned = gate()
    const enqueue = defineHook({
      id: "enqueue",
      hook: "after_thread_created",
      execute: async (state) => {
        admission = await attempt(() => state.queueMessage({ role: "user", content: "late", attachments: [sample] }))
        afterClaim = await attempt(() => state.getValue("after-claim"))
        returned.release()
      },
    })
    return Effect.gen(function* () {
      const clock = yield* Clock.Clock
      let now = 0n
      const expireOnClaim: Statement.Transformer = (statement) => {
        if (/^\s*UPDATE threads SET run_state = [^,]+, run_reason = NULL,/iu.test(statement.compile()[0])) {
          now = 1_000_000n
        }
        return Effect.succeed(statement)
      }
      const { id } = yield* createThread("assistant").pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          monotonicTimeNanosUnsafe: () => now,
          monotonicTimeNanos: Effect.sync(() => now),
        }),
        Effect.provideService(HookTimeout, Duration.millis(1)),
        Effect.provideService(Statement.CurrentTransformer, expireOnClaim),
      )
      yield* Effect.promise(() => returned.opened)
      const sql = yield* SqlClient
      const queue = yield* sql`SELECT seq FROM queue WHERE thread_id = ${id}`
      const files = yield* counts(sql)
      expect(afterClaim).toBe("HookExpired")
      expect({ admission, queue, files }).toEqual({
        admission: expect.stringMatching(/^(?:Hook|Handle)Expired$/u),
        queue: [],
        files: [{ entries: 0, chunks: 0 }],
      })
    }).pipe(
      Effect.provide(
        live({ provider: new ScriptedProvider([{ text: "done" }]), hooks: [enqueue], agent: { hooks: ["enqueue"] } }),
      ),
    )
  })

  it.effect("rule 23: queueMessage refuses attachment fields missing on first read", () =>
    Effect.gen(function* () {
      const { id, state, sql } = yield* heldThread
      let names = 0
      let types = 0
      const attachment = {
        data: sample.data,
        get name() {
          return ++names === 1 ? undefined : "second.txt"
        },
        get mimeType() {
          return ++types === 1 ? undefined : sample.mimeType
        },
      } as ToolAttachment
      const admission = yield* Effect.promise(() =>
        attempt(() => state.queueMessage({ role: "user", content: "unreadable", attachments: [attachment] })),
      )
      expect(admission).toBe("QueueRefused")
      expect(yield* sql`SELECT seq FROM queue WHERE thread_id = ${id}`).toStrictEqual([])
    }).pipe(Effect.provide(live({ provider: new ScriptedProvider([]) }))),
  )

  it("rule 25: moving, deleting or replacing the file leaves the stored reference unchanged", async () => {
    await using(
      spindleDriver,
      setup(async () => result(sample, sample, sample)),
      async (session, id) => {
        await session.send(id, "go")
        const state = await session.state(id)
        const before = firstToolResult(await session.messages(id))?.attachments ?? []
        expect(before).toHaveLength(3)
        const [moved, deleted, replaced] = before
        expect.assert(moved && deleted && replaced)
        await state.moveFile(moved.path, "/moved")
        await state.unlinkFile(deleted.path)
        await state.writeFile(replaced.path, "other", "text/csv")
        await expect(state.readFile(moved.path)).resolves.toBeNull()
        await expect(state.readFile("/moved")).resolves.toStrictEqual(hello)
        await expect(state.readFile(deleted.path)).resolves.toBeNull()
        await expect(state.readFile(replaced.path)).resolves.toStrictEqual(new TextEncoder().encode("other").buffer)
        expect(firstToolResult(await session.messages(id))?.attachments).toStrictEqual(before)
      },
    )
  })

  it.effect(
    "rules 19, 20; failure 2: a message insert failure after the file write rolls back the result, file and chunks",
    () => {
      const fixture = setup(async () => result(sample), {
        provider: new ScriptedProvider([call, call, { text: "done" }]),
      })
      return Effect.gen(function* () {
        const { id, sql } = yield* thread
        // Without both the file and its bytes at insert time this trigger cannot explain a failed step.
        yield* sql`CREATE TRIGGER fail_result BEFORE INSERT ON messages WHEN NEW.role = 'tool' AND EXISTS (
        SELECT 1 FROM files f JOIN file_chunks c USING (content_id) WHERE f.thread_id = NEW.thread_id
          AND f.path = json_extract(NEW.attachments, '$[0].path') AND f.content_id = json_extract(NEW.attachments, '$[0].id'))
        BEGIN SELECT RAISE(ABORT, 'injected failure before tool message'); END`
        const { outcome } = yield* sendMessage(id, "go")
        expect(outcome).toMatchObject({ status: "failed", reason: "step_error" })
        expect(fixture.provider.requests).toHaveLength(1)
        // Failure mode 2 keeps today's recovery: settling the failed run closes the open call with CLOSING.failed.
        expect(
          yield* sql`SELECT tool_status, content, attachments FROM messages WHERE thread_id = ${id} AND role = 'tool'`,
        ).toEqual([{ tool_status: "error", content: CLOSING.failed, attachments: null }])
        expect(yield* counts(sql)).toEqual([{ entries: 0, chunks: 0 }])
        // Removing only the fault must let the identical tool result commit.
        yield* sql`DROP TRIGGER fail_result`
        const retry = yield* thread
        yield* sendMessage(retry.id, "go")
        const ref = onlyRef(yield* toolRow(retry.id))
        expect(yield* Effect.promise(() => retry.state.readFile(ref.path))).toStrictEqual(hello)
      }).pipe(Effect.provide(live(fixture)))
    },
  )
})
