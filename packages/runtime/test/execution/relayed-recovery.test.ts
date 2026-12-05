import { expect, it } from "@effect/vitest"
import { defineTool, type ThreadState } from "@standardagents/spec"
import { Effect, Fiber } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { PlatformLive } from "#platform"
import { main, spawn } from "#runtime/test/cli/processes.ts"
import { family, holdingConnection, recordAdmissions } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { childHandle, invoke, row, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const recover = (filename: string, id: string) =>
  Effect.gen(function* () {
    const peer = yield* spawn(filename.slice(0, filename.lastIndexOf("/")), main, [
      "recover",
      id,
      "--force",
      "--db",
      filename,
    ]).pipe(Effect.provide(PlatformLive))
    expect(yield* peer.exit, peer.err.join("\n")).toBe(0)
  })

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
      const entered = gate(),
        release = gate()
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
        expect(yield* files()).toEqual(before)
        expect(yield* admissions(ref)).toEqual([])
        expect(yield* admissions(id)).toEqual([])
        expect(yield* sql`SELECT status_text FROM subagents WHERE reference=${ref}`).toEqual([{ status_text: null }])
        expect(yield* sql`SELECT name FROM thread_env WHERE thread_id=${ref}`).toEqual([])
        expect(yield* Effect.promise(() => own.getMessage(message.id))).toMatchObject({ content: "original" })
        expect(yield* Effect.promise(async () => [await own.getValue("before"), await own.getValue("after")])).toEqual([
          1,
          null,
        ])
        expect(yield* row(ref)).toMatchObject({ run_state: "idle" })
      }).pipe(Effect.provide(makeLayer(treeSetup({}, { tools: { hold } }).setup, { filename })))
    }),
  15000,
)
