import { expect, it, test } from "@effect/vitest"
import { defineHook, defineTool } from "@standardagents/spec"
import type { AttachmentRef, ThreadState, ToolResult } from "@standardagents/spec"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { crossedResult, redactedResult } from "#runtime/execution/crossing-files.ts"
import { readResult } from "#runtime/execution/tools.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { parseFilePath } from "#runtime/store/file-path.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { firstChild, reached, withAgentHooks } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { family, secret } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { childHandle, heldSend, row, seedChild, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory, storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const fileRef = (id: string, path: string) => FileStore.use((s) => s.attachmentRef(id, parseFilePath(path), external))
const copyPath = /^\/attachments\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu

it.effect("C37: the returned result is redacted before two independent parent states consume it", () => {
  const read = defineTool({
    description: "Return classified output",
    execute: async (s) => {
      await s.setEnv("CHILD_PRIVATE", secret, { type: "secret" })
      return {
        status: "error",
        error: secret,
        result: secret,
        stack: secret,
        error_code: secret,
        error_data: { [secret]: [secret] },
      }
    },
  })
  return Effect.gen(function* () {
    const { id, live, root } = yield* family
    const other = yield* stateAtRest(id)
    const result = yield* Effect.promise(() => live.invokeTool("read", {}))
    for (const state of [root, other]) {
      yield* Effect.promise(() => state.injectMessage({ role: "assistant", content: result.result ?? "" }))
    }
    expect((yield* storedMessages(id)).messages.map((m) => m.content)).toStrictEqual(["[redacted]", "[redacted]"])
    expect(result).toMatchObject({
      status: "error",
      error: "[redacted]",
      result: "[redacted]",
      stack: "[redacted]",
      error_code: "[redacted]",
      error_data: { "[redacted]": ["[redacted]"] },
    })
  }).pipe(Effect.provide(treeSetup({}, { tools: { read } }).layer))
})

it.effect("C37: the caller can attach the returned file despite a different file at its original path", () => {
  let source: AttachmentRef
  const give = defineTool({
    description: "Return a file reference",
    execute: async () => ({ ...ok("file"), attachments: [source] }),
  })
  return Effect.gen(function* () {
    const { id, ref, live, own, root } = yield* family
    const path = "/report"
    yield* Effect.promise(async () => {
      await own.writeFile(path, "child", "text/plain")
      await root.writeFile(path, "parent", "text/plain")
    })
    source = yield* fileRef(ref, path)
    const other = yield* fileRef(id, path)
    expect(other.id).not.toBe(source.id)
    const result = yield* Effect.promise(() => live.invokeTool("give", {}))
    expect(result).toMatchObject({
      status: "success",
      attachments: [{ id: source.id, path: expect.stringMatching(copyPath) }],
    })
    yield* Effect.promise(() =>
      root.queueMessage({ role: "user", content: "attached", attachments: result.attachments ?? [] }),
    )
    yield* settled(id)
    const stored = (yield* storedMessages(id)).messages.find((m) => m.content === "attached")?.attachments?.[0]
    expect(stored).toStrictEqual(result.attachments?.[0])
    expect.assert(stored)
    expect(yield* fileRef(id, stored.path)).toMatchObject({ id: source.id })
    expect(new TextDecoder().decode(yield* Effect.promise(() => root.readFile(stored.path)) ?? undefined)).toBe("child")
  }).pipe(Effect.provide(treeSetup({}, { tools: { give } }).layer))
})

for (const status of ["success", "error"] as const) {
  it.effect(`C37: a mixed ${status} result drops missing, changed and inline items with a note`, () => {
    let items: NonNullable<ToolResult["attachments"]> = []
    let runs = 0
    const give = defineTool({
      description: "Act once and return mixed attachments",
      execute: async (s) => {
        await s.setValue("actions", ++runs)
        return {
          status,
          result: "original text",
          ...(status === "error" ? { error: "original error" } : {}),
          attachments: items,
        }
      },
    })
    return Effect.gen(function* () {
      const { id, ref, own, live } = yield* family
      const paths = ["/keep", "/missing", "/changed"] as const
      for (const path of paths) {
        yield* Effect.promise(() => own.writeFile(path, path, "text/plain"))
      }
      const good = yield* fileRef(ref, paths[0])
      items = [
        good,
        yield* fileRef(ref, paths[1]),
        yield* fileRef(ref, paths[2]),
        { name: "inline.txt", mimeType: "text/plain", data: "eA==" },
      ]
      yield* Effect.promise(async () => {
        await own.unlinkFile("/missing")
        await own.writeFile("/changed", "replacement", "text/plain")
      })
      const result = yield* Effect.promise(() => live.invokeTool("give", {}))
      expect(result).toMatchObject({ status, attachments: [{ id: good.id, path: expect.stringMatching(copyPath) }] })
      for (const text of ["original text", "missing", "changed", "inline"]) {
        expect(result.result).toContain(text)
      }
      expect(yield* Effect.promise(() => own.getValue("actions"))).toBe(1)
      const sql = yield* SqlClient
      expect(yield* sql`SELECT content_id FROM files WHERE thread_id=${id} AND parent='/attachments'`).toEqual([
        { content_id: good.id },
      ])
    }).pipe(Effect.provide(treeSetup({}, { tools: { give } }).layer))
  })
}

// Fix round 1, S9: what the caller sees is redacted last, after the note that names dropped items is assembled.
it.effect("C37: a dropped item's generated note is redacted with the rest of the result", () =>
  Effect.gen(function* () {
    const { id, ref } = yield* family
    const result: ToolResult = {
      ...ok("no report"),
      attachments: [{ name: "x", mimeType: "text/plain", data: "eA==" }],
    }
    // The fixture is a phrase of the runtime's own reason for dropping inline bytes.
    const fixture = "new file data"
    const received = yield* crossedResult(yield* SqlClient, result, ref, id, new Set([fixture]))
    expect(received).toMatchObject({ status: "success", result: expect.stringContaining("Spindle did not copy x") })
    expect(received.result).not.toContain(fixture)
  }).pipe(Effect.provide(treeSetup().layer)),
)

// Fix round 1, S9: a lookup refusal is a caller-visible result, so it is redacted with the full set too.
it.effect("C37: a lookup refusal that a relayed invokeTool resolves with is redacted", () =>
  Effect.gen(function* () {
    const { own, live } = yield* family
    const boilerplate = "is defined"
    yield* Effect.promise(() => own.setEnv("FIXTURE", boilerplate, { type: "secret" }))
    const reply = yield* Effect.promise(() => live.invokeTool("missing", {}))
    expect(reply).toMatchObject({ status: "error", error: expect.stringContaining("missing") })
    expect(reply.error).not.toContain(boilerplate)
  }).pipe(Effect.provide(treeSetup().layer)),
)

// Fix round 1, S10: only a versioned reference is copied back. A bare path is dropped with a note.
it.effect("C37: a bare path returned where a versioned reference is required is dropped with a note", () =>
  Effect.gen(function* () {
    const { ref, id, own } = yield* family
    yield* Effect.promise(() => own.writeFile("/report", "fixture", "text/plain"))
    const result = readResult({ status: "success", result: "report", attachments: ["/report"] })
    expect.assert(result)
    const received = yield* crossedResult(yield* SqlClient, result, ref, id, new Set())
    expect({ copied: received.attachments?.length ?? 0, status: received.status }).toStrictEqual({
      copied: 0,
      status: "success",
    })
    expect(received.result).toContain("did not copy /report")
    expect(
      yield* (yield* SqlClient)`SELECT path FROM files WHERE thread_id=${id} AND parent='/attachments'`,
    ).toStrictEqual([])
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("C20: a target hook and a two-hop handle resolve the same attachment path in different writers", () => {
  const path = "/evidence"
  const send = async (target: ThreadState, content: string) =>
    target.queueMessage({ role: "user", content, attachments: [path as unknown as AttachmentRef] })
  const forward = defineHook({
    id: "forward",
    hook: "before_create_message",
    execute: async (s, m) => {
      if (m.content === "forward") {
        await send(await firstChild(s), "hook writer")
      }
      return m
    },
  })
  const { setup } = treeSetup({}, { hooks: [forward] })
  return Effect.gen(function* () {
    const { id, ref, root, own, live } = yield* family
    const leaf = yield* seedChild(ref)
    yield* Effect.promise(async () => {
      await root.writeFile(path, "root", "text/plain")
      await own.writeFile(path, "child", "text/plain")
    })
    const rootFile = yield* fileRef(id, path)
    const childFile = yield* fileRef(ref, path)
    yield* Effect.promise(async () => {
      await send(await childHandle(live, leaf.id), "root writer")
      await live.injectMessage({ role: "assistant", content: "forward" })
    })
    yield* settled(leaf.id)
    const { messages } = yield* storedMessages(leaf.id)
    for (const [content, file] of [
      ["hook writer", childFile],
      ["root writer", rootFile],
    ] as const) {
      const m = messages.find((m) => m.content === content)
      expect(m).toMatchObject({
        metadata: { forwarded_from: ref },
        attachments: [{ id: file.id, path: expect.stringMatching(copyPath) }],
      })
    }
  }).pipe(Effect.provide(makeLayer(withAgentHooks(setup, { asker: ["forward"] }))))
})

it.effect("C28: a direct tool learns into the tree's printer and the writer's next output", () => {
  const learned = "child_print_token_43809"
  const printing = new Set<string>()
  const logs: string[] = []
  const observer = defineHook({
    id: `report_${learned}`,
    hook: "after_create_message",
    execute: async () => {
      throw new Error("observer failed")
    },
  })
  const learn = defineTool({
    description: "Learn a secret then cause a warning whose hook name contains it",
    execute: async (s) => {
      await s.setEnv("CHILD_ONLY", learned, { type: "secret" })
      await s.injectMessage({ role: "assistant", content: "record progress" })
      return ok("learned")
    },
  })
  const held = heldSend()
  const { setup } = treeSetup(
    { byModel: { watcher: { responses: [held.reply] } } },
    { tools: { learn }, hooks: [observer] },
  )
  return Effect.gen(function* () {
    const { id, root, live } = yield* family
    // Fix round 1, item 1: a send installs the tree's printing set for the tree's live work in this process.
    const m = yield* held.during(
      id,
      printing,
      Effect.gen(function* () {
        expect(yield* Effect.promise(() => live.invokeTool("learn", {}))).toStrictEqual(ok("learned"))
        return yield* Effect.promise(() => root.injectMessage({ role: "assistant", content: `derived ${learned}` }))
      }),
    )
    expect(logs.join("\n")).toContain("Hook report_[redacted] (after_create_message")
    expect(logs.join("\n")).not.toContain(learned)
    expect(printing.has(learned)).toBe(true)
    expect(m.content).toBe("derived [redacted]")
  }).pipe(Effect.provide(makeLayer(withAgentHooks(setup, { asker: [observer.id] }), { logs })))
})

// Fix round 1, S1: the return requires every link of the caller's chain, with or without attachments. A hook that
// returned without awaiting the call has ended its link, so the return is refused and copies nothing.
for (const files of [false, true]) {
  it.effect(`C37: a ${files ? "file" : "text-only"} return after the calling hook returns is refused`, () => {
    const entered = gate()
    const finish = gate()
    let receipt: Promise<string> | undefined
    let file: AttachmentRef | undefined
    const work = defineTool({
      description: "Finish the receipt",
      execute: async () => {
        entered.release()
        await finish.opened
        expect.assert(file)
        return { ...ok("ordinary receipt"), ...(files && { attachments: [file] }) }
      },
    })
    const fire = defineHook({
      id: "fire",
      hook: "before_create_message",
      execute: async (s, m) => {
        receipt = attempt(async () => (await firstChild(s)).invokeTool("work", {}))
        await reached(entered, receipt, "child tool")
        return m
      },
    })
    return Effect.gen(function* () {
      const { id, root, own, ref } = yield* family
      yield* Effect.promise(() => own.writeFile("/report", "fixture", "text/plain"))
      file = yield* fileRef(ref, "/report")
      try {
        yield* Effect.promise(() => root.injectMessage({ role: "user", content: "submit" }))
      } finally {
        finish.release()
      }
      expect.assert(receipt)
      const pending = receipt
      expect(yield* Effect.promise(() => pending)).toBe("HandleExpired")
      expect(yield* row(ref)).toMatchObject({ flow_id: null, run_state: "idle", run_reason: "direct_tool" })
      const sql = yield* SqlClient
      expect(yield* sql`SELECT path FROM files WHERE thread_id=${id} AND path LIKE '/attachments%'`).toStrictEqual([])
    }).pipe(Effect.provide(treeSetup({}, { agent: { hooks: ["fire"] }, hooks: [fire], tools: { work } }).layer))
  })
}

// Fix round 2, T8: the final return redacts every field the caller sees, each attachment display field included. The
// copy commits, then a separate state classifies the caption the returned reference shows, before the call settles.
it.effect("C37: the final return redacts a returned reference's display fields classified after its copy", () => {
  const copied = gate()
  const finish = gate()
  const caption = "sample-caption"
  let ref: AttachmentRef
  const give = defineTool({
    description: "Return a report",
    execute: async () => ({ ...ok(caption), attachments: [{ ...ref, name: caption, description: caption }] }),
  })
  const stores = Layer.effect(
    RunStore,
    Effect.gen(function* () {
      const store = yield* RunStore
      return {
        ...store,
        returnResult: (...args: Parameters<typeof store.returnResult>) =>
          Effect.tap(store.returnResult(...args), () =>
            Effect.promise(async () => {
              copied.release()
              await finish.opened
            }),
          ),
      }
    }),
  ).pipe(Layer.provideMerge(inMemory))
  return Effect.gen(function* () {
    const { ref: child, id, own, live } = yield* family
    yield* Effect.promise(() => own.writeFile("/report", "public report", "text/plain"))
    ref = yield* FileStore.use((files) => files.attachmentRef(child, parseFilePath("/report"), external))
    const separate = yield* stateAtRest(child)
    const pending = live.invokeTool("give", {})
    const sql = yield* SqlClient
    let stored: readonly { path: string; content_id: string }[]
    try {
      yield* Effect.promise(() => reached(copied, pending, "committed copy"))
      stored = yield* sql<{ path: string; content_id: string }>`SELECT path, content_id FROM files
        WHERE thread_id=${id} AND path LIKE '/attachments/%'`
      expect(stored).toHaveLength(1)
      yield* Effect.promise(() => separate.setEnv("CAPTION", caption, { type: "secret" }))
    } finally {
      finish.release()
    }
    const receipt = yield* Effect.promise(() => pending)
    expect(receipt).toMatchObject({
      status: "success",
      result: "[redacted]",
      attachments: [
        { name: "[redacted]", description: "[redacted]", path: stored[0]?.path, id: stored[0]?.content_id },
      ],
    })
  }).pipe(Effect.provide(makeLayer(treeSetup({}, { tools: { give } }).setup, { stores })))
})

// Fix round 2, T8: the final redactor itself, on a copied reference's shape. Its version and its path are kept.
test("C37: final redaction covers display fields of an already copied reference", () => {
  const caption = "sample-caption"
  const copy: AttachmentRef = {
    type: "file",
    id: "file-version",
    name: caption,
    description: caption,
    path: "/attachments/public-copy",
    mimeType: "text/plain",
    size: 1,
  }
  const result = redactedResult({ ...ok(caption), attachments: [copy] }, new Set([caption]))
  expect(result).toStrictEqual({
    ...ok("[redacted]"),
    attachments: [{ ...copy, name: "[redacted]", description: "[redacted]" }],
  })
})

// Fix round 2, T9: the receiver must be writable only when there is a file to copy. A terminated child keeps a handle
// to its live parent, whose tool returns success with only an inline attachment. Nothing is copied, so the caller gets
// the original status and the drop note, and the tool ran once.
it.effect("C37: a return whose every item is dropped needs no writable receiver", () => {
  let actions = 0
  const textOnly = defineTool({ description: "Read", execute: async () => ok("ready") })
  const give = defineTool({
    description: "Report",
    execute: async () => {
      actions++
      return { ...ok("completed"), attachments: [{ name: "report", mimeType: "text/plain", data: "eA==" }] }
    },
  })
  return Effect.gen(function* () {
    const { own } = yield* family
    const parent = yield* Effect.promise(() => own.getParentThread())
    expect.assert(parent)
    yield* Effect.promise(() => own.terminate())
    expect(yield* Effect.promise(() => parent.invokeTool("textOnly", {}))).toStrictEqual(ok("ready"))
    const received = yield* Effect.promise(() =>
      parent.invokeTool("give", {}).then(
        (r) => ({ status: r.status, dropped: r.result?.includes("did not copy") }),
        (error: unknown) => ({ error: error instanceof Error ? error.name : String(error) }),
      ),
    )
    expect({ actions, received }).toStrictEqual({ actions: 1, received: { status: "success", dropped: true } })
  }).pipe(Effect.provide(treeSetup({}, { tools: { give, textOnly } }).layer))
})

// Fix round 2, T9's control: a return that has a file to copy still requires a writable receiver, so a terminated
// caller's thread gets no copy and the call fails with its termination.
it.effect("C37: a return with a file to copy into a terminated receiver copies nothing", () => {
  let ref: AttachmentRef | undefined
  const give = defineTool({
    description: "Report",
    execute: async () => ({ ...ok("completed"), attachments: ref ? [ref] : [] }),
  })
  return Effect.gen(function* () {
    const { id, ref: child, own, root } = yield* family
    yield* Effect.promise(() => root.writeFile("/report", "public report", "text/plain"))
    ref = yield* FileStore.use((files) => files.attachmentRef(id, parseFilePath("/report"), external))
    const parent = yield* Effect.promise(() => own.getParentThread())
    expect.assert(parent)
    yield* Effect.promise(() => own.terminate())
    const received = yield* Effect.promise(() => attempt(() => parent.invokeTool("give", {})))
    const sql = yield* SqlClient
    expect({
      received,
      copies: yield* sql`SELECT path FROM files WHERE thread_id=${child} AND path LIKE '/attachments/%'`,
    }).toStrictEqual({ received: "ThreadTerminated", copies: [] })
  }).pipe(Effect.provide(treeSetup({}, { tools: { give } }).layer))
})
