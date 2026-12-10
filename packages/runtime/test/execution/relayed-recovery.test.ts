import { expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import type { AttachmentRef, ThreadState } from "@standardagents/spec"
import { Effect, Fiber } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { vi } from "vitest"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { CLOSING } from "#runtime/execution/run-status.ts"
import { failed } from "#runtime/execution/tools.ts"
import { parseFilePath } from "#runtime/store/file-path.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { reached, recover } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { family, holdingConnection, recordAdmissions } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { childHandle, invoke, row, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const writes = (child: ThreadState, messageId: string) => ({
  setValue: attempt(() => child.setValue("after", 2)),
  setEnv: attempt(() => child.setEnv("AFTER", "late", { type: "text" })),
  deleteMessage: attempt(() => child.deleteMessage(messageId)),
  writeFile: attempt(() => child.writeFile("/late", "late", "text/plain")),
  mkdirFile: attempt(() => child.mkdirFile("/late-dir")),
  rmdirFile: attempt(() => child.rmdirFile("/kept-dir")),
  unlinkFile: attempt(() => child.unlinkFile("/kept")),
  moveFile: attempt(() => child.moveFile("/kept", "/moved")),
  renameFile: attempt(() => child.renameFile("/kept", "renamed")),
  setStatus: attempt(() => child.setStatus("late")),
  notifyParent: attempt(() => child.notifyParent("late")),
  runAgent: attempt(() => child.runAgent("notes")),
})

const seedTarget = async (own: ThreadState) => {
  await own.writeFile("/kept", "original", "text/plain")
  await own.mkdirFile("/kept-dir")
  return own.injectMessage({ role: "user", content: "original" })
}

it.effect(
  "C14: writes waiting at the gate see a chain link recovered by another process before polling",
  () =>
    withDatabaseFile((filename) => {
      const entered = gate()
      const release = gate()
      let handle: ThreadState | undefined
      const hold = defineTool({
        description: "Keep the parent callback live",
        execute: async (s: ThreadState) => {
          const [entry] = s.children
          expect.assert(entry)
          handle = await childHandle(s, entry.reference)
          entered.release()
          await release.opened
          return ok("done")
        },
      })
      return Effect.gen(function* () {
        const { id, ref, own } = yield* family
        const message = yield* Effect.promise(() => seedTarget(own))
        const sql = yield* SqlClient
        const files = () => sql`SELECT * FROM files ORDER BY thread_id,path`
        const before = yield* files()
        const admissions = yield* recordAdmissions
        const run = yield* Effect.forkScoped(invoke(id, "hold"))
        yield* Effect.promise(() => entered.opened)
        expect.assert(handle)
        const child = handle
        try {
          yield* Effect.promise(() => child.setValue("before", 1))
          const pending = yield* holdingConnection(
            Effect.gen(function* () {
              const pending = writes(child, message.id)
              yield* recover(filename, id)
              return pending
            }),
          )
          expect(yield* row(id)).toMatchObject({ run_reason: "execution_lost" })
          for (const [method, result] of Object.entries(pending)) {
            expect.soft(yield* Effect.promise(() => result), method).toBe("HandleExpired")
          }
        } finally {
          release.release()
        }
        yield* Fiber.await(run)
        expect(yield* files()).toStrictEqual(before)
        expect(yield* admissions(ref)).toStrictEqual([])
        expect(yield* admissions(id)).toStrictEqual([])
        expect(yield* sql`SELECT status_text FROM subagents WHERE reference=${ref}`).toEqual([{ status_text: null }])
        expect(yield* sql`SELECT name FROM thread_env WHERE thread_id=${ref}`).toStrictEqual([])
        expect(yield* Effect.promise(() => own.getMessage(message.id))).toMatchObject({ content: "original" })
        expect(
          yield* Effect.promise(async () => [await own.getValue("before"), await own.getValue("after")]),
        ).toStrictEqual([1, null])
        expect(yield* row(ref)).toMatchObject({ run_state: "idle" })
      }).pipe(Effect.provide(makeLayer(treeSetup({}, { tools: { hold } }).setup, { filename })))
    }),
  15_000,
)

// M3b-7: HandleExpired's text is the runtime's own, so a write that another process expires while it waits at the gate
// rejects with HandleExpired even when the source classifies part of that text.
it.effect(
  "M3b-7 a remotely expired relayed write rejects with HandleExpired when the source classifies part of its text",
  () =>
    withDatabaseFile((filename) => {
      const entered = gate()
      const release = gate()
      let handle: ThreadState | undefined
      const hold = defineTool({
        description: "Keep the parent callback live",
        execute: async (s: ThreadState) => {
          const [entry] = s.children
          expect.assert(entry)
          handle = await childHandle(s, entry.reference)
          entered.release()
          await release.opened
          return ok("done")
        },
      })
      return Effect.gen(function* () {
        const { id, root } = yield* family
        yield* Effect.promise(() => root.setEnv("SOURCE_TOKEN", "handle has expired", { type: "secret" }))
        const run = yield* Effect.forkScoped(invoke(id, "hold"))
        yield* Effect.promise(() => entered.opened)
        expect.assert(handle)
        const child = handle
        try {
          const { setValue } = yield* holdingConnection(
            Effect.gen(function* () {
              const pending = { setValue: attempt(() => child.setValue("after", 2)) }
              yield* recover(filename, id)
              return pending
            }),
          )
          expect(yield* Effect.promise(() => setValue)).toBe("HandleExpired")
        } finally {
          release.release()
        }
        yield* Fiber.await(run)
      }).pipe(Effect.provide(makeLayer(treeSetup({}, { tools: { hold } }).setup, { filename })))
    }),
  15_000,
)

// M3b-7 (receive): invokeTool uses relayed-code's receive screen instead of told, so recovering the caller after
// precheck starts (inside receive's work) returns HandleExpired without invoking refuseHeld even when the source
// classifies part of HandleExpired's text.
it.effect(
  "M3b-7 a remotely expired relayed invokeTool rejects with HandleExpired when the source classifies part of its text",
  () =>
    withDatabaseFile((filename) => {
      const entered = gate()
      const release = gate()
      let handle: ThreadState | undefined
      const hold = defineTool({
        description: "Keep the parent callback live",
        execute: async (s: ThreadState) => {
          const [entry] = s.children
          expect.assert(entry)
          handle = await childHandle(s, entry.reference)
          entered.release()
          await release.opened
          return ok("done")
        },
      })
      return Effect.gen(function* () {
        const { id, root } = yield* family
        yield* Effect.promise(() => root.setEnv("SOURCE_TOKEN", "handle has expired", { type: "secret" }))
        const run = yield* Effect.forkScoped(invoke(id, "hold"))
        yield* Effect.promise(() => entered.opened)
        expect.assert(handle)
        const child = handle
        const runs = yield* RunStore
        const realPrecheck = runs.precheck
        let prechecked = false
        const precheckSpy = vi.spyOn(runs, "precheck").mockImplementation((threadId, origin, operation) =>
          Effect.gen(function* () {
            prechecked = true
            yield* Effect.scoped(recover(filename, id)).pipe(Effect.orDie)
            return yield* realPrecheck(threadId, origin, operation)
          }),
        )
        const refuseSpy = vi.spyOn(runs, "refuseHeld")
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            precheckSpy.mockRestore()
            refuseSpy.mockRestore()
          }),
        )
        try {
          const called = yield* Effect.promise(() => attempt(() => child.invokeTool("notes", {})))
          expect(called).toBe("HandleExpired")
          expect(prechecked).toBe(true)
          expect(refuseSpy).not.toHaveBeenCalled()
        } finally {
          release.release()
        }
        yield* Fiber.await(run)
      }).pipe(Effect.provide(makeLayer(treeSetup({}, { tools: { hold } }).setup, { filename })))
    }),
  15_000,
)

// Fix round 1, S1: a return belongs to its producing flow. A producer that another process displaced publishes nothing,
// copies no file, and its caller gets the lost-run outcome, with or without attachments.
for (const files of [false, true]) {
  it.effect(
    `C37: a displaced producer's ${files ? "file" : "text-only"} return publishes nothing`,
    () =>
      withDatabaseFile((filename) => {
        const entered = gate()
        const finish = gate()
        let file: AttachmentRef | undefined
        const give = defineTool({
          description: "Return the report",
          execute: async () => {
            entered.release()
            await finish.opened
            expect.assert(file)
            return { ...ok("report"), ...(files && { attachments: [file] }) }
          },
        })
        return Effect.gen(function* () {
          const { id, ref, own, live } = yield* family
          yield* Effect.promise(() => own.writeFile("/report", "fixture", "text/plain"))
          file = yield* FileStore.use((s) => s.attachmentRef(ref, parseFilePath("/report"), external))
          const pending = live.invokeTool("give", {})
          try {
            yield* Effect.promise(() => reached(entered, pending, "file tool"))
            yield* recover(filename, ref)
            expect(yield* row(ref)).toMatchObject({ flow_id: null, run_reason: "execution_lost" })
          } finally {
            finish.release()
          }
          expect(yield* Effect.promise(() => pending)).toStrictEqual(failed(CLOSING.lost))
          const sql = yield* SqlClient
          expect(yield* sql`SELECT path FROM files WHERE thread_id=${id} AND path LIKE '/attachments%'`).toStrictEqual(
            [],
          )
        }).pipe(Effect.provide(makeLayer(treeSetup({}, { tools: { give } }).setup, { filename })))
      }),
    15_000,
  )
}
