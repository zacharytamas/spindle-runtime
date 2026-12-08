import { expect, it } from "@effect/vitest"
import { definePrompt } from "@standardagents/spec"
import type { AttachmentRef } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { attempt } from "#conformance/scenarios/harness.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import {
  classify,
  family,
  holdingConnection,
  recordAdmissions,
  secret,
} from "#runtime/test/execution/relayed-write-fixtures.ts"
import { childHandle, seedChild, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { sealedFor } from "#runtime/test/store/env-rows.ts"

// A child classifies after lookup. setEnv cannot propagate up to the target or mutate the independently built writer.
const upward = Effect.gen(function* () {
  const tree = yield* family
  const parent = yield* Effect.promise(() => tree.own.getParentThread())
  expect.assert(parent)
  const writer = yield* stateAtRest(tree.ref)
  yield* Effect.promise(() => classify(writer))
  return { ...tree, parent, writer }
})

it.effect("C36: queueMessage redacts new writer and target classifications in the committed payload", () =>
  Effect.gen(function* () {
    const { id, ref, live, own } = yield* family
    const otherWriter = yield* stateAtRest(id)
    const targetOnly = "target-only-5914"
    yield* Effect.promise(async () => {
      await classify(otherWriter)
      await own.setEnv("CHILD_TOKEN", targetOnly, { type: "secret" })
    })
    const admissions = yield* recordAdmissions
    yield* Effect.promise(() =>
      live.queueMessage({
        role: "user",
        content: `notice ${secret} and ${targetOnly}`,
        metadata: { control: "plain", extra: [secret, targetOnly] },
      }),
    )
    const entries = (yield* admissions(ref)).map((r) => JSON.parse(r.payload))
    expect(entries).toMatchObject([
      {
        content: "notice [redacted] and [redacted]",
        metadata: { control: "plain", extra: ["[redacted]", "[redacted]"], forwarded_from: id },
      },
    ])
    yield* settled(ref)
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("C36: queueTool refuses newly classified arguments and tool names before admission", () =>
  Effect.gen(function* () {
    const { id, parent, writer } = yield* upward
    const admissions = yield* recordAdmissions
    const accepted = yield* Effect.promise(() => attempt(() => parent.queueTool("subagents", {})))
    yield* settled(id)
    const rejectedArgs = yield* Effect.promise(() => attempt(() => parent.queueTool("subagents", { note: secret })))
    yield* settled(id)
    yield* Effect.promise(() => writer.setEnv("TOOL_NAME", "subagents", { type: "secret" }))
    const [rejectedName, missingName] = yield* Effect.promise(async () => [
      await attempt(() => parent.queueTool("subagents", {})),
      await attempt(() => parent.queueTool("subagents_not_registered", {})),
    ])
    yield* settled(id)
    expect([accepted, rejectedArgs, rejectedName, missingName]).toStrictEqual([
      "done",
      "SecretInArguments",
      "SecretInValue",
      "SecretInValue",
    ])
    expect((yield* admissions(id)).filter((r) => r.kind === "tool")).toHaveLength(1)
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("C36: setValue refuses newly classified values and keys without changing stored data", () =>
  Effect.gen(function* () {
    const { parent, root } = yield* upward
    const results = yield* Effect.promise(async () => [
      await attempt(() => parent.setValue("answer", { note: "plain" })),
      await attempt(() => parent.setValue("answer", { note: secret })),
      await attempt(() => parent.setValue(`key-${secret}`, true)),
    ])
    expect(results).toStrictEqual(["done", "SecretInValue", "SecretInValue"])
    expect(
      yield* Effect.promise(async () => [await root.getValue("answer"), await root.getValue(`key-${secret}`)]),
    ).toStrictEqual([{ note: "plain" }, null])
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("C36: queueMessage and setValue take mutable arguments before the gate", () =>
  Effect.gen(function* () {
    const { live, ref, own } = yield* family
    const admissions = yield* recordAdmissions
    const { queued, stored } = yield* holdingConnection(
      Effect.sync(() => {
        const input = { role: "user" as const, content: "first", metadata: { note: "original" } }
        const value = { list: ["first"] }
        const queued = attempt(() => live.queueMessage(input))
        const stored = attempt(() => live.setValue("copy", value))
        input.content = "later"
        input.metadata.note = "reused"
        value.list[0] = "later"
        return { queued, stored }
      }),
    )
    expect(yield* Effect.promise(() => Promise.all([queued, stored]))).toStrictEqual(["done", "done"])
    expect({
      admitted: (yield* admissions(ref)).map((r) => JSON.parse(r.payload)),
      stored: yield* Effect.promise(() => own.getValue("copy")),
    }).toMatchObject({
      admitted: [{ content: "first", metadata: { note: "original" } }],
      stored: { list: ["first"] },
    })
    yield* settled(ref)
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("C36: setValue includes late classifications on an intermediate link and the target", () => {
  const { setup } = treeSetup()
  const prompts = (setup.prompts ?? []).map((p) =>
    p.name === "asker"
      ? definePrompt({
          ...p,
          variables: [
            { name: "LINK_TOKEN", type: "text", required: false, scoped: true, description: "Keep this row local" },
            { name: "TARGET_TOKEN", type: "text", required: false, scoped: true, description: "Keep this row local" },
          ],
        })
      : p,
  )
  return Effect.gen(function* () {
    const { ref, id, own, root } = yield* family
    const leaf = yield* seedChild(ref)
    const writer = yield* stateAtRest(leaf.id)
    const top = yield* Effect.promise(async () => {
      const mid = await writer.getParentThread()
      expect.assert(mid)
      const top = await mid.getParentThread()
      expect.assert(top)
      return top
    })
    yield* Effect.promise(async () => {
      await own.setEnv("LINK_TOKEN", secret, { type: "secret" })
      await root.setEnv("TARGET_TOKEN", "root-only-value", { type: "secret" })
    })
    const sql = yield* SqlClient
    expect(yield* sql`SELECT thread_id,name FROM thread_env ORDER BY name`).toEqual([
      { thread_id: ref, name: "LINK_TOKEN" },
      { thread_id: id, name: "TARGET_TOKEN" },
    ])
    const outcomes = yield* Effect.promise(async () => [
      await attempt(() => top.setValue("safe", "public")),
      await attempt(() => top.setValue("from-link", secret)),
      await attempt(() => top.setValue("from-target", "root-only-value")),
    ])
    expect(outcomes).toStrictEqual(["done", "SecretInValue", "SecretInValue"])
    expect(yield* sql`SELECT key FROM kv WHERE thread_id=${id}`).toEqual([{ key: "safe" }])
  }).pipe(Effect.provide(makeLayer({ ...setup, prompts })))
})

// Fix round 1, R1: each thread of a crossing is classified with the names its own definitions declare secret.
const askerDeclares = (name: string) => {
  const { setup } = treeSetup()
  const variables = [{ name, type: "secret", required: false, scoped: true, description: name }] as const
  return makeLayer({
    ...setup,
    prompts: (setup.prompts ?? []).map((p) =>
      p.name === "asker" ? definePrompt({ ...p, variables: [...variables] }) : p,
    ),
  })
}

it.effect("C36: a name only the writer declares leaves the target's public text row usable", () =>
  Effect.gen(function* () {
    const { root, own } = yield* family
    const parent = yield* Effect.promise(() => own.getParentThread())
    expect.assert(parent)
    const outcome = yield* Effect.promise(async () => {
      await root.setEnv("WORKSPACE_LABEL", "public-quarterly-plan", { type: "text" })
      return [
        await root.envType("WORKSPACE_LABEL"),
        await attempt(() => parent.setValue("title", "public-quarterly-plan")),
      ]
    })
    expect(outcome).toStrictEqual(["text", "done"])
    expect(yield* Effect.promise(() => root.getValue("title"))).toBe("public-quarterly-plan")
  }).pipe(Effect.provide(askerDeclares("WORKSPACE_LABEL"))),
)

it.effect("C36: a name only the target declares classifies its text row after a second handle changes it", () =>
  Effect.gen(function* () {
    const { root, ref, own } = yield* family
    const outcome = yield* Effect.promise(async () => {
      await own.setEnv("TARGET_LABEL", "first-target-label", { type: "text" })
      const handle = await childHandle(root, ref)
      await own.setEnv("TARGET_LABEL", "changed-target-label", { type: "text" })
      return [
        await own.envType("TARGET_LABEL"),
        await attempt(() => handle.setValue("copy", "changed-target-label")),
        await attempt(() => handle.setValue("copy", "public")),
      ]
    })
    expect(outcome).toStrictEqual(["secret", "SecretInValue", "done"])
    expect(yield* Effect.promise(() => own.getValue("copy"))).toBe("public")
  }).pipe(Effect.provide(askerDeclares("TARGET_LABEL"))),
)

// Fix round 1, R2: another writer classifies the tool name after the call's own check. The admission's transaction checks
// the name again, as given and as resolved, before it admits anything.
it.effect("C36: queueTool checks its tool name again in the admission's transaction", () => {
  let afterCheck: Effect.Effect<unknown, SqlError> = Effect.void
  const late = Effect.updateService(RunStore, (store) => ({
    ...store,
    refuseHeld: (origin: WriteOrigin, ...data: readonly unknown[]) =>
      Effect.tap(store.refuseHeld(origin, ...data), () => afterCheck),
  }))
  return Effect.gen(function* () {
    const { id, ref, own } = yield* family
    const parent = yield* Effect.promise(() => own.getParentThread())
    expect.assert(parent)
    const admissions = yield* recordAdmissions
    const accepted = yield* Effect.promise(() => attempt(() => parent.queueTool("subagents", {})))
    yield* settled(id)
    const sql = yield* SqlClient
    const sealed = yield* sealedFor(sql, ref, "TOOL_NAME", "subagents")
    afterCheck = sql`INSERT INTO thread_env (thread_id, name, sealed, type) VALUES (${ref}, 'TOOL_NAME', ${sealed}, 'secret')`
    const refused = yield* Effect.promise(() => attempt(() => parent.queueTool("subagents", {})))
    yield* settled(id)
    expect([accepted, refused]).toStrictEqual(["done", "SecretInValue"])
    expect((yield* admissions(id)).filter((r) => r.kind === "tool")).toHaveLength(1)
  }).pipe(late, Effect.provide(treeSetup().layer))
})

// Fix round 1, R2: a relayed queueMessage's attachment selectors are identifiers in the writer's tree. One that holds a
// value of the full set is refused before anything is resolved or copied.
it.effect("C36: queueMessage refuses a classified attachment selector before it copies anything", () =>
  Effect.gen(function* () {
    const { ref, root, live } = yield* family
    const privatePath = `/notes/${secret}.txt`
    yield* Effect.promise(async () => {
      await root.writeFile(privatePath, "private", "text/plain")
      await root.writeFile("/notes/public.txt", "public", "text/plain")
      await classify(root)
    })
    const files = SqlClient.use((sql) => sql`SELECT thread_id,path FROM files ORDER BY thread_id,path`)
    const before = yield* files
    const admissions = yield* recordAdmissions
    // A path crosses as a string (rule 50), which the package's type does not name.
    const send = (content: string, item: unknown) =>
      attempt(() => live.queueMessage({ role: "user", content, attachments: [item as AttachmentRef] }))
    const byRef = { type: "file", id: "any", path: privatePath, name: "notes.txt", mimeType: "text/plain", size: 7 }
    const refused = yield* Effect.promise(async () => [await send("path", privatePath), await send("ref", byRef)])
    expect(yield* files).toStrictEqual(before)
    const accepted = yield* Effect.promise(() => send("public", "/notes/public.txt"))
    expect([...refused, accepted]).toStrictEqual(["SecretInValue", "SecretInValue", "done"])
    expect((yield* admissions(ref)).map((r) => JSON.parse(r.payload).content)).toStrictEqual(["public"])
    yield* settled(ref)
  }).pipe(Effect.provide(treeSetup().layer)),
)
