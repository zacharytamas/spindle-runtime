import { describe, expect, it } from "@effect/vitest"
import { defineAgent, definePrompt, defineTool } from "@standardagents/spec"
import { Cause, Effect, Exit, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { attempt, ok, project } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { SqliteLive } from "#platform"
import { layer as supervisorLayer } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { external } from "#runtime/store/model.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { childHandle, createChild, invoke, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { registryOf } from "#runtime/test/spindle-driver.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import {
  base64,
  bytesOf,
  opened,
  randomKey,
  raw,
  rawRows,
  referenceOpen,
  referenceSeal,
} from "#runtime/test/store/sealed-fixtures.ts"

const fixture = "synthetic-row-value"
const runtime = (db: string, key: string, setup: Setup) =>
  Layer.provideMerge(supervisorLayer(), opened(db, key)).pipe(
    Layer.provideMerge(registryOf(project(setup))),
    Layer.provideMerge(SqliteLive({ filename: db })),
  )
const decodeRows = (rows: Effect.Success<ReturnType<typeof rawRows>>, key: string) =>
  Effect.forEach(
    rows,
    (r) =>
      Effect.promise(async () => ({
        id: r.thread_id,
        name: r.name,
        type: r.type,
        transfer: r.transfer,
        value: await referenceOpen(key, r.thread_id, r.name, r.payload),
        nonce: base64(bytesOf(r.payload.slice(3)).slice(0, 12)),
      })),
    { concurrency: 1 },
  )
const readRaw = (db: string, key: string) => Effect.flatMap(raw(db, rawRows), (rows) => decodeRows(rows, key))

describe("specification:threads:274ed7a7", () => {
  it.effect("thread text and secret values reopen with their display types and authenticated bytes", () =>
    withDatabaseFile((db) => {
      const key = randomKey()
      const setup = { provider: new ScriptedProvider([]) }
      const value = "\uFEFFfixture\u0000雪"
      return Effect.gen(function* () {
        const id = yield* Effect.gen(function* () {
          const { id } = yield* createThread("assistant")
          const state = yield* stateAtRest(id)
          yield* Effect.promise(async () => {
            await state.setEnv("LABEL", value, { type: "text" })
            await state.setEnv("TOKEN", value)
          })
          return id
        }).pipe(Effect.provide(runtime(db, key, setup)))
        const rows = yield* ThreadStore.use((s) => s.listEnv(id)).pipe(Effect.provide(opened(db, key)))
        expect(rows).toStrictEqual([
          { name: "LABEL", type: "text", value, transfer: false, origin: id },
          { name: "TOKEN", type: "secret", value, transfer: false, origin: id },
        ])
        const stored = yield* readRaw(db, key)
        expect(stored).toMatchObject([
          { id, name: "LABEL", value },
          { id, name: "TOKEN", value },
        ])
        expect(new Set(stored.map((r) => r.nonce)).size).toBe(2)
      })
    }),
  )
})

describe("specification:tools:462ec47b", () => {
  it.effect("a tool's declared secret is readable in the tool and encrypted at rest", () =>
    withDatabaseFile((db) => {
      const key = randomKey()
      const seen: unknown[] = []
      const tool = defineTool({
        description: "Read a secret",
        variables: [{ name: "TOKEN", type: "secret", required: true, description: "Test credential" }],
        execute: async (s) => {
          seen.push(await s.env("TOKEN"), await s.envType("TOKEN"))
          return ok("read")
        },
      })
      const provider = new ScriptedProvider([{ toolCalls: [{ name: "probe", arguments: {} }] }, { text: "done" }])
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const state = yield* stateAtRest(id)
        yield* Effect.promise(() => state.setEnv("TOKEN", fixture, { type: "secret" }))
        yield* sendMessage(id, "use probe")
        expect(seen).toStrictEqual([fixture, "secret"])
        expect(yield* readRaw(db, key)).toMatchObject([{ id, name: "TOKEN", value: fixture, type: "secret" }])
      }).pipe(Effect.provide(runtime(db, key, { provider, tools: { probe: tool } })))
    }),
  )
})

describe("infrastructure:runtime:021cec7c", () => {
  it.effect("immediate scopedEnv transfers stay encrypted and runtime-only through the child's provider request", () =>
    withDatabaseFile((db) => {
      const key = randomKey()
      const provider = new ScriptedProvider([{ toolCalls: [{ name: "read", arguments: {} }] }, { text: "done" }])
      let seen: string | undefined
      const read = defineTool({
        description: "Read the transferred value",
        execute: async (s) => {
          seen = await s.env("TRANSFER")
          return ok(`child saw ${seen}`)
        },
      })
      const setup: Setup = {
        provider,
        tools: { read },
        agent: { env: { TRANSFER: fixture } },
        side: { subagents: [{ agent: "worker", immediate: { scopedEnv: ["TRANSFER"] } }] },
        agents: [
          defineAgent({ name: "worker", sideA: { prompt: "worker", stopOnResponse: true }, sideB: { human: true } }),
        ],
        prompts: [
          definePrompt({
            name: "worker",
            model: "scripted",
            prompt: "Use read.",
            toolDescription: "Worker",
            tools: ["read"],
          }),
        ],
      }
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const [child] = yield* SubagentStore.use((s) => s.list(id))
        expect.assert(child)
        yield* settled(child.reference)
        yield* sendMessage(child.reference, "read the transferred value")
        expect(seen).toBe(fixture)
        expect(provider.requests).toHaveLength(2)
        expect(JSON.stringify(provider.requests[1]?.messages)).toContain("child saw [redacted]")
        expect(JSON.stringify(provider.requests)).not.toContain(fixture)
        expect(yield* readRaw(db, key)).toMatchObject([
          { id: child.reference, name: "TRANSFER", transfer: 1, value: fixture },
        ])
      }).pipe(Effect.provide(runtime(db, key, setup)))
    }),
  )
})

describe("row-specific sealing", () => {
  it.effect("transfer, recursive setEnv and repeated identical writes each use a fresh nonce per row", () =>
    withDatabaseFile((db) => {
      const key = randomKey()
      return Effect.gen(function* () {
        const store = yield* ThreadStore
        const { id } = yield* store.createThread({ agentId: "parent" })
        const initial = yield* store.setEnv(id, "TOKEN", fixture, "text", external)
        const child = yield* SubagentStore.use((s) =>
          s.create(
            id,
            {
              relationship: "child",
              agentId: "child",
              description: "Child",
              side: "a",
              title: null,
              threadName: "child",
              creationArguments: {},
              blocking: 0,
              maxInstances: 2,
              parentCommunication: "implicit",
              firstMessage: { role: "user", content: "start" },
              transfers: [initial],
            },
            external,
          ),
        )
        const transferred = yield* raw(db, rawRows)
        expect(transferred).toHaveLength(2)
        expect(transferred).toContainEqual(
          expect.objectContaining({ thread_id: child.reference, transfer: 1, name: "TOKEN" }),
        )
        const grandchild = yield* store.createThread({ agentId: "grandchild", parentId: child.reference })
        const snapshots = [...transferred]
        for (const name of ["TOKEN", "ALIAS", "TOKEN"]) {
          yield* store.setEnv(id, name, fixture, "text", external, { declarers: [], problem: () => undefined })
          const written = (yield* raw(db, rawRows)).filter((r) => r.name === name)
          expect(written.map((r) => r.thread_id).toSorted()).toStrictEqual(
            [id, child.reference, grandchild.id].toSorted(),
          )
          snapshots.push(...written)
        }
        const decoded = yield* decodeRows(snapshots, key)
        expect(decoded.every((r) => r.value === fixture)).toBe(true)
        expect(new Set(decoded.map((r) => r.nonce)).size).toBe(11)
      }).pipe(Effect.provide(opened(db, key)))
    }),
  )
})

describe("relayed secret checks", () => {
  it.effect("a relayed write refuses plaintext classified from an independently sealed row", () =>
    withDatabaseFile((db) => {
      const key = randomKey()
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const ref = yield* createChild(id)
        yield* settled(ref)
        const root = yield* stateAtRest(id)
        const own = yield* stateAtRest(ref)
        const live = yield* Effect.promise(() => childHandle(root, ref))
        const store = yield* ThreadStore
        yield* store.setEnv(id, "TOKEN", "placeholder", "secret", external)
        const payload = yield* Effect.promise(() => referenceSeal(key, id, "TOKEN", fixture))
        const sql = yield* SqlClient
        yield* sql`UPDATE thread_env SET sealed=${payload} WHERE thread_id=${id} AND name='TOKEN'`
        expect(yield* Effect.promise(() => attempt(() => live.setValue("crossed", `prefix ${fixture}`)))).toBe(
          "SecretInValue",
        )
        expect(yield* Effect.promise(() => own.getValue("crossed"))).toBeNull()
      }).pipe(Effect.provide(runtime(db, key, treeSetup().setup)))
    }),
  )
})

// Audit fix round 1, finding 4: SQLite stores a lone surrogate as U+FFFD, so a row sealed under the JavaScript name would
// never open. The transfer refuses the name before any row is written, and the create rolls back.
describe("transferred names", () => {
  const lone = "LONE_\uD800_NAME"
  const worker = defineAgent({
    name: "worker",
    sideA: { prompt: "worker", stopOnResponse: true },
    sideB: { human: true },
  })
  const workerPrompt = definePrompt({ name: "worker", model: "scripted", prompt: "Work.", toolDescription: "Worker" })
  const setup = (relationship: Record<string, unknown>): Setup => ({
    provider: new ScriptedProvider([]),
    agent: { env: { [lone]: fixture } },
    side: { subagents: [{ agent: "worker", ...relationship }] },
    agents: [worker],
    prompts: [workerPrompt],
  })
  const tables = (db: string) =>
    raw(db, (sql) =>
      Effect.all(
        [sql`SELECT id FROM threads`, sql`SELECT reference FROM subagents`, sql`SELECT name FROM thread_env`],
        { concurrency: 1 },
      ),
    )

  it.effect("an immediate scopedEnv transfer of an agent default under a lone-surrogate name creates nothing", () =>
    withDatabaseFile((db) => {
      const key = randomKey()
      return Effect.gen(function* () {
        const created = yield* Effect.exit(createThread("assistant"))
        expect(Exit.isFailure(created), "thread creation with an unstorable transfer name").toBe(true)
        if (Exit.isFailure(created)) {
          expect(Cause.squash(created.cause)).toMatchObject({ _tag: "KeyNotWellFormed" })
        }
        expect(yield* tables(db)).toStrictEqual([[], [], []])
      }).pipe(Effect.provide(runtime(db, key, setup({ immediate: { scopedEnv: [lone] } }))))
    }),
  )

  it.effect("a create transferring an agent default under a lone-surrogate name refuses and rolls back", () =>
    withDatabaseFile((db) => {
      const key = randomKey()
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const result = yield* invoke(id, "subagent_create", { agent: "worker", name: "w1" })
        expect(result).toMatchObject({ status: "error", error: expect.stringMatching(/lone surrogate/u) })
        expect(yield* tables(db)).toEqual([[{ id }], [], []])
        expect(yield* ThreadStore.use((s) => s.listEnv(id))).toStrictEqual([])
      }).pipe(Effect.provide(runtime(db, key, setup({ scopedEnv: [lone] }))))
    }),
  )
})
