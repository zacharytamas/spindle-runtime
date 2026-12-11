import { expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { HandleExpired } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { firstChild } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { classify, family, secret } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { pack } from "#runtime/test/execution/skill-fixtures.ts"
import { treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

it.effect("a relayed install admitted before the tool returns cannot commit after the handle expires", () => {
  const admitted = gate()
  const resume = gate()
  let armed = false
  let paused = false
  let pending: Promise<string> | undefined
  const relay = defineTool({
    description: "Start an install while the child handle is live",
    execute: async (state) => {
      const { skills } = await firstChild(state)
      armed = true
      pending = attempt(() => skills.install(pack("late-guide")))
      await Promise.race([admitted.opened, pending])
      return ok("finished")
    },
  })
  const stores = Layer.effect(
    RunStore,
    RunStore.use((runs) =>
      Effect.succeed({
        ...runs,
        readGate: (...args: Parameters<typeof runs.readGate>) =>
          Effect.tap(runs.readGate(...args), () => {
            if (!armed) {
              return Effect.void
            }
            armed = false
            paused = true
            admitted.release()
            return Effect.promise(() => resume.opened)
          }),
      }),
    ),
  ).pipe(Layer.provideMerge(inMemory))
  const { setup } = treeSetup({}, { tools: { relay } })
  return Effect.gen(function* () {
    const { root, live } = yield* family
    try {
      const outer = yield* Effect.promise(() => root.invokeTool("relay", {}))
      expect(outer, outer.error).toMatchObject(ok("finished"))
    } finally {
      resume.release()
    }
    expect.assert(pending)
    const outcome = yield* Effect.promise(() => Promise.resolve(pending))
    expect(outcome).toBe("HandleExpired")
    expect(paused).toBe(true)
    const sql = yield* SqlClient
    expect(yield* sql`SELECT name FROM skills`).toEqual([])
    expect(yield* sql`SELECT path FROM skill_files`).toEqual([])
    expect(yield* Effect.promise(() => live.skills.install(pack("on-time")))).toMatchObject({ name: "on-time" })
  }).pipe(Effect.provide(makeLayer(setup, { stores })))
})

it.effect("a relayed read redacts a value classified after the skill was installed", () =>
  Effect.gen(function* () {
    const { root, own, live } = yield* family
    const name = "token-guide"
    const read = yield* Effect.promise(async () => {
      await own.skills.install(pack(name, `Use ${secret} here`))
      await classify(root)
      const { skills } = live
      return JSON.stringify([
        await skills.list(),
        await skills.get(name),
        await skills.readFile(name, "references/example.txt"),
      ])
    })
    expect(read).not.toContain(secret)
    expect(read.match(/\[redacted\]/gu)).toHaveLength(4)
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("a relayed read with nothing to find still passes the store gate", () => {
  let refusing = false
  const stores = Layer.effect(
    RunStore,
    RunStore.use((runs) =>
      Effect.succeed({
        ...runs,
        readGate: (...args: Parameters<typeof runs.readGate>) =>
          Effect.suspend(() => (refusing ? Effect.fail(new HandleExpired()) : runs.readGate(...args))),
      }),
    ),
  ).pipe(Layer.provideMerge(inMemory))
  return Effect.gen(function* () {
    const { live } = yield* family
    refusing = true
    const { skills } = live
    for (const read of [() => skills.readFile("missing", "../escape"), () => skills.get(7 as never)]) {
      expect(yield* Effect.promise(() => attempt(read))).toBe("HandleExpired")
    }
  }).pipe(Effect.provide(makeLayer(treeSetup().setup, { stores })))
})
