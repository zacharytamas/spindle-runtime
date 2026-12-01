import { expect, it } from "@effect/vitest"
import { defineTool, type ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { attempt, callsOf, ok } from "#conformance/scenarios/harness.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { childHandle, createChild, invoke, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

// Design note section 6a, rules C1 and C13: a handle on another thread refuses every method that would start a run on
// its target in the caller's call, run a target hook, or change what the target's later runs read.

// Every row a refused method could write, on the target and on the caller's own thread.
const footprint = (...threadIds: ReadonlyArray<string>) =>
  SqlClient.use((sql) =>
    Effect.forEach(
      threadIds,
      (id) => sql`SELECT agent_id, run_state, terminated_at,
        (SELECT count(*) FROM messages WHERE thread_id = ${id}) AS messages,
        (SELECT count(*) FROM thread_env WHERE thread_id = ${id}) AS env,
        (SELECT count(*) FROM files WHERE thread_id = ${id}) AS files,
        (SELECT count(*) FROM queue WHERE thread_id = ${id}) AS queued,
        (SELECT count(*) FROM kv WHERE thread_id = ${id}) AS kv
        FROM threads WHERE id = ${id}`,
      { concurrency: 1 },
    ),
  )

// Valid arguments for each refused method, so that only the narrowing can refuse the call.
const calls = (messageId: string): Record<string, (handle: ThreadState) => Promise<unknown>> => ({
  invokeTool: (handle) => handle.invokeTool("subagents", {}),
  injectMessage: (handle) => handle.injectMessage({ role: "user", content: "down" }),
  updateMessage: (handle) => handle.updateMessage(messageId, { content: "changed" }),
  deleteMessage: (handle) => handle.deleteMessage(messageId),
  setEnv: (handle) => handle.setEnv("RELAYED", "value", { type: "text" }),
  writeFile: (handle) => handle.writeFile("/a.txt", "bytes", "text/plain"),
  unlinkFile: (handle) => handle.unlinkFile("/a.txt"),
  mkdirFile: (handle) => handle.mkdirFile("/dir"),
  rmdirFile: (handle) => handle.rmdirFile("/dir"),
  moveFile: (handle) => handle.moveFile("/a.txt", "/b.txt"),
  renameFile: (handle) => handle.renameFile("/a.txt", "b.txt"),
  runAgent: (handle) => handle.runAgent("notes"),
})

const refusal = (call: () => Promise<unknown>) =>
  call().then(
    () => "resolved",
    (error: { _tag?: string; code?: string; method?: string; message?: string }) => ({
      tag: error._tag,
      code: error.code,
      method: error.method,
      message: error.message,
    }),
  )

const methods = Object.keys(calls(""))

for (const method of methods)
  it.effect(`rules C1 and C13 a relayed ${method} rejects with relayed_handle_unsupported and writes nothing`, () => {
    let retained: ThreadState | undefined
    const keep = defineTool({
      description: "Keep a child handle past this call",
      execute: async (s: ThreadState) => {
        const [entry] = s.children
        expect.assert(entry, "expected a child")
        retained = await childHandle(s, entry.reference)
        return ok("kept")
      },
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const ref = yield* createChild(id, "asker")
      yield* settled(ref)
      const [first] = yield* SqlClient.use((sql) => sql<{ id: string }>`SELECT id FROM messages WHERE thread_id=${ref}`)
      expect.assert(first, "expected a message on the child")
      const call = calls(first.id)[method]
      expect.assert(call)
      const root = yield* stateAtRest(id)
      const handle = yield* Effect.promise(() => childHandle(root, ref))
      // The tool's handle expires when the tool returns, and a refused method still answers with its refusal.
      yield* invoke(id, "keep")
      expect.assert(retained, "expected the tool to keep a handle")
      const expired = retained
      const before = yield* footprint(ref, id)
      const answers = yield* Effect.promise(async () => [
        await refusal(() => call(handle)),
        // Rule C13: the refusal comes before the arguments are read.
        await refusal(() => Reflect.apply(Reflect.get(handle, method), handle, [42, 42, 42])),
        await refusal(() => call(expired)),
      ])
      const expected = {
        tag: "RelayedHandleUnsupported",
        code: "relayed_handle_unsupported",
        method,
        message: `ThreadState.${method} is not available on a handle to another thread in this version of Spindle.`,
      }
      expect(answers).toEqual([expected, expected, expected])
      expect(yield* Effect.promise(() => expired.getValue("anything").then(String, (e) => e._tag))).toBe(
        "HandleExpired",
      )
      expect(yield* footprint(ref, id)).toEqual(before)
    }).pipe(Effect.provide(treeSetup({}, { tools: { keep } }).layer))
  })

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
  }).pipe(Effect.provide(treeSetup({}, { tools: { keep } }).layer))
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

for (const method of Object.keys(reads("")))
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
        expect(outcomes).toEqual(["done", "HandleExpired"])
        const messages = yield* delivered(ref)
        expect(messages.filter((m) => m.content === "down [redacted]")).toMatchObject([
          { role: "user", metadata: { note: "[redacted]", forwarded_from: id } },
        ])
        expect(messages.filter((m) => m.content === "late" || JSON.stringify(m).includes(secret))).toEqual([])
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
      expect(outcomes).toEqual(["SecretInArguments", "SecretInArguments", "HandleExpired", "done"])
      const queued = (yield* delivered(ref)).filter((m) => m.metadata?.queued === true)
      expect(queued.map((m) => callsOf(m).map((call) => [call.function.name, call.function.arguments]))).toEqual([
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
      expect(outcomes).toEqual(["SecretInValue", "HandleExpired", "done"])
      const own = yield* stateAtRest(ref)
      expect(yield* Effect.promise(async () => [await own.getValue("result"), await own.getValue("late")])).toEqual([
        { text: "plain" },
        null,
      ])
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
