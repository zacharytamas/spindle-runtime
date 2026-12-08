import { expect, it } from "@effect/vitest"
import { defineHook, defineTool } from "@standardagents/spec"
import { Effect } from "effect"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { firstChild, reached, recover, withAgentHooks } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { row, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { storeAt, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

// Rule C44 end to end: another store terminates the target, which this process hears of by no notice, and a fresh handle
// inserts a message that its snapshot allows (rule C19). The waiting hook's next read must not return it.
it.effect("C44: a hook's read after a real termination and a fresh insert never returns the new message", () =>
  withDatabaseFile((filename) => {
    const waiting = gate()
    const resume = gate()
    let outcome: string | undefined
    let seen: (string | null)[] = []
    const observe = defineHook({
      id: "observe",
      hook: "before_create_message",
      execute: async (state, draft) => {
        if (draft.content !== "first") {
          return draft
        }
        expect((await state.getMessages()).messages).toStrictEqual([])
        waiting.release()
        await resume.opened
        outcome = await attempt(async () => {
          seen = (await state.getMessages()).messages.map((message) => message.content)
        })
        return draft
      },
    })
    const { setup } = treeSetup({}, { hooks: [observe] })
    return Effect.gen(function* () {
      const { ref, root, live } = yield* family
      const write = attempt(() => live.injectMessage({ role: "user", content: "first" }))
      try {
        yield* Effect.promise(() => reached(waiting, write, "first read"))
        yield* RunStore.use((other) => other.terminate(ref, external)).pipe(Effect.provide(storeAt(filename)))
        expect((yield* row(ref))?.terminated_at).toStrictEqual(expect.any(Number))
        const fresh = yield* Effect.promise(() => root.getChildThread(ref))
        expect.assert(fresh)
        expect(yield* Effect.promise(() => fresh.injectMessage({ role: "user", content: "after" }))).toMatchObject({
          content: "after",
        })
      } finally {
        resume.release()
      }
      yield* Effect.promise(() => write)
      expect({ outcome, seen }).toStrictEqual({ outcome: "HandleExpired", seen: [] })
    }).pipe(Effect.provide(makeLayer(withAgentHooks(setup, { asker: ["observe"] }), { filename })))
  }),
)

// Rule C44 end to end: another process recovers the caller's thread while a direct run it started waits. The run's
// next read must refuse, although this process has not polled yet.
it.effect("C44: a direct run's read after another process recovers its caller rejects with HandleExpired", () =>
  withDatabaseFile((filename) => {
    const waiting = gate()
    const resume = gate()
    let outcome: string | undefined
    const readTwice = defineTool({
      description: "Read before and after the caller is recovered",
      execute: async (state) => {
        await expect(state.getValue("version")).resolves.toBeNull()
        waiting.release()
        await resume.opened
        outcome = await attempt(() => state.getValue("version"))
        return ok("read")
      },
    })
    const relay = defineTool({
      description: "Run the reads on the child",
      execute: async (state) => (await firstChild(state)).invokeTool("readTwice", {}),
    })
    const { setup } = treeSetup({}, { tools: { relay, readTwice } })
    return Effect.gen(function* () {
      const { id, root } = yield* family
      const outer = attempt(() => root.invokeTool("relay", {}))
      try {
        yield* Effect.promise(() => reached(waiting, outer, "first read"))
        const before = (yield* row(id))?.flow_id
        expect(before).toStrictEqual(expect.any(String))
        yield* recover(filename, id)
        expect((yield* row(id))?.flow_id).not.toBe(before)
      } finally {
        resume.release()
      }
      yield* Effect.promise(() => outer)
      expect(outcome).toBe("HandleExpired")
    }).pipe(Effect.provide(makeLayer(setup, { filename })))
  }),
)
