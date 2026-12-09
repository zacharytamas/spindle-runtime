import { expect, it } from "@effect/vitest"
import { definePrompt } from "@standardagents/spec"
import type { VariableDefinition } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { attempt } from "#conformance/scenarios/harness.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import {
  classify,
  family,
  holdingConnection,
  secret,
  withExpiredChild,
} from "#runtime/test/execution/relayed-write-fixtures.ts"
import { settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"
import { plainSelect } from "#runtime/test/store/env-rows.ts"

const declaring = (prompt: string, variable: VariableDefinition) => {
  const { setup } = treeSetup()
  return makeLayer({
    ...setup,
    prompts: (setup.prompts ?? []).map((p) => (p.name === prompt ? definePrompt({ ...p, variables: [variable] }) : p)),
  })
}
const scoped = (prompt: string, key: string) =>
  declaring(prompt, { name: key, type: "text", required: false, scoped: true, description: key })

it.effect("C22: setEnv walks the child's live descendants and prunes scoped and terminated branches", () =>
  Effect.gen(function* () {
    const { ref, live } = yield* family
    const threads = yield* ThreadStore
    const node = (parentId: string, agentId = "asker") => threads.createThread({ agentId, parentId })
    const branch = yield* node(ref)
    const leaf = yield* node(branch.id)
    const boundary = yield* node(ref, "notes")
    yield* node(boundary.id)
    const dead = yield* node(ref)
    yield* node(dead.id)
    const sql = yield* SqlClient
    yield* sql`UPDATE threads SET terminated_at=1 WHERE id=${dead.id}`
    yield* Effect.promise(() => live.setEnv("COLOR", "blue", { type: "text" }))
    const rows = yield* plainSelect(sql, ["thread_id", "value", "type"], (r) => r.name === "COLOR")
    expect(rows).toStrictEqual(
      [ref, branch.id, leaf.id].toSorted().map((thread_id) => ({ thread_id, value: "blue", type: "text" })),
    )
  }).pipe(Effect.provide(scoped("notes", "COLOR"))),
)

it.effect("C22: setEnv refuses classified text with an explicit or inherited stored type", () =>
  Effect.gen(function* () {
    const { ref, root, live, own } = yield* family
    yield* Effect.promise(async () => {
      await own.setEnv("EXISTING", "old", { type: "text" })
      await classify(root)
    })
    const results = yield* Effect.promise(async () => [
      await attempt(() => live.setEnv("EXPLICIT", secret, { type: "text" })),
      await attempt(() => live.setEnv("EXISTING", secret)),
      await attempt(() => live.setEnv("ALLOWED", "public", { type: "text" })),
    ])
    expect(results).toStrictEqual(["SecretInValue", "SecretInValue", "done"])
    expect(yield* Effect.promise(async () => [await own.env("EXISTING"), await own.env("ALLOWED")])).toStrictEqual([
      "old",
      "public",
    ])
    const sql = yield* SqlClient
    expect(yield* plainSelect(sql, ["value"], (r) => r.thread_id === ref && r.name === "EXPLICIT")).toStrictEqual([])
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("C22: a secret setEnv writes the child and teaches the writer's live set", () =>
  Effect.gen(function* () {
    const { root, id, own, live } = yield* family
    yield* Effect.promise(async () => {
      await classify(root)
      await live.setEnv("KNOWN", secret, { type: "secret" })
      await own.setEnv("NEW", "previous-value", { type: "secret" })
      await live.setEnv("NEW", "fresh-child-secret")
      // The writer never reads NEW back, and its own rows do not contain it.
      await root.queueMessage({ role: "user", content: "echo fresh-child-secret" })
    })
    yield* settled(id)
    expect(
      yield* Effect.promise(async () => [
        await own.env("KNOWN"),
        await own.envType("KNOWN"),
        await own.env("NEW"),
        await own.envType("NEW"),
      ]),
    ).toStrictEqual([secret, "secret", "fresh-child-secret", "secret"])
    expect((yield* storedMessages(id)).messages.map((m) => m.content)).toContain("echo [redacted]")
    const sql = yield* SqlClient
    expect(yield* plainSelect(sql, ["value"], (r) => r.thread_id === id && r.name === "NEW")).toStrictEqual([])
  }).pipe(Effect.provide(treeSetup().layer)),
)

// Fix round 2, R6 (Codex r4805014144): a text row whose name only the target declares secret is classified once it is
// stored, so its value joins the writer's live set as rule C18 learns a target secret, and the writer's output redacts it.
it.effect("C18: a relayed setEnv of a name only the target declares secret teaches the writer's live set", () =>
  Effect.gen(function* () {
    const { root, id, own, live } = yield* family
    yield* Effect.promise(async () => {
      await live.setEnv("TARGET_ONLY", "fresh-target-text", { type: "text" })
      await root.queueMessage({ role: "user", content: "echo fresh-target-text" })
    })
    yield* settled(id)
    expect(yield* Effect.promise(() => own.envType("TARGET_ONLY"))).toBe("secret")
    expect((yield* storedMessages(id)).messages.map((m) => m.content)).toContain("echo [redacted]")
  }).pipe(
    Effect.provide(
      declaring("asker", { name: "TARGET_ONLY", type: "secret", required: false, description: "TARGET_ONLY" }),
    ),
  ),
)

it.effect("C36: setEnv refuses classified names for both text and secret rows", () =>
  Effect.gen(function* () {
    const { root, live } = yield* family
    yield* Effect.promise(() => classify(root))
    const sql = yield* SqlClient
    const rows = () => plainSelect(sql, ["thread_id", "name", "type", "value"])
    const before = yield* rows()
    const refused = yield* Effect.promise(async () => [
      await attempt(() => live.setEnv(`name-${secret}`, "public", { type: "text" })),
      await attempt(() => live.setEnv(`name-${secret}`, "other", { type: "secret" })),
    ])
    expect(yield* rows()).toStrictEqual(before)
    const safe = yield* Effect.promise(() => attempt(() => live.setEnv("NORMAL", "value", { type: "text" })))
    expect([...refused, safe]).toStrictEqual(["SecretInValue", "SecretInValue", "done"])
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("C36: setEnv checks a second writer's new classification before storing text", () =>
  Effect.gen(function* () {
    const { ref, id, live } = yield* family
    const other = yield* stateAtRest(id)
    yield* Effect.promise(() => classify(other))
    const sql = yield* SqlClient
    expect(yield* sql`SELECT name FROM thread_env WHERE thread_id=${ref} AND name='WRITER_TOKEN'`).toStrictEqual([])
    const result = yield* Effect.promise(async () => [
      await attempt(() => live.setEnv("REFUSED", secret, { type: "text" })),
      await attempt(() => live.setEnv("ALLOWED", "plain", { type: "text" })),
    ])
    expect(result).toStrictEqual(["SecretInValue", "done"])
    expect(yield* plainSelect(sql, ["name", "value"], (r) => r.thread_id === ref)).toStrictEqual([
      { name: "ALLOWED", value: "plain" },
    ])
  }).pipe(Effect.provide(scoped("asker", "WRITER_TOKEN"))),
)

it.effect("C22: an expired setEnv changes neither the child nor its descendants", () => {
  const env = withExpiredChild()
  return Effect.gen(function* () {
    const { ref, live, expired } = yield* env.handles
    const leaf = yield* ThreadStore.use((s) => s.createThread({ parentId: ref, agentId: "notes" }))
    const answers = yield* Effect.promise(async () => [
      await attempt(() => live.setEnv("COLOR", "blue", { type: "text" })),
      await attempt(() => expired.setEnv("COLOR", "red", { type: "text" })),
    ])
    expect(answers).toStrictEqual(["done", "HandleExpired"])
    const sql = yield* SqlClient
    expect(yield* plainSelect(sql, ["thread_id", "value"], (r) => r.name === "COLOR")).toStrictEqual(
      [ref, leaf.id].toSorted().map((thread_id) => ({ thread_id, value: "blue" })),
    )
  }).pipe(Effect.provide(env.layer))
})

it.effect("C14: an expired setEnv rejects before reading its options", () => {
  const env = withExpiredChild()
  return Effect.gen(function* () {
    const { live, expired, ref } = yield* env.handles
    let reads = 0
    const options = {
      get type(): "text" {
        reads += 1
        return "text"
      },
    }
    const late = yield* Effect.promise(() => attempt(() => expired.setEnv("LATE", "public", options)))
    expect(reads).toBe(0)
    const active = yield* Effect.promise(() => attempt(() => live.setEnv("LIVE", "public", options)))
    expect([late, active, reads]).toStrictEqual(["HandleExpired", "done", 1])
    const sql = yield* SqlClient
    expect(yield* sql`SELECT name FROM thread_env WHERE thread_id=${ref}`).toEqual([{ name: "LIVE" }])
  }).pipe(Effect.provide(env.layer))
})

it.effect("C36: setEnv takes the requested storage type before waiting for the gate", () =>
  Effect.gen(function* () {
    const { root, live, own, ref } = yield* family
    yield* Effect.promise(() => classify(root))
    const { kept, refused } = yield* holdingConnection(
      Effect.sync(() => {
        const options: { type: "text" | "secret" } = { type: "secret" }
        const kept = attempt(() => live.setEnv("SAFE", secret, options))
        options.type = "text"
        const refused = attempt(() => live.setEnv("REFUSED", secret, options))
        options.type = "secret"
        return { kept, refused }
      }),
    )
    expect(yield* Effect.promise(() => Promise.all([kept, refused]))).toStrictEqual(["done", "SecretInValue"])
    expect(yield* Effect.promise(async () => [await own.env("SAFE"), await own.envType("SAFE")])).toStrictEqual([
      secret,
      "secret",
    ])
    const sql = yield* SqlClient
    expect(yield* sql`SELECT name FROM thread_env WHERE thread_id=${ref} AND name='REFUSED'`).toStrictEqual([])
  }).pipe(Effect.provide(treeSetup().layer)),
)

// Fix round 1, R2: the full set is read before the write changes a row it depends on.
it.effect("C36: setEnv checks the full set before it replaces the only secret row of a value", () =>
  Effect.gen(function* () {
    const { ref, live, own } = yield* family
    yield* Effect.promise(() => own.setEnv("CHILD_TOKEN", "child-only-secret", { type: "secret" }))
    const outcomes = yield* Effect.promise(async () => [
      await attempt(() => live.setEnv("CHILD_TOKEN", "child-only-secret", { type: "text" })),
      await attempt(() => live.setEnv("CHILD_TOKEN", "public-value", { type: "text" })),
    ])
    expect(outcomes).toStrictEqual(["SecretInValue", "done"])
    const sql = yield* SqlClient
    expect(
      yield* plainSelect(sql, ["value", "type"], (r) => r.thread_id === ref && r.name === "CHILD_TOKEN"),
    ).toStrictEqual([{ value: "public-value", type: "text" }])
  }).pipe(Effect.provide(treeSetup().layer)),
)

// Fix round 1, R3: a text value is checked in the form the store keeps, with U+FFFD in place of each lone surrogate.
it.effect("C36: setEnv checks a text value in the form the store keeps", () =>
  Effect.gen(function* () {
    const { ref, root, live } = yield* family
    yield* Effect.promise(() => classify(root, "env-secret-�-4410"))
    const outcomes = yield* Effect.promise(async () => [
      await attempt(() => live.setEnv("REPLACED", "env-secret-\uD800-4410", { type: "text" })),
      await attempt(() => live.setEnv("PUBLIC", "public-\uD800", { type: "text" })),
    ])
    expect(outcomes).toStrictEqual(["SecretInValue", "done"])
    const sql = yield* SqlClient
    expect(
      yield* plainSelect(sql, ["name", "value"], (r) => r.thread_id === ref && r.name !== "WRITER_TOKEN"),
    ).toStrictEqual([{ name: "PUBLIC", value: "public-�" }])
  }).pipe(Effect.provide(treeSetup().layer)),
)
