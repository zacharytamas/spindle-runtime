import { expect, it } from "@effect/vitest"
import { defineHook, defineTool, type Message, type ThreadState } from "@standardagents/spec"
import { Effect, Fiber } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { firstChild, reached, withAgentHooks } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { classify, family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { toolCall, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

it.effect("control C36: classifying the update id during its before hook preserves the row", () => {
  const entered = gate(),
    release = gate()
  const before = defineHook({
    id: "pause",
    hook: "before_update_message",
    execute: async (_s, _id, patch) => {
      entered.release()
      await release.opened
      return patch
    },
  })
  const { setup } = treeSetup({}, { hooks: [before] })
  return Effect.gen(function* () {
    const { live, own, id } = yield* family
    const [protectedRow, ordinaryRow] = yield* Effect.promise(
      async () =>
        [
          await own.injectMessage({ role: "user", content: "original" }),
          await own.injectMessage({ role: "user", content: "ordinary" }),
        ] as const,
    )
    const separate = yield* stateAtRest(id)
    const update = attempt(() => live.updateMessage(protectedRow.id, { content: "edited" }))
    try {
      yield* Effect.promise(() => reached(entered, update, "before update"))
      yield* Effect.promise(() => classify(separate, protectedRow.id))
    } finally {
      release.release()
    }
    expect(yield* Effect.promise(() => update)).toBe("SecretInValue")
    expect(yield* Effect.promise(() => own.getMessage(protectedRow.id))).toEqual(protectedRow)
    expect(yield* Effect.promise(() => live.updateMessage(ordinaryRow.id, { content: "edited" }))).toMatchObject({
      content: "edited",
    })
  }).pipe(Effect.provide(makeLayer(withAgentHooks(setup, { asker: ["pause"] }))))
})

for (const member of ["insert", "update"] as const) {
  it.effect(`control C38: ${member} acknowledges the committed row after the hook edits its argument`, () => {
    let observed = 0
    const label = "published heading"
    const change = async (s: ThreadState, m: Message) => {
      if (m.content !== label) return
      observed++
      await s.setEnv("HEADING", label, { type: "secret" })
      m.content = "hook's copy"
    }
    const after =
      member === "insert"
        ? defineHook({ id: "change", hook: "after_create_message", execute: change })
        : defineHook({ id: "change", hook: "after_update_message", execute: change })
    const { setup } = treeSetup({}, { hooks: [after] })
    return Effect.gen(function* () {
      const { live, own, ref } = yield* family
      const message = yield* Effect.promise(async () => {
        if (member === "insert") return live.injectMessage({ role: "assistant", content: label })
        const previous = await own.injectMessage({ role: "assistant", content: "before" })
        return live.updateMessage(previous.id, { content: label })
      })
      expect(observed).toBe(1)
      const sql = yield* SqlClient
      expect(yield* sql`SELECT content FROM messages WHERE thread_id=${ref} AND id=${message.id}`).toEqual([
        { content: label },
      ])
      expect(message).toEqual(yield* Effect.promise(() => own.getMessage(message.id)))
    }).pipe(Effect.provide(makeLayer(withAgentHooks(setup, { asker: ["change"] }))))
  })
}

for (const hooks of [true, false])
  for (const reason of ["terminated", "classified id"] as const) {
    it.effect(
      `control C40: an update refused for ${reason} skips setup ${hooks ? "with" : "without"} message hooks`,
      () => {
        let defaults = 0,
          entries = 0
        const sibling = defineTool({
          description: "Has an authored default",
          args: z.object({
            heading: z.string().default(() => {
              defaults++
              return "Untitled"
            }),
          }),
          execute: async () => ok("ok"),
        })
        const before = defineHook({
          id: "observe",
          hook: "before_update_message",
          execute: async (_s, _id, patch) => {
            entries++
            return patch
          },
        })
        const { setup } = treeSetup({}, { tools: { sibling }, hooks: [before] })
        return Effect.gen(function* () {
          const { root, live, own } = yield* family
          const message = yield* Effect.promise(() => own.injectMessage({ role: "user", content: "original" }))
          defaults = 0
          expect(yield* Effect.promise(() => live.updateMessage(message.id, { content: "on time" }))).toMatchObject({
            content: "on time",
          })
          expect(entries).toBe(hooks ? 1 : 0)
          expect(defaults).toBeGreaterThan(0)
          if (reason === "terminated") yield* Effect.promise(() => own.terminate())
          else yield* Effect.promise(() => classify(root, message.id))
          defaults = 0
          entries = 0
          const refusal = yield* Effect.promise(() =>
            attempt(() => live.updateMessage(message.id, { content: "late" })),
          )
          expect({ refusal, defaults, entries }).toEqual({
            refusal: reason === "terminated" ? "ThreadTerminated" : "SecretInValue",
            defaults: 0,
            entries: 0,
          })
          expect(yield* Effect.promise(() => own.getMessage(message.id))).toMatchObject({ content: "on time" })
        }).pipe(Effect.provide(makeLayer(withAgentHooks(setup, { asker: hooks ? ["observe"] : [] }))))
      },
    )
  }

it.effect("C40: hold and waiting notices name the relayed member and target thread", () => {
  const entered = gate(),
    release = gate()
  const held = Promise.withResolvers<string>(),
    waiting = Promise.withResolvers<string | undefined>()
  const reportTitle = defineTool({
    description: "Read a title",
    execute: async () => {
      entered.release()
      await release.opened
      return ok("report")
    },
  })
  const relay = defineTool({
    description: "Start the child report",
    execute: async (s) => {
      const child = await firstChild(s)
      const report = attempt(() => child.invokeTool("reportTitle", {}))
      await reached(entered, report, "child report")
      return ok("started")
    },
  })
  const { layer } = treeSetup(
    { byModel: { lead: { responses: [{ toolCalls: [toolCall("relay")] }, { text: "complete" }, { text: "next" }] } } },
    { tools: { relay, reportTitle } },
  )
  return Effect.gen(function* () {
    const { id, ref } = yield* family
    const supervisor = yield* ThreadSupervisor
    const first = yield* Effect.forkChild(
      supervisor.send(id, "run report", { onHold: (label) => Effect.sync(() => held.resolve(label)) }),
    )
    let holdLabel: string, waitingLabel: string | undefined
    try {
      holdLabel = yield* Effect.promise(() => held.promise)
      const second = yield* Effect.forkChild(
        supervisor.send(id, "next", {
          onWaiting: (holder) =>
            Effect.sync(() => waiting.resolve(holder.kind === "local" ? holder.operation : undefined)),
        }),
      )
      waitingLabel = yield* Effect.promise(() => waiting.promise)
      release.release()
      yield* Fiber.join(second)
    } finally {
      release.release()
    }
    yield* Fiber.join(first)
    for (const label of [holdLabel, waitingLabel]) {
      expect(label).toContain(ref)
      expect(label).not.toContain("reportTitle")
      expect(label).toContain("invokeTool")
    }
  }).pipe(Effect.provide(layer))
})
