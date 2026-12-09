import { expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import { Effect, Fiber } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import {
  classify,
  family,
  recordAdmissions,
  secret,
  withExpiredChild,
} from "#runtime/test/execution/relayed-write-fixtures.ts"
import { seedChild, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

it.effect("C22: deleteMessage deletes on a live chain and preserves rows on expiry or termination", () => {
  const env = withExpiredChild()
  return Effect.gen(function* () {
    const { expired, live, own } = yield* env.handles
    yield* Effect.promise(async () => {
      const draft = { role: "user" as const, content: "on the child" }
      const a = await own.injectMessage(draft)
      const b = await own.injectMessage(draft)
      const late = await attempt(() => expired.deleteMessage(a.id))
      await expect(own.getMessage(a.id)).resolves.toMatchObject({ content: "on the child" })
      const removed = await live.deleteMessage(a.id)
      const missing = await live.deleteMessage(a.id)
      await own.terminate()
      const dead = await attempt(() => live.deleteMessage(b.id))
      expect([late, removed, missing, dead]).toStrictEqual(["HandleExpired", true, false, "ThreadTerminated"])
      await expect(own.getMessage(a.id)).resolves.toBeNull()
      await expect(own.getMessage(b.id)).resolves.toMatchObject({ content: "on the child" })
    })
  }).pipe(Effect.provide(env.layer))
})

it.effect("C22: deleteMessage preserves an open caller until its running tool settles", () => {
  const entered = gate()
  const release = gate()
  const hold = defineTool({
    description: "Hold open",
    execute: async () => {
      entered.release()
      await release.opened
      return ok("done")
    },
  })
  const env = treeSetup(
    { byModel: { asker: { responses: [{ toolCalls: [{ name: "hold", arguments: {} }] }, { text: "done" }] } } },
    { tools: { hold } },
  )
  return Effect.gen(function* () {
    const { ref, live, own } = yield* family
    const send = yield* Effect.forkScoped(sendMessage(ref, "go"))
    yield* Effect.promise(() => entered.opened)
    let messageId: string
    try {
      const caller = (yield* storedMessages(ref)).messages.find((m) => m.tool_calls !== null && m.role === "assistant")
      expect.assert(caller)
      messageId = caller.id
      const outcome = yield* Effect.promise(() => attempt(() => live.deleteMessage(caller.id)))
      expect(outcome).toBe("CallerHasOpenCalls")
      expect(yield* Effect.promise(() => own.getMessage(caller.id))).toMatchObject({ tool_calls: caller.tool_calls })
    } finally {
      release.release()
    }
    yield* Fiber.join(send)
    expect(yield* Effect.promise(() => live.deleteMessage(messageId))).toBe(true)
    expect(yield* Effect.promise(() => own.getMessage(messageId))).toBeNull()
  }).pipe(Effect.provide(env.layer))
})

it.effect("C36: deleteMessage refuses a classified message id and preserves the message", () =>
  Effect.gen(function* () {
    const { root, live, own } = yield* family
    yield* Effect.promise(async () => {
      const a = await own.injectMessage({ role: "user", content: "protected" })
      const b = await own.injectMessage({ role: "user", content: "ordinary" })
      await classify(root, a.id.slice(0, 12))
      const refused = await attempt(() => live.deleteMessage(a.id))
      const accepted = await live.deleteMessage(b.id)
      expect([refused, accepted]).toStrictEqual(["SecretInValue", true])
      await expect(own.getMessage(a.id)).resolves.toMatchObject({ content: "protected" })
      await expect(own.getMessage(b.id)).resolves.toBeNull()
    })
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("C25: notifyParent and setStatus act as the child, redact at commit and fence expired callers", () => {
  const env = withExpiredChild()
  return Effect.gen(function* () {
    const { id, ref, live, expired, root } = yield* env.handles
    const other = yield* stateAtRest(id)
    yield* Effect.promise(async () => {
      await root.setEnv("OLD", "known-secret-934", { type: "secret" })
      await classify(other)
    })
    const admissions = yield* recordAdmissions
    const text = `progress known-secret-934 ${secret}`
    const answers = yield* Effect.promise(async () => [
      await attempt(() => live.setStatus(text)),
      await attempt(() => live.notifyParent(text)),
      await attempt(() => expired.setStatus("late")),
      await attempt(() => expired.notifyParent("late")),
    ])
    expect(answers).toStrictEqual(["done", "done", "HandleExpired", "HandleExpired"])
    const sql = yield* SqlClient
    expect(yield* sql`SELECT status_text FROM subagents WHERE reference=${ref}`).toEqual([
      { status_text: "progress [redacted] [redacted]" },
    ])
    const delivered = (yield* admissions(id)).map((r) => ({ ...r, payload: JSON.parse(r.payload) }))
    expect(delivered).toMatchObject([
      {
        kind: "message",
        wake: 1,
        payload: {
          role: "user",
          silent: true,
          content: "progress [redacted] [redacted]",
          subagent_id: ref,
          metadata: { subagent_id: ref },
        },
      },
    ])
    expect(yield* admissions(ref)).toStrictEqual([])
    yield* settled(id)
  }).pipe(Effect.provide(env.layer))
})

it.effect("C36: upward signals redact a separate writer's value absent from the target and its parent", () =>
  Effect.gen(function* () {
    const { id, ref } = yield* family
    const { id: leaf } = yield* seedChild(ref)
    const leafState = yield* stateAtRest(leaf)
    const target = yield* Effect.promise(() => leafState.getParentThread())
    expect.assert(target)
    const other = yield* stateAtRest(leaf)
    yield* Effect.promise(() => classify(other))
    const admissions = yield* recordAdmissions
    yield* Effect.promise(async () => {
      await target.setStatus(`label ${secret}`)
      await target.notifyParent(`notice ${secret}`)
    })
    const sql = yield* SqlClient
    expect(yield* sql`SELECT reference,status_text FROM subagents WHERE status_text IS NOT NULL`).toEqual([
      { reference: ref, status_text: "label [redacted]" },
    ])
    expect((yield* admissions(id)).map((r) => JSON.parse(r.payload))).toMatchObject([
      { content: "notice [redacted]", silent: true, subagent_id: ref },
    ])
    expect(yield* admissions(ref)).toStrictEqual([])
    yield* settled(id)
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("C25: notifyParent and setStatus on a relayed root are no-ops", () =>
  Effect.gen(function* () {
    const { id, ref, own } = yield* family
    const parent = yield* Effect.promise(() => own.getParentThread())
    expect.assert(parent)
    const admissions = yield* recordAdmissions
    const sql = yield* SqlClient
    yield* Effect.promise(async () => {
      await parent.notifyParent("update")
      await parent.setStatus("working")
    })
    expect(yield* admissions(id)).toStrictEqual([])
    expect(yield* admissions(ref)).toStrictEqual([])
    expect(yield* sql`SELECT reference,status_text FROM subagents`).toEqual([{ reference: ref, status_text: null }])
  }).pipe(Effect.provide(treeSetup().layer)),
)
