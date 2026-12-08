import { expect } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { BeginTransaction, SqlClient } from "effect/sql/SqlClient"
import { ok } from "#conformance/scenarios/harness.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { childHandle, invoke, seedChild, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"

export const family = Effect.gen(function* family() {
  const { id } = yield* createThread("assistant")
  const { id: ref } = yield* seedChild(id)
  const root = yield* stateAtRest(id)
  const own = yield* stateAtRest(ref)
  const live = yield* Effect.promise(() => childHandle(root, ref))
  return { id, ref, root, own, live }
})

export const withExpiredChild = () => {
  let retained: ThreadState | undefined
  const keep = defineTool({
    description: "Retain the child handle until after this tool returns",
    execute: async (state: ThreadState) => {
      const [child] = state.children
      expect.assert(child)
      retained = await childHandle(state, child.reference)
      return ok("retained")
    },
  })
  const handles = Effect.gen(function* handles() {
    const tree = yield* family
    const result = yield* invoke(tree.id, "keep")
    expect(result, result.error).toMatchObject({ status: "success" })
    expect.assert(retained)
    return { ...tree, expired: retained }
  })
  return { handles, layer: treeSetup({}, { tools: { keep } }).layer }
}

// The state under test already holds its own runtime context. Its async store gate waits for this connection.
// BEGIN DEFERRED lets a peer connection commit during the wait without taking a SQLite write lock here.
export const holdingConnection = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  SqlClient.use((sql) => sql.withTransaction(body).pipe(Effect.provideService(BeginTransaction, "BEGIN DEFERRED")))

export const secret = "writer-token-43809"

export const classify = (writer: ThreadState, value = secret) =>
  writer.setEnv("WRITER_TOKEN", value, { type: "secret" })

// Keep committed inserts visible even when a worker immediately takes and deletes the queue row.
export const recordAdmissions = Effect.gen(function* recordAdmissions() {
  const sql = yield* SqlClient
  yield* sql`CREATE TEMP TABLE admissions(thread_id TEXT, kind TEXT, payload TEXT, wake INTEGER)`
  yield* sql`CREATE TEMP TRIGGER record_admission AFTER INSERT ON queue BEGIN
    INSERT INTO admissions VALUES(NEW.thread_id, NEW.kind, NEW.payload, NEW.wake); END`
  return (thread: string) => sql<{ kind: string; payload: string; wake: number }>`
    SELECT kind,payload,wake FROM admissions WHERE thread_id=${thread} ORDER BY rowid`
})
