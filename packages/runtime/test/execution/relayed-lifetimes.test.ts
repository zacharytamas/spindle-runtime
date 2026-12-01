import { expect, it } from "@effect/vitest"
import { defineHook } from "@standardagents/spec"
import { Effect } from "effect"
import { attempt, gate } from "#conformance/scenarios/harness.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { createChild, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

it.effect("rule 43 a relayed write to the parent redacts a secret only the child knows", () =>
  Effect.gen(function* () {
    const secret = "child-only-secret-5520"
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const child = yield* stateAtRest(ref)
    yield* Effect.promise(async () => {
      await child.setEnv("CHILD_TOKEN", secret, { type: "secret" })
      const parent = await child.getParentThread()
      expect.assert(parent, "expected a handle on the parent")
      await parent.injectMessage({ role: "assistant", content: `injected ${secret}`, silent: true })
      await parent.queueMessage({ role: "user", content: `queued ${secret}` })
    })
    yield* settled(id)
    const contents = (yield* storedMessages(id)).messages.map((m) => m.content ?? "")
    expect(contents.filter((c) => c.includes(secret))).toEqual([])
    expect(contents).toEqual(expect.arrayContaining(["injected [redacted]", "queued [redacted]"]))
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("rule 19 each after_subagent_created hook's child handle expires when that hook returns", () => {
  const second = gate()
  const release = gate()
  let lateWrite: string | undefined
  let retained: Promise<void> | undefined
  const first = defineHook({
    id: "first_observer",
    hook: "after_subagent_created",
    execute: async (_state, child) => {
      retained = (async () => {
        await second.opened
        lateWrite = await attempt(() => child.setValue("late", true))
        release.release()
      })()
    },
  })
  const later = defineHook({
    id: "second_observer",
    hook: "after_subagent_created",
    execute: async () => {
      second.release()
      await release.opened
    },
  })
  const { layer } = treeSetup({}, { hooks: [first, later], agent: { hooks: ["first_observer", "second_observer"] } })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* Effect.promise(() => Promise.resolve(retained))
    yield* settled(ref)
    const child = yield* stateAtRest(ref)
    const stored = yield* Effect.promise(() => child.getValue("late"))
    expect({ lateWrite, stored }).toEqual({ lateWrite: "HandleExpired", stored: null })
  }).pipe(Effect.provide(layer))
})
