import { expect, it } from "@effect/vitest"
import { defineAgent, defineTool } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { attempt, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedDecisionProvider } from "#conformance/ScriptedDecisionProvider.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { onlineRedactor, screenFor } from "#runtime/execution/chunk-redactor.ts"
import type { ScreenServices } from "#runtime/execution/chunk-redactor.ts"
import { learnRow, newSecrets } from "#runtime/execution/env.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { external, loneSurrogate } from "#runtime/store/model.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { answer, optionsFor } from "#runtime/test/execution/decide-fixtures.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { pack } from "#runtime/test/execution/skill-fixtures.ts"
import { childHandle, results, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { calls } from "#runtime/test/execution/upward-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { sealedFor, suiteEnv } from "#runtime/test/store/env-rows.ts"
import { referenceOpenClassified } from "#runtime/test/store/sealed-fixtures.ts"

const worker = defineAgent({
  name: "worker",
  sideA: { prompt: "assistant", stopOnResponse: true },
  sideB: { human: true },
})
const transferSetup = (env: Record<string, string>) => ({
  agent: { env },
  side: { subagents: [{ agent: "worker", immediate: true, scopedEnv: Object.keys(env) }] },
  agents: [worker],
})
const createFamily = Effect.gen(function* () {
  const { id } = yield* createThread("assistant")
  yield* ThreadSupervisor.use((s) => s.awaitQuiet(id))
  const [child] = (yield* stateAtRest(id)).children
  expect.assert(child)
  return { id, child: child.reference }
})

const sealTransfer = (filename: string, name: string, value: string) =>
  Effect.gen(function* () {
    const family = yield* createFamily
    const state = yield* stateAtRest(family.child)
    expect(yield* Effect.promise(() => state.env(name))).toBe(value)
    yield* Effect.promise(() => state.queueMessage({ role: "user", content: "learn" }))
    yield* ThreadSupervisor.use((s) => s.awaitQuiet(family.id))
    const sql = yield* SqlClient
    const [row] = yield* sql<{ classified: string | null }>`SELECT classified FROM threads WHERE id=${family.id}`
    const sealed = row?.classified
    expect.assert(sealed)
    const plaintext = yield* Effect.promise(() =>
      referenceOpenClassified(suiteEnv.SPINDLE_ENCRYPTION_KEY, family.id, sealed),
    )
    // The reopened runtime can now recover the pair only from the tree's sealed classifications.
    yield* sql`DELETE FROM thread_env WHERE thread_id=${family.child} AND name=${name}`
    return { ...family, classification: JSON.parse(plaintext) as unknown }
  }).pipe(
    Effect.provide(
      makeLayer(
        {
          ...transferSetup({ [name]: value }),
          provider: new ScriptedProvider([{ text: "ready" }]),
        },
        { filename },
      ),
    ),
  )

for (const [name, value, token] of [
  ["REGION", "us", "[redacted]"],
  ["CODE", "1", "1"],
  ["FLAG", "x", "x"],
  ["KEY", "sk1", "[redacted]"],
] as const) {
  it.effect(`reopening the child's sealed classifications screens ${name}=${value} in tool output and requests`, () =>
    withDatabaseFile((filename) => {
      const echo = defineTool({
        description: "Return the earlier observation",
        execute: async () => ({ ...ok(value), error_data: { nested: [value] } }),
      })
      const read = new ScriptedProvider([calls("echo"), { text: "done" }])
      return Effect.gen(function* () {
        const { id, child, classification } = yield* sealTransfer(filename, name, value)
        expect.soft(classification).toMatchObject({ v: 2, transfers: expect.arrayContaining([[name, value]]) })
        yield* Effect.gen(function* () {
          yield* sendMessage(child, `report ${name}=${value} and token ${value}.`)
          const stored = yield* results(child)
          expect(stored).toHaveLength(1)
          expect(read.requests).toHaveLength(2)
          expect
            .soft(stored[0])
            .toMatchObject({ content: "[redacted]", metadata: { error_data: { nested: ["[redacted]"] } } })
          expect.soft(read.requests[0]?.messages).toContainEqual(
            expect.objectContaining({
              role: "user",
              content: `report ${name}=[redacted] and token ${token}.`,
            }),
          )
          expect
            .soft(read.requests[1]?.messages)
            .toContainEqual(expect.objectContaining({ role: "tool", content: "[redacted]" }))
          const parent = yield* stateAtRest(id)
          const handle = yield* Effect.promise(() => childHandle(parent, child))
          const returned = yield* Effect.promise(() => handle.invokeTool("echo", {}))
          expect
            .soft(returned)
            .toMatchObject({ status: "success", result: "[redacted]", error_data: { nested: ["[redacted]"] } })
        }).pipe(Effect.provide(makeLayer({ agents: [worker], provider: read, tools: { echo } }, { filename })))
      })
    }),
  )
}

it.effect("redacts short name assignments and token mentions while preserving surrounding prose", () => {
  const provider = new ScriptedProvider([{ text: "done" }])
  return Effect.gen(function* () {
    const { child } = yield* createFamily
    yield* sendMessage(child, "x=1 box=1 CODE=1 CODE=100 because focus user us.")
    expect(provider.requests[0]?.messages).toContainEqual(
      expect.objectContaining({
        role: "user",
        content: "x=[redacted] box=1 CODE=[redacted] CODE=100 because focus user [redacted].",
      }),
    )
  }).pipe(Effect.provide(makeLayer({ ...transferSetup({ x: "1", CODE: "1", REGION: "us" }), provider })))
})

it.effect("a second transferred name for a known value refreshes an already used chunk screen", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const live = newSecrets()
    const row = { value: "1", type: "text", transfer: true, origin: id } as const
    learnRow(live, { ...row, name: "FIRST" })
    const screen = screenFor(id, live.values, yield* Effect.context<ScreenServices>())
    const message = Effect.gen(function* () {
      const stream = onlineRedactor(screen)
      return (yield* stream.push("FIRST=1 SECOND=1.")) + (yield* stream.flush)
    })
    const before = yield* message
    learnRow(live, { ...row, name: "SECOND" })
    expect([before, yield* message]).toEqual(["FIRST=[redacted] SECOND=1.", "FIRST=[redacted] SECOND=[redacted]."])
  }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }))),
)

it.effect("text the short stage holds is screened again when a long secret is classified before it leaves", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const live = newSecrets()
    learnRow(live, { name: "API_TOKEN_NAME", value: "us", type: "text", transfer: true, origin: id })
    const stream = onlineRedactor(screenFor(id, live.values, yield* Effect.context<ScreenServices>()))
    const pushed = yield* stream.push("abcdefgh")
    learnRow(live, { name: "TOKEN", value: "abcdefgh", type: "secret", transfer: false, origin: id })
    expect(pushed + (yield* stream.flush)).toBe("[redacted]")
    // A later delta releases part of what the short stage held. The rest of the value must not leave apart from it.
    const fresh = newSecrets()
    learnRow(fresh, { name: "API_TOKEN_NAME", value: "us", type: "text", transfer: true, origin: id })
    const split = onlineRedactor(screenFor(id, fresh.values, yield* Effect.context<ScreenServices>()))
    const parts = [yield* split.push("abcdefgh")]
    learnRow(fresh, { name: "TOKEN", value: "abcdefgh", type: "secret", transfer: false, origin: id })
    parts.push(yield* split.push("xxxxxxxxxx"), yield* split.flush)
    expect(parts.join("")).toBe("[redacted]xxxxxxxxxx")
  }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }))),
)

for (const [prefix, value, expected] of [
  ["us. ", "us", "[redacted]. "],
  ["CODE=1. ", "1", "CODE=[redacted]. "],
] as const) {
  it.effect(`screens a buffered ${JSON.stringify(prefix)} with the transfer learned just before flush`, () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const live = newSecrets()
      const transfer = { origin: id, type: "text", transfer: true } as const
      learnRow(live, { ...transfer, name: "API_TOKEN_NAME", value: "zz" })
      const stream = onlineRedactor(screenFor(id, live.values, yield* Effect.context<ScreenServices>()))
      expect(yield* stream.push(prefix)).toBe("")
      const long = `${prefix}${"x".repeat(33)}Z`
      learnRow(live, { name: "TOKEN", value: long, type: "secret", transfer: false, origin: id })
      const tail = "x".repeat(20)
      expect(yield* stream.push(tail)).toBe("")
      learnRow(live, { ...transfer, name: "CODE", value })
      const batch = redactor(live.values)(prefix + tail)
      expect(batch).toBe(expected + tail)
      expect(yield* stream.flush).toBe(batch)
    }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }))),
  )
}

it.effect("streams mixed matches incrementally across astral boundaries and long assignment whitespace", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const live = newSecrets()
    const transfer = { origin: id, type: "text", transfer: true } as const
    learnRow(live, { ...transfer, name: "REGION", value: "us" })
    learnRow(live, { ...transfer, name: "CODE", value: "1" })
    learnRow(live, { ...transfer, name: "TOKEN", value: "long-secret" })
    const screen = screenFor(id, live.values, yield* Effect.context<ScreenServices>())
    const gap = " ".repeat(1024)
    const input = `𐐀us us𐐀 focus us. long-secret CODE${gap}=${gap}"1" and 1.`
    const batch = redactor(live.values)(input)
    expect(batch).toBe(`𐐀us us𐐀 focus [redacted]. [redacted] CODE${gap}=${gap}"[redacted]" and 1.`)
    for (const width of [1, 7, 31, input.length]) {
      const stream = onlineRedactor(screen)
      const parts: string[] = []
      for (let at = 0; at < input.length; at += width) {
        parts.push(yield* stream.push(input.slice(at, at + width)))
      }
      const released = parts.join("")
      expect(released).toContain("[redacted] CODE")
      expect(parts.filter((part) => loneSurrogate.test(part))).toEqual([])
      expect(released + (yield* stream.flush)).toBe(batch)
    }
  }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }))),
)

it.effect("a status transaction keeps the transfer name when it replaces a lone surrogate", () =>
  Effect.gen(function* () {
    const { id, child } = yield* createFamily
    // Sealing a row already replaces lone surrogates. Supply the original spelling through the live
    // classification and leave a different transfer under the same name in the database.
    const live = newSecrets()
    learnRow(live, { name: "CODE", value: "\uD800", type: "text", transfer: true, origin: id })
    learnRow(live, { name: "ZONE", value: "a\uD800", type: "text", transfer: true, origin: id })
    learnRow(live, { name: "OTHER", value: "b\uD800", type: "secret", transfer: false, origin: child })
    const status = "CODE=\uD800 and \uD800. CODE=\\ud800 CODE=2 region a\uD800 OTHER=b\uD800"
    yield* (yield* SubagentStore).setStatusText(child, status, external, live)
    const sql = yield* SqlClient
    expect(yield* sql`SELECT status_text FROM subagents WHERE reference=${child}`).toEqual([
      { status_text: "CODE=[redacted] and \uFFFD. CODE=[redacted] CODE=[redacted] region [redacted] OTHER=b\uFFFD" },
    ])
  }).pipe(Effect.provide(makeLayer({ ...transferSetup({ CODE: "2" }), provider: new ScriptedProvider([]) }))),
)

it.effect("only the designated child name and description show their short transferred values", () => {
  const provider = new ScriptedProvider([{ text: "done" }])
  return Effect.gen(function* () {
    const { child } = yield* createFamily
    const sql = yield* SqlClient
    const rows = yield* sql`SELECT thread_name, description, title FROM subagents WHERE reference=${child}`
    yield* sendMessage(child, "report us and sk1.")
    expect.soft(rows).toEqual([{ thread_name: "us", description: "sk1", title: "worker [redacted] [redacted]" }])
    expect.soft(provider.requests[0]?.messages).toContainEqual(
      expect.objectContaining({
        role: "user",
        content: "report [redacted] and [redacted].",
      }),
    )
  }).pipe(
    Effect.provide(
      makeLayer({
        agent: { env: { LABEL: "us", ABOUT: "sk1" } },
        provider,
        agents: [{ ...worker, title: "worker us sk1" }],
        side: {
          subagents: [
            {
              agent: "worker",
              scopedEnv: ["LABEL", "ABOUT"],
              immediate: { nameEnv: "LABEL", descriptionEnv: "ABOUT" },
            },
          ],
        },
      }),
    ),
  )
})

// M7-3b fix round 1, finding 7: a root's own row was never transferred, so its short value keeps the eight-code-point
// floor in an immediate child's fields.
it.effect("an immediate child's title keeps a root's own short secret that no scopedEnv transfers", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant", { env: { REGION: "us" } })
    const sql = yield* SqlClient
    expect
      .soft(yield* sql`SELECT name, transfer FROM thread_env WHERE thread_id=${id}`)
      .toEqual([{ name: "REGION", transfer: 0 }])
    expect(
      yield* sql`SELECT s.title FROM subagents s JOIN threads t ON t.id = s.reference WHERE t.parent_id=${id}`,
    ).toEqual([{ title: "Worker us" }])
  }).pipe(
    Effect.provide(
      makeLayer({
        provider: new ScriptedProvider([]),
        agents: [{ ...worker, title: "Worker us" }],
        side: { subagents: [{ agent: "worker", immediate: true, scopedEnv: [] }] },
      }),
    ),
  ),
)

// The designated field's own redaction set also takes a root row of another name as the root holds it, untransferred.
it.effect("a designated child name shows a transferred short value that a root's own row of another name shares", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant", { env: { REGION: "us", LABEL: "us" } })
    const sql = yield* SqlClient
    const rows = sql`SELECT s.thread_name FROM subagents s JOIN threads t ON t.id = s.reference WHERE t.parent_id=${id}`
    expect(yield* rows).toEqual([{ thread_name: "us" }])
  }).pipe(
    Effect.provide(
      makeLayer({
        provider: new ScriptedProvider([]),
        agents: [worker],
        side: { subagents: [{ agent: "worker", scopedEnv: ["LABEL"], immediate: { nameEnv: "LABEL" } }] },
      }),
    ),
  ),
)

for (const field of ["path", "content"] as const) {
  it.effect(`a short transfer in a skill file's ${field} refuses installation with SecretInValue`, () =>
    Effect.gen(function* () {
      const { child } = yield* createFamily
      const { skills } = yield* stateAtRest(child)
      const file = { path: "region.txt", content: "notes", [field]: "region-us.txt" }
      const status = yield* Effect.promise(() => attempt(() => skills.install([...pack("guide"), file])))
      expect.soft(status).toBe("SecretInValue")
      expect.soft(yield* Effect.promise(() => skills.get("guide"))).toBeNull()
    }).pipe(Effect.provide(makeLayer({ ...transferSetup({ REGION: "us" }), provider: new ScriptedProvider([]) }))),
  )
}

// M7-3b fix round 1, finding 1: a relayed install screens with what the transaction classifies, names included, so a
// short row transferred after the handle opened still refuses.
it.effect("a relayed install refuses a short value its target received after the handle opened", () =>
  Effect.gen(function* () {
    const { ref, live } = yield* family
    const sql = yield* SqlClient
    const sealed = yield* sealedFor(sql, ref, "REGION", "us")
    yield* sql`INSERT INTO thread_env(thread_id,name,sealed,type,transfer) VALUES(${ref},'REGION',${sealed},'text',1)`
    const file = { path: "region-us.txt", content: "notes" }
    const status = yield* Effect.promise(() => attempt(() => live.skills.install([...pack("guide"), file])))
    expect.soft(status).toBe("SecretInValue")
    expect.soft(yield* sql`SELECT name FROM skills`).toEqual([])
  }).pipe(Effect.provide(treeSetup().layer)),
)

// M7-3b fix round 1, finding 4: a decision receipt is screened with rule 19 too, so a short transferred token refuses it.
it.effect("a decision receipt that mentions a short transferred value is refused", () =>
  Effect.gen(function* () {
    const { child } = yield* createFamily
    const state = yield* stateAtRest(child)
    const provider = new ScriptedDecisionProvider([{ ...answer(), metadata: { note: "processed in us." } }])
    const outcome = yield* Effect.promise(() => attempt(() => state.decide(optionsFor(provider.factory))))
    expect(outcome).toBe("SecretInValue")
    expect(provider.requests).toHaveLength(1)
  }).pipe(Effect.provide(makeLayer({ ...transferSetup({ REGION: "us" }), provider: new ScriptedProvider([]) }))),
)
