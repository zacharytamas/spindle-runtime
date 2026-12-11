import { expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { attempt, callsOf, ok } from "#conformance/scenarios/harness.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { childHandle, createChild, invoke, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

// Rules C1 and C14: the methods a relayed handle keeps. Each works while its chain holds and rejects with HandleExpired
// once a link has ended. A tool's handle ends when the tool returns.
const kept = () => {
  const handles: { retained?: ThreadState } = {}
  const keep = defineTool({
    description: "Keep a child handle past this call",
    execute: async (s: ThreadState) => {
      const [entry] = s.children
      expect.assert(entry, "expected a child")
      handles.retained = await childHandle(s, entry.reference)
      return ok("kept")
    },
  })
  return { handles, keep }
}

// A parent, a settled child with a file and a text value, a live handle on the child, and an expired one.
const withHandles = <A, E, R>(
  body: (handles: {
    id: string
    ref: string
    live: ThreadState
    expired: ThreadState
    root: ThreadState
  }) => Effect.Effect<A, E, R>,
) => {
  const { handles, keep } = kept()
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const own = yield* stateAtRest(ref)
    yield* Effect.promise(async () => {
      await own.writeFile("/note.txt", "hello", "text/plain")
      await own.setEnv("NOTE", "plain note", { type: "text" })
    })
    const root = yield* stateAtRest(id)
    const live = yield* Effect.promise(() => childHandle(root, ref))
    yield* invoke(id, "keep")
    expect.assert(handles.retained, "expected the tool to keep a handle")
    return yield* body({ id, ref, live, expired: handles.retained, root })
  }).pipe(
    Effect.provide(
      treeSetup(
        {},
        {
          tools: {
            keep,
            ping: defineTool({ description: "Identify target", execute: async (s: ThreadState) => ok(s.threadId) }),
          },
        },
      ).layer,
    ),
  )
}

const reads = (messageId: string): Record<string, (handle: ThreadState) => unknown> => ({
  getMessages: (handle) => handle.getMessages(),
  getMessage: (handle) => handle.getMessage(messageId),
  getValue: (handle) => handle.getValue("k"),
  status: (handle) => handle.status(),
  user: (handle) => handle.user(),
  loadModel: (handle) => handle.loadModel("asker"),
  loadPrompt: (handle) => handle.loadPrompt("asker"),
  loadAgent: (handle) => handle.loadAgent("asker"),
  getPromptNames: (handle) => handle.getPromptNames(),
  getAgentNames: (handle) => handle.getAgentNames(),
  getModelNames: (handle) => handle.getModelNames(),
  readFile: (handle) => handle.readFile("/note.txt"),
  readFileStream: (handle) => handle.readFileStream("/note.txt"),
  statFile: (handle) => handle.statFile("/note.txt"),
  readdirFile: (handle) => handle.readdirFile("/"),
  getFileStats: (handle) => handle.getFileStats(),
  grepFiles: (handle) => handle.grepFiles("hello"),
  findFiles: (handle) => handle.findFiles("*.txt"),
  getFileThumbnail: (handle) => handle.getFileThumbnail("/note.txt"),
  getChildThread: (handle) => handle.getChildThread("missing"),
  getParentThread: (handle) => handle.getParentThread(),
  env: (handle) => handle.env("NOTE"),
  envType: (handle) => handle.envType("NOTE"),
  instanceEnv: (handle) => handle.instanceEnv?.("NOT_SET"),
})

for (const method of Object.keys(reads(""))) {
  it.effect(`rules C1 and C14 a relayed ${method} reads while its chain holds and rejects once it has ended`, () =>
    withHandles(({ ref, live, expired }) =>
      Effect.gen(function* () {
        const [first] = yield* SqlClient.use(
          (sql) => sql<{ id: string }>`SELECT id FROM messages WHERE thread_id=${ref}`,
        )
        const read = reads(first?.id ?? "")[method]
        expect.assert(read)
        expect(yield* Effect.promise(() => attempt(() => read(live)))).toBe("done")
        expect(yield* Effect.promise(() => attempt(() => read(expired)))).toBe("HandleExpired")
      }),
    ),
  )
}

it.effect("C14: the three code-running members check expiry before invalid arguments", () =>
  withHandles(({ live, expired }) =>
    Effect.gen(function* () {
      for (const name of ["injectMessage", "updateMessage", "invokeTool"] as const) {
        expect
          .soft(yield* Effect.promise(() => attempt(() => Reflect.apply(expired[name], expired, [42, 42]))), name)
          .toBe("HandleExpired")
      }
      const original = yield* Effect.promise(() => live.injectMessage({ role: "user", content: "fresh" }))
      expect(yield* Effect.promise(() => live.updateMessage(original.id, { content: "updated" }))).toMatchObject({
        content: "updated",
      })
      expect(yield* Effect.promise(() => live.invokeTool("ping", {}))).toMatchObject({ status: "success" })
    }),
  ),
)

const secret = "source-secret-3307"

// An admission wakes its thread, and the run deletes each entry it takes, so the tests read what the run stored.
const delivered = (threadId: string) =>
  Effect.gen(function* () {
    yield* settled(threadId)
    return (yield* storedMessages(threadId)).messages
  })

it.effect(
  "rules C7, C9 and C12 a relayed queueMessage redacts with the source's live set and is fenced on its chain",
  () =>
    withHandles(({ id, ref, live, expired, root }) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => root.setEnv("SOURCE_TOKEN", secret, { type: "secret" }))
        const outcomes = yield* Effect.promise(async () => [
          await attempt(() =>
            live.queueMessage({ role: "user", content: `down ${secret}`, metadata: { note: secret } }),
          ),
          await attempt(() => expired.queueMessage({ role: "user", content: "late" })),
        ])
        expect(outcomes).toStrictEqual(["done", "HandleExpired"])
        const messages = yield* delivered(ref)
        expect(messages.filter((m) => m.content === "down [redacted]")).toMatchObject([
          { role: "user", metadata: { note: "[redacted]", forwarded_from: id } },
        ])
        expect(messages.filter((m) => m.content === "late" || JSON.stringify(m).includes(secret))).toStrictEqual([])
      }),
    ),
)

it.effect("rules C7, C9 and C15 a relayed queueTool refuses a secret of the source and is fenced on its chain", () =>
  withHandles(({ ref, live, expired, root }) =>
    Effect.gen(function* () {
      yield* Effect.promise(() => root.setEnv("SOURCE_TOKEN", secret, { type: "secret" }))
      const outcomes = yield* Effect.promise(async () => [
        await attempt(() => live.queueTool("keep", { note: secret })),
        await attempt(() => live.queueTool("keep", { [secret]: true })),
        await attempt(() => expired.queueTool("keep", {})),
        await attempt(() => live.queueTool("keep", {})),
      ])
      expect(outcomes).toStrictEqual(["SecretInArguments", "SecretInArguments", "HandleExpired", "done"])
      const queued = (yield* delivered(ref)).filter((m) => m.metadata?.queued === true)
      expect(queued.map((m) => callsOf(m).map((call) => [call.function.name, call.function.arguments]))).toStrictEqual([
        [["keep", "{}"]],
      ])
    }),
  ),
)

it.effect("rules C7 and C17 a relayed setValue refuses a secret of the source and is fenced on its chain", () =>
  withHandles(({ ref, live, expired, root }) =>
    Effect.gen(function* () {
      yield* Effect.promise(() => root.setEnv("SOURCE_TOKEN", secret, { type: "secret" }))
      const outcomes = yield* Effect.promise(async () => [
        await attempt(() => live.setValue("result", { text: `holds ${secret}` })),
        await attempt(() => expired.setValue("late", "value")),
        await attempt(() => live.setValue("result", { text: "plain" })),
      ])
      expect(outcomes).toStrictEqual(["SecretInValue", "HandleExpired", "done"])
      const own = yield* stateAtRest(ref)
      expect(
        yield* Effect.promise(async () => [await own.getValue("result"), await own.getValue("late")]),
      ).toStrictEqual([{ text: "plain" }, null])
    }),
  ),
)

it.effect("rules C7 and C16 a relayed terminate is fenced on its chain at commit", () =>
  withHandles(({ ref, live, expired }) =>
    Effect.gen(function* () {
      expect(yield* Effect.promise(() => attempt(() => expired.terminate()))).toBe("HandleExpired")
      const row = () =>
        SqlClient.use((sql) => sql<{ terminated_at: number | null }>`SELECT terminated_at FROM threads WHERE id=${ref}`)
      expect(yield* row()).toEqual([{ terminated_at: null }])
      yield* Effect.promise(() => live.terminate())
      expect(yield* row()).toEqual([{ terminated_at: live.terminated }])
    }),
  ),
)

it.effect("rule C18 a value read with env through a relayed handle joins the source's live set", () =>
  withHandles(({ id, ref, live, root }) =>
    Effect.gen(function* () {
      const own = yield* stateAtRest(ref)
      const value = yield* Effect.promise(async () => {
        await own.setEnv("CHILD_TOKEN", secret, { type: "secret" })
        return live.env("CHILD_TOKEN")
      })
      expect(value).toBe(secret)
      yield* Effect.promise(() => root.queueMessage({ role: "user", content: `echo ${value}` }))
      expect((yield* delivered(id)).map((m) => m.content)).toContain("echo [redacted]")
    }),
  ),
)

it.effect("runCode returns the same export through local and relayed handles and checks expiry first", () =>
  withHandles(({ ref, live, expired }) =>
    Effect.gen(function* () {
      expect(() => Reflect.apply(expired.runCode, expired, [42])).toThrow(
        expect.objectContaining({ _tag: "HandleExpired" }),
      )
      const own = yield* stateAtRest(ref)
      for (const state of [own, live]) {
        expect(yield* Effect.promise(() => state.runCode("export default 42"))).toMatchObject({
          status: "success",
          result: 42,
        })
      }
    }),
  ),
)

const deferredMethods = ["getUserValue", "setUserValue", "listUserValues"] as const

const exerciseSurface = async (handle: ThreadState, own: ThreadState) => {
  expect(handle).toMatchObject({
    threadId: own.threadId,
    agentId: own.agentId,
    userId: own.userId,
    createdAt: own.createdAt,
    children: own.children,
    arguments: own.arguments,
    execution: null,
    terminated: null,
    context: {},
  })
  handle.emit("progress", {})
  await expect(attempt(() => handle.stopSession())).resolves.toBe("InvalidArguments")
  for (const method of deferredMethods) {
    const local = await attempt(() => Reflect.apply(own[method], own, []))
    expect(local).toContain("not available")
    await expect(attempt(() => Reflect.apply(handle[method], handle, []))).resolves.toBe(local)
  }
  // M4-4: the scheduling members act on the target through the handle as on its own state.
  for (const state of [own, handle]) {
    await expect(attempt(() => state.scheduleEffect("no_such_effect", {}))).resolves.toBe("QueueRefused")
    await expect(state.getScheduledEffects()).resolves.toStrictEqual([])
    await expect(state.removeScheduledEffect(crypto.randomUUID())).resolves.toBe(false)
  }
  // M7-3a: a read without arguments finds nothing, and a mutation without them refuses, through the handle as at home.
  for (const [method, outcome] of [
    ["list", "done"],
    ["get", "done"],
    ["readFile", "done"],
    ["install", "InvalidArguments"],
    ["setEnabled", "InvalidArguments"],
    ["remove", "InvalidArguments"],
  ] as const) {
    const local = await attempt(() => Reflect.apply(own.skills[method], own.skills, []))
    expect(local, method).toBe(outcome)
    await expect(attempt(() => Reflect.apply(handle.skills[method], handle.skills, []))).resolves.toBe(local)
  }
  await handle.setValue("k", "on target")
  await handle.setEnv("NOTE", "source", { type: "text" })
  await handle.mkdirFile("/folder")
  await handle.writeFile("/note.txt", "hello", "text/plain")
  const m = await handle.injectMessage({ role: "assistant", content: "insert" })
  for (const [method, read] of Object.entries(reads(m.id))) {
    await expect(
      attempt(() => read(handle)),
      method,
    ).resolves.toBe("done")
  }
  await expect(handle.getValue("k")).resolves.toBe("on target")
  await expect(handle.env("NOTE")).resolves.toBe("source")
  await expect(handle.updateMessage(m.id, { content: "update" })).resolves.toMatchObject({ content: "update" })
  await expect(own.getMessage(m.id)).resolves.toMatchObject({ content: "update" })
  await expect(handle.deleteMessage(m.id)).resolves.toBe(true)
  await handle.moveFile("/note.txt", "/folder/note")
  await handle.renameFile("/folder/note", "renamed")
  await handle.unlinkFile("/folder/renamed")
  await handle.rmdirFile("/folder")
  await expect(own.statFile("/folder")).resolves.toBeNull()
  await expect(handle.invokeTool("identify", {})).resolves.toStrictEqual(ok(own.threadId))
  await handle.setStatus("available")
  await handle.notifyParent("progress")
}

it.effect("C1: parent and child lookups expose the full at-rest ThreadState surface", () => {
  const identify = defineTool({ description: "Identify the thread", execute: async (s: ThreadState) => ok(s.threadId) })
  return Effect.gen(function* () {
    for (const direction of ["parent", "child"] as const) {
      const { id, ref, own, root, live } = yield* family
      const target = direction === "child" ? own : root
      const handle = direction === "child" ? live : yield* Effect.promise(() => own.getParentThread())
      expect.assert(handle)
      yield* Effect.promise(() => exerciseSurface(handle, target))
      yield* settled(id)
      const sql = yield* SqlClient
      yield* Effect.promise(() => handle.queueMessage({ role: "user", content: "queued" }))
      yield* settled(target.threadId)
      yield* Effect.sync(() => handle.queueTool("identify", {}))
      yield* settled(target.threadId)
      yield* Effect.promise(() => handle.runAgent("notes"))
      yield* settled(target.threadId)
      const { messages } = yield* storedMessages(target.threadId)
      expect(messages).toContainEqual(expect.objectContaining({ content: "queued" }))
      expect(messages).toContainEqual(
        expect.objectContaining({ role: "tool", name: "identify", content: target.threadId }),
      )
      expect(messages).toContainEqual(expect.objectContaining({ content: "notes reply" }))
      yield* Effect.promise(() => handle.terminate())
      expect(yield* sql`SELECT terminated_at FROM threads WHERE id=${direction === "child" ? ref : id}`).toEqual([
        { terminated_at: expect.any(Number) },
      ])
    }
  }).pipe(
    Effect.provide(
      treeSetup(
        {
          byModel: {
            lead: { responses: Array.from({ length: 4 }, () => ({ text: "lead reply" })) },
            asker: { responses: [{ text: "asker reply" }, { text: "asker reply" }] },
            notes: { responses: [{ text: "notes reply" }, { text: "notes reply" }] },
          },
        },
        { tools: { identify }, side: { stopOnResponse: true } },
      ).layer,
    ),
  )
})
