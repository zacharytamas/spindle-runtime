import { expect, it } from "@effect/vitest"
import { defineTool, type ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { ok } from "#conformance/scenarios/harness.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { childHandle, createChild, invoke, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"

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
