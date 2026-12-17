/* oxlint-disable vitest/max-expects -- Each test here asserts several facets of one run that a spec rule groups together. */
import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineModel, definePrompt, defineTool } from "@standardagents/spec"
import type { ToolResult } from "@standardagents/spec"
import { Context, Effect, Fiber, FileSystem, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { openFor, SqliteLive } from "#platform"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { keyed, processKey, sealRequestField } from "#runtime/store/sealed.ts"
import { sealedLayer } from "#runtime/store/sqlite.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { invoke } from "#runtime/test/execution/tree-fixtures.ts"
import { calls } from "#runtime/test/execution/upward-fixtures.ts"
import { appLayer, credential, json, missing, open } from "#runtime/test/server/app.ts"
import {
  children,
  conflict,
  dayMicros,
  invalidValues,
  payload,
  posted,
} from "#runtime/test/server/bootstrap-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import type { ExtendedSetup } from "#runtime/test/spindle-driver.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { suiteEnv } from "#runtime/test/store/env-rows.ts"
import { openSchema28 } from "#runtime/test/store/schema-28-fixture.ts"
import { bytesOf } from "#runtime/test/store/sealed-fixtures.ts"

const requests = SqlClient.use((sql) =>
  Effect.gen(function* () {
    if (!(yield* sql`SELECT name FROM sqlite_schema WHERE name='env_requests'`).length) {
      return []
    }
    return yield* sql<{
      id: string
      sealed_input: string
      sealed_validated: string
      created_at: number
      expires_at: number
      status: string
    }>`
    SELECT id,sealed_input,sealed_validated,created_at,expires_at,status FROM env_requests ORDER BY rowid`
  }),
)

const contentsOf = (row: { id: string; sealed_input: string; sealed_validated: string }) => {
  const openField = (field: "input" | "validated", envelope: string) =>
    JSON.parse(openFor(processKey, ["spindle/env-request-field/v1", row.id, field], envelope))
  return [openField("input", row.sealed_input), openField("validated", row.sealed_validated)]
}

const worker = defineAgent({ name: "worker", sideA: { prompt: "notes", stopOnResponse: true }, sideB: { human: true } })
const notes = definePrompt({
  name: "notes",
  prompt: "Handle the topic.",
  model: "notes",
  toolDescription: "Worker",
  requiredSchema: z.object({ topic: z.string().trim() }),
})
const relation = {
  agent: "worker",
  as: "work",
  parentCommunication: "explicit" as const,
  initUserMessageProperty: "topic",
  scopedEnv: ["BOOT_PIN", "REGION"],
}

// These are actual model-selected tool entries. Hold the parent's next provider turn open while the client answers.
const scenario = (entries: string[], changes: Partial<ExtendedSetup> = {}) => {
  const ready = gate()
  const release = gate()
  const results: ToolResult[] = []
  const tool = (name: string) =>
    defineTool({
      description: "Create a worker",
      uses: ["subagent_create"],
      execute: async (s) => {
        results.push(await s.invokeTool("subagent_create", { ...payload(`  ${name} topic  `), name }))
        return ok("checked")
      },
    })
  const provider = new ScriptedProvider([
    ...entries.map((name) => calls(name)),
    async () => {
      ready.release()
      await release.opened
      return { text: "finished" }
    },
  ])
  const layer = makeLayer({
    provider,
    tools: Object.fromEntries(entries.map((name) => [name, tool(name)])),
    prompt: { tools: entries.map((name) => ({ name, env: { REGION: `region-for-${name}` } })) },
    side: { subagents: [relation], stopOnResponse: true },
    agents: [worker],
    prompts: [notes],
    models: [
      defineModel({ name: "notes", model: "notes", provider: new ScriptedProvider([{ text: "finished" }]).factory }),
    ],
    ...changes,
  })
  const run = Effect.fn(function* (id: string) {
    const sending = yield* Effect.forkScoped(sendMessage(id, "start"))
    yield* Effect.addFinalizer(() => Effect.sync(release.release))
    yield* Effect.raceFirst(
      Effect.promise(() => ready.opened),
      Effect.flatMap(Fiber.join(sending), (run) =>
        Effect.die(new Error(`Parent stopped before the create: ${JSON.stringify(run.outcome)}`)),
      ),
    )
  })
  return { results, layer, run }
}

const requestId = (r: ToolResult | undefined, missing: string[]) => {
  expect(r).toMatchObject({ status: "error", error_code: "subagent_env_required" })
  expect(r?.error_data).toStrictEqual({ missing, requestId: expect.any(String) })
  const id = r?.error_data?.requestId
  expect.assert(typeof id === "string" && id.length > 0)
  return id
}

describe("bootstrap create", () => {
  for (const kind of ["invalid arguments", "missing attachment"] as const) {
    it.live(`rejects ${kind} before recording a variable request`, () =>
      Effect.gen(function* () {
        const app = yield* open({}, "bootstrap_parent")
        const args = kind === "invalid arguments" ? { topic: 12 } : { topic: "valid", files: ["/missing"] }
        const r = yield* invoke(app.id, "subagent_create", { ...payload(), arguments: args })
        expect(yield* requests).toStrictEqual([])
        expect(yield* children(app.id)).toStrictEqual([])
        if (kind === "invalid arguments") {
          expect(r).toMatchObject({
            status: "error",
            error_code: "subagent_arguments_required",
            error_data: { missing: [], invalid: ["topic"] },
          })
        } else {
          expect(r.error).toBe("Spindle copied none of the attachments, because /missing does not exist.")
        }
        expect(r.error_data ?? {}).not.toHaveProperty("requestId")
      }).pipe(Effect.provide(appLayer())),
    )
  }
})

describe("bootstrap attachments", () => {
  it.live("POST copies the file the caller named even when redaction changed the stored selector", () =>
    Effect.gen(function* () {
      const app = yield* open({}, "bootstrap_parent")
      const { headers } = yield* credential
      const folder = crypto.randomUUID()
      yield* ThreadStore.use((s) => s.setEnv(app.id, "FOLDER", folder, "secret", external))
      const parent = yield* stateAtRest(app.id)
      yield* Effect.promise(() => parent.writeFile(`/${folder}/agenda.txt`, "meeting agenda", "text/plain"))
      // What the redacted spelling of the selector names.
      yield* Effect.promise(() => parent.writeFile("/[redacted]/agenda.txt", "decoy", "text/plain"))
      const files = [`/${folder}/agenda.txt`]
      const r = yield* invoke(app.id, "subagent_create", { ...payload(), arguments: { topic: "t", files } })
      const id = requestId(r, ["BOOT_VALUE"])
      const [row] = yield* requests
      expect(row?.sealed_input).not.toContain(folder)
      const boot = yield* app.call(`variables/${id}`, posted(headers, { BOOT_VALUE: crypto.randomUUID() }))
      const [child] = yield* children(app.id)
      expect.assert(child, "the POST booted no child")
      expect([boot.status, yield* json(boot)]).toStrictEqual([201, { reference: child.id }])
      const target = yield* stateAtRest(child.id)
      const copies = yield* Effect.promise(() => target.readdirFile("/attachments"))
      const contents = yield* Effect.forEach(
        copies.entries,
        (entry) => Effect.promise(async () => new TextDecoder().decode(await target.readFile(entry.path))),
        { concurrency: 1 },
      )
      expect(contents).toStrictEqual(["meeting agenda"])
    }).pipe(Effect.provide(appLayer())),
  )

  it.live("ends a request of the previous format, whose input names files without the sealed selector", () =>
    Effect.gen(function* () {
      const app = yield* open({}, "bootstrap_parent")
      const { headers } = yield* credential
      const parent = yield* stateAtRest(app.id)
      yield* Effect.promise(() => parent.writeFile("/agenda.txt", "meeting agenda", "text/plain"))
      const files = ["/agenda.txt"]
      const id = requestId(
        yield* invoke(app.id, "subagent_create", { ...payload(), arguments: { topic: "t", files } }),
        ["BOOT_VALUE"],
      )
      // The previous build kept only the selector in the stored arguments.
      const input = JSON.stringify({ ...payload(), arguments: { topic: "t", files } })
      yield* SqlClient.use(
        (sql) =>
          sql`UPDATE env_requests SET sealed_input = ${sealRequestField(sql, id, "input", input)} WHERE id = ${id}`,
      )
      const boot = yield* app.call(`variables/${id}`, posted(headers, { BOOT_VALUE: crypto.randomUUID() }))
      expect([boot.status, yield* json(boot)]).toStrictEqual([409, conflict])
      expect(yield* children(app.id)).toStrictEqual([])
      expect(yield* requests).toMatchObject([{ id, status: "expired", sealed_input: "" }])
      const get = yield* app.call(`variables/${id}`, { headers })
      expect([get.status, yield* json(get)]).toStrictEqual([404, missing])
    }).pipe(Effect.provide(appLayer())),
  )
})

describe("bootstrap identity", () => {
  it.live("gives each entry its own request and boots only the selected entry with its original payload", () => {
    const s = scenario(["west", "east"])
    return Effect.gen(function* () {
      const app = yield* open()
      const { headers } = yield* credential
      yield* s.run(app.id)
      const west = requestId(s.results[0], ["BOOT_PIN"])
      const east = requestId(s.results[1], ["BOOT_PIN"])
      expect(west).not.toBe(east)
      expect(
        yield* SqlClient.use((sql) => sql`SELECT name FROM spindle_schema_migrations WHERE migration_id=23`),
      ).toEqual([{ name: "env_requests" }])
      const rows = yield* requests
      expect(rows.map((r) => [r.id, ...contentsOf(r), r.expires_at - r.created_at])).toStrictEqual(
        [
          [west, "west"],
          [east, "east"],
        ].map(([id, name]) => [id, { ...payload(`  ${name} topic  `), name }, { topic: `${name} topic` }, dayMicros]),
      )
      expect(yield* children(app.id)).toStrictEqual([])
      const entered = crypto.randomUUID()
      expect(yield* json(yield* app.call(`variables/${east}`, { headers }))).toStrictEqual({
        required: expect.arrayContaining(["BOOT_PIN", "REGION"]),
        missing: ["BOOT_PIN"],
      })
      const post = yield* app.call(`variables/${east}`, posted(headers, { BOOT_PIN: entered }))
      const [child] = yield* children(app.id)
      expect.assert(child)
      expect([post.status, yield* json(post)]).toStrictEqual([201, { reference: child.id }])
      const store = yield* ThreadStore
      expect(yield* store.getThread(child.id)).toMatchObject({
        agentId: "worker",
        creationArguments: { topic: "east topic" },
      })
      expect((yield* store.getEnv(child.id, "REGION"))?.value).toBe("region-for-east")
      expect((yield* store.getEnv(child.id, "BOOT_PIN"))?.value).toBe(entered)
      expect(yield* requests).toMatchObject([
        { id: west, status: "pending" },
        { id: east, status: "consumed", sealed_input: "", sealed_validated: "" },
      ])
      expect(yield* children(app.id)).toHaveLength(1)
    }).pipe(Effect.provide(s.layer))
  })
})

describe("bootstrap graph", () => {
  it.live("GET resolves a missing immediate-grandchild name at its own edge and POST transfers it there", () => {
    const mid = defineAgent({
      ...worker,
      sideA: { prompt: "notes", subagents: [{ agent: "leaf", immediate: { scopedEnv: ["DEEP", "LOCAL"] } }] },
    })
    const leaf = defineAgent({ name: "leaf", sideA: { prompt: "notes" }, sideB: { human: true } })
    const s = scenario(["launch"], {
      agent: { env: { DEEP: "root-only", LOCAL: "wrong-scope" } },
      side: { stopOnResponse: true, subagents: [{ ...relation, scopedEnv: ["REGION"] }] },
      agents: [mid, leaf],
      prompts: [definePrompt({ ...notes, env: { LOCAL: "middle-scope" } })],
    })
    return Effect.gen(function* () {
      const app = yield* open()
      const { headers } = yield* credential
      yield* s.run(app.id)
      const id = requestId(s.results[0], ["DEEP"])
      expect(yield* children(app.id)).toStrictEqual([])
      const get = yield* app.call(`variables/${id}`, { headers })
      const names = z
        .object({ required: z.array(z.string()), missing: z.array(z.string()) })
        .strict()
        .parse(yield* json(get))
      expect([get.status, names.required.toSorted(), names.missing]).toStrictEqual([
        200,
        ["DEEP", "LOCAL", "REGION"],
        ["DEEP"],
      ])
      const value = crypto.randomUUID()
      const boot = yield* app.call(`variables/${id}`, posted(headers, { DEEP: value }))
      const [middle] = yield* children(app.id)
      expect.assert(middle)
      const [grandchild] = yield* children(middle.id)
      expect.assert(grandchild)
      expect([boot.status, yield* json(boot)]).toStrictEqual([201, { reference: middle.id }])
      const store = yield* ThreadStore
      expect(yield* store.getEnv(middle.id, "DEEP")).toBeUndefined()
      expect((yield* store.getEnv(grandchild.id, "DEEP"))?.value).toBe(value)
      expect((yield* store.getEnv(grandchild.id, "LOCAL"))?.value).toBe("middle-scope")
    }).pipe(Effect.provide(s.layer))
  })
})

type ParentWrite = (parent: string) => Effect.Effect<unknown, unknown, ThreadStore>

// Two refused creates under one set of definitions, then a server on the same database with another set, after an
// optional write to the parent. Request a is read before it is posted, and request b is posted first.
const restarted = (
  before: Partial<ExtendedSetup>,
  after: Partial<ExtendedSetup>,
  missing: string[],
  writes: { readonly first?: ParentWrite; readonly later?: ParentWrite } = {},
) =>
  withDatabaseFile((db) => {
    const layerOf = (changes: Partial<ExtendedSetup>) =>
      makeLayer(
        {
          provider: new ScriptedProvider([]),
          agents: [worker],
          prompts: [notes],
          side: { subagents: [relation] },
          ...changes,
        },
        { filename: db },
      )
    const refuse = Effect.gen(function* () {
      const app = yield* open()
      yield* writes.first?.(app.id) ?? Effect.void
      const create = Effect.map(invoke(app.id, "subagent_create", payload()), (r) => requestId(r, missing))
      return { parent: app.id, a: yield* create, b: yield* create }
    })
    return Effect.gen(function* () {
      const { parent, a, b } = yield* Effect.provide(refuse, layerOf(before))
      return yield* Effect.gen(function* () {
        yield* writes.later?.(parent) ?? Effect.void
        const app = yield* open()
        const { headers } = yield* credential
        const answer = (r: Response) => Effect.map(json(r), (value) => [r.status, value])
        const get = (id: string) => Effect.flatMap(app.send(`${parent}/variables/${id}`, { headers }), answer)
        const values = Object.fromEntries(missing.map((name) => [name, crypto.randomUUID()]))
        const post = (id: string) =>
          Effect.flatMap(app.send(`${parent}/variables/${id}`, posted(headers, values)), answer)
        const replies = [yield* get(a), yield* post(a), yield* post(b), yield* get(b)]
        const rows = yield* requests
        return { replies, statuses: rows.map((row) => row.status), children: yield* children(parent) }
      }).pipe(Effect.provide(layerOf(after)))
    })
  })

const unbound = {
  replies: [
    [404, missing],
    [409, conflict],
    [409, conflict],
    [404, missing],
  ],
  statuses: ["expired", "expired"],
  children: [],
}

describe("bootstrap binding", () => {
  const one = { side: { subagents: [{ ...relation, scopedEnv: ["BOOT_PIN"] }] } }

  it.live("boots a recorded request after a restart with the same definitions", () =>
    Effect.gen(function* () {
      const seen = yield* restarted(one, one, ["BOOT_PIN"])
      expect(seen.replies.map(([status]) => status)).toStrictEqual([200, 201, 201, 404])
      expect(seen.statuses).toStrictEqual(["consumed", "consumed"])
    }),
  )

  it.live("ends a request whose relationship requires another name after a restart", () =>
    Effect.gen(function* () {
      const more = { side: { subagents: [{ ...relation, scopedEnv: ["BOOT_PIN", "LOCALE"] }] } }
      expect(yield* restarted(one, more, ["BOOT_PIN"])).toStrictEqual(unbound)
    }),
  )

  it.live("ends a request whose immediate descendant changed target with the same names after a restart", () =>
    Effect.gen(function* () {
      const leaves = ["leaf_a", "leaf_b"].map((name) =>
        defineAgent({ name, sideA: { prompt: "notes" }, sideB: { human: true } }),
      )
      const graph = (leaf: string): Partial<ExtendedSetup> => ({
        agents: [
          defineAgent({
            ...worker,
            sideA: { prompt: "notes", subagents: [{ agent: leaf, as: "deep", immediate: { scopedEnv: ["DEEP"] } }] },
          }),
          ...leaves,
        ],
        side: { subagents: [{ ...relation, scopedEnv: [] }] },
      })
      expect(yield* restarted(graph("leaf_a"), graph("leaf_b"), ["DEEP"])).toStrictEqual(unbound)
    }),
  )

  it.live("ends a request whose relationship was switched off", () =>
    Effect.gen(function* () {
      const optional = { side: { subagents: [{ ...relation, scopedEnv: ["BOOT_PIN"], optional: "WORK_ON" }] } }
      const flag = (value: string) => (parent: string) =>
        ThreadStore.use((s) => s.setEnv(parent, "WORK_ON", value, "text", external))
      const writes = { first: flag("true"), later: flag("false") }
      expect(yield* restarted(optional, optional, ["BOOT_PIN"], writes)).toStrictEqual(unbound)
    }),
  )
})

describe("bootstrap activation", () => {
  const leaf = defineAgent({ name: "leaf", sideA: { prompt: "notes" }, sideB: { human: true } })
  const deep = { agent: "leaf", as: "deep", optional: "ENABLE_LEAF", immediate: { scopedEnv: ["LEAF_KEY"] } }
  const layer = makeLayer({
    provider: new ScriptedProvider([]),
    agents: [defineAgent({ ...worker, sideA: { prompt: "notes", subagents: [deep] } }), leaf],
    prompts: [notes],
    side: { subagents: [{ ...relation, scopedEnv: ["ENABLE_LEAF"] }] },
  })

  it.live("an answer that switches on an immediate child asks for its names and keeps the request pending", () =>
    Effect.gen(function* () {
      const app = yield* open()
      const { headers } = yield* credential
      const answer = (r: Response) => Effect.map(json(r), (value) => [r.status, value])
      const create = Effect.map(invoke(app.id, "subagent_create", payload()), (r) => requestId(r, ["ENABLE_LEAF"]))
      const path = `variables/${yield* create}`
      expect(yield* answer(yield* app.call(path, { headers }))).toStrictEqual([
        200,
        { required: ["ENABLE_LEAF"], missing: ["ENABLE_LEAF"] },
      ])
      const enabled = yield* app.call(path, posted(headers, { ENABLE_LEAF: "yes" }))
      expect(yield* answer(enabled)).toStrictEqual([400, { error: { ...invalidValues.error, missing: ["LEAF_KEY"] } }])
      expect([(yield* requests).map((row) => row.status), yield* children(app.id)]).toStrictEqual([["pending"], []])
      const key = crypto.randomUUID()
      const boot = yield* app.call(path, posted(headers, { ENABLE_LEAF: "yes", LEAF_KEY: key }))
      const [middle] = yield* children(app.id)
      expect.assert(middle, "the complete answer booted no child")
      expect(yield* answer(boot)).toStrictEqual([201, { reference: middle.id }])
      const [grandchild] = yield* children(middle.id)
      expect.assert(grandchild, "the answer did not switch the immediate child on")
      const store = yield* ThreadStore
      expect([
        (yield* store.getEnv(middle.id, "LEAF_KEY"))?.value,
        (yield* store.getEnv(grandchild.id, "LEAF_KEY"))?.value,
      ]).toStrictEqual([undefined, key])
      // The answer that leaves the child off boots at once.
      const off = yield* app.call(`variables/${yield* create}`, posted(headers, { ENABLE_LEAF: "no" }))
      expect([off.status, (yield* requests).map((row) => row.status)]).toStrictEqual([201, ["consumed", "consumed"]])
    }).pipe(Effect.provide(layer)),
  )
})

describe("bootstrap refusal fence", () => {
  it.live("a parent terminated while its child arguments are being validated leaves no request", () => {
    const entered = gate()
    const release = gate()
    const validating = definePrompt({
      ...notes,
      requiredSchema: z.object({ topic: z.string() }).refine(async () => {
        entered.release()
        await release.opened
        return true
      }),
    })
    const setup = makeLayer({
      provider: new ScriptedProvider([]),
      agents: [worker],
      prompts: [validating],
      side: { subagents: [relation] },
    })
    return Effect.gen(function* () {
      const app = yield* open()
      const call = yield* Effect.forkScoped(invoke(app.id, "subagent_create", payload()))
      yield* Effect.addFinalizer(() => Effect.sync(release.release))
      const first = yield* Effect.raceFirst(
        Effect.as(
          Effect.promise(() => entered.opened),
          "validation",
        ),
        Effect.as(Fiber.await(call), "refusal"),
      )
      expect(first, "the missing variables must not bypass child validation").toBe("validation")
      yield* RunStore.use((s) => s.terminate(app.id, external))
      release.release()
      yield* Fiber.await(call)
      expect(yield* requests).toStrictEqual([])
      expect(yield* children(app.id)).toStrictEqual([])
    }).pipe(Effect.provide(setup))
  })
})

describe("bootstrap refusal redaction", () => {
  it.live(
    "stores the name and every input field redacted with the create's full set and clears them at the end",
    () => {
      const entered = gate()
      const release = gate()
      const validating = definePrompt({
        ...notes,
        requiredSchema: z.object({ topic: z.string() }).refine(async () => {
          entered.release()
          await release.opened
          return true
        }),
      })
      const setup = makeLayer({
        provider: new ScriptedProvider([]),
        agents: [worker],
        prompts: [validating],
        side: { subagents: [relation] },
      })
      return Effect.gen(function* () {
        const app = yield* open()
        const threads = yield* ThreadStore
        const early = crypto.randomUUID()
        const late = crypto.randomUUID()
        yield* threads.setEnv(app.id, "EARLY", early, "secret", external)
        const args = { topic: "plain", note: `note ${late}`, [late]: "key" }
        const call = yield* Effect.forkScoped(
          invoke(app.id, "subagent_create", { agent: "work", name: `name ${early}`, arguments: args }),
        )
        yield* Effect.addFinalizer(() => Effect.sync(release.release))
        yield* Effect.promise(() => entered.opened)
        // Classified while the schema runs, so only the create's transaction knows it. The schema drops the field.
        yield* threads.setEnv(app.id, "LATE", late, "secret", external)
        release.release()
        const id = requestId(yield* Fiber.join(call), ["BOOT_PIN", "REGION"])
        const [row] = yield* requests
        expect.assert(row)
        expect(contentsOf(row)).toStrictEqual([
          {
            agent: "work",
            name: "name [redacted]",
            arguments: { topic: "plain", note: "note [redacted]", "[redacted]": "key" },
          },
          { topic: "plain" },
        ])
        yield* RunStore.use((s) => s.terminate(app.id, external))
        expect(yield* requests).toMatchObject([{ id, status: "expired", sealed_input: "", sealed_validated: "" }])
      }).pipe(Effect.provide(setup))
    },
  )
})

// Every byte of the database file and its WAL, as text.
const fileText = (db: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    let found = ""
    for (const file of [db, `${db}-wal`]) {
      if (yield* fs.exists(file)) {
        found += new TextDecoder().decode(yield* fs.readFile(file))
      }
    }
    return found
  })

const legacyRequests = (db: string, key: Uint8Array, marker: string) =>
  Effect.gen(function* () {
    const sql = keyed(yield* SqlClient, key)
    yield* openSchema28
    yield* sql`UPDATE binding SET scrubbed = 1`
    yield* sql`INSERT INTO threads(id, agent_id, arguments, created_at) VALUES ('parent', 'assistant', '{}', 0)`
    const scope = JSON.stringify({
      handoff: null,
      prompt: null,
      tool: null,
      edges: [{ path: ["work"], side: "a", target: "worker", names: ["BOOT_PIN"] }],
    })
    for (const [id, status] of [
      ["first", "pending"],
      ["last", "pending"],
      ["ended", "expired"],
    ] as const) {
      yield* sql`INSERT INTO env_requests
        (id, parent_id, owner_agent, side, relationship, target, scope_json, input_json, validated_json, status, created_at, expires_at)
        VALUES (${id}, 'parent', 'assistant', 'a', 'work', 'worker', ${scope}, ${JSON.stringify(payload(`  ${marker}  `))},
          ${JSON.stringify({ topic: `${id} ${marker}` })}, ${status}, 1, 9000000000000000)`
    }
    expect(yield* fileText(db), "legacy input on disk").toContain(marker)

    // Hold a snapshot through the migration commit so the checkpoint cannot truncate the old frames.
    yield* sql`BEGIN`
    yield* sql`SELECT id FROM env_requests`
    const refused = yield* Effect.flip(
      Effect.scoped(
        Effect.gen(function* () {
          const peer = yield* Layer.build(Layer.fresh(SqliteLive({ filename: db, disableWAL: true })))
          yield* Context.get(peer, SqlClient)`PRAGMA busy_timeout = 100`
          yield* Layer.build(sealedLayer(key)).pipe(Effect.provideContext(peer))
        }),
      ),
    )
    yield* sql`COMMIT`
    expect(refused).toMatchObject({ _tag: "ScrubUnfinished" })
    expect(yield* sql`SELECT scrubbed FROM binding`).toEqual([{ scrubbed: 0 }])
    expect(yield* requests).toMatchObject([
      { id: "first", sealed_input: expect.stringMatching(/^v1\./u), sealed_validated: expect.stringMatching(/^v1\./u) },
      { id: "last", sealed_input: expect.stringMatching(/^v1\./u), sealed_validated: expect.stringMatching(/^v1\./u) },
      { id: "ended", sealed_input: "", sealed_validated: "" },
    ])
    expect(yield* Effect.flip(sql`UPDATE env_requests SET input_json = '{}' WHERE id = 'first'`)).toMatchObject({
      _tag: "SqlError",
    })
  })

describe("bootstrap upgrade", () => {
  it.live("resumes an interrupted scrub before serving a pending request with its original validated arguments", () =>
    withDatabaseFile((db) =>
      Effect.gen(function* () {
        const marker = crypto.randomUUID()
        yield* legacyRequests(db, bytesOf(suiteEnv.SPINDLE_ENCRYPTION_KEY), marker).pipe(
          Effect.provide(SqliteLive({ filename: db })),
        )
        const layer = makeLayer(
          {
            provider: new ScriptedProvider([]),
            agents: [worker],
            prompts: [notes],
            side: { subagents: [{ ...relation, scopedEnv: ["BOOT_PIN"] }] },
          },
          { filename: db },
        )
        yield* Effect.gen(function* () {
          expect(yield* SqlClient.use((sql) => sql`SELECT scrubbed FROM binding`)).toEqual([{ scrubbed: 1 }])
          expect(yield* fileText(db), "after reopening").not.toContain(marker)
          const app = yield* open()
          const { headers } = yield* credential
          const path = "parent/variables/last"
          const get = yield* app.send(path, { headers })
          expect([get.status, yield* json(get)]).toStrictEqual([200, { required: ["BOOT_PIN"], missing: ["BOOT_PIN"] }])
          const post = yield* app.send(path, posted(headers, { BOOT_PIN: marker }))
          const [child] = yield* children("parent")
          expect.assert(child)
          expect([post.status, yield* json(post)]).toStrictEqual([201, { reference: child.id }])
          const store = yield* ThreadStore
          expect((yield* store.getThread(child.id)).creationArguments).toStrictEqual({ topic: "last [redacted]" })
          expect((yield* store.getEnv(child.id, "BOOT_PIN"))?.value).toBe(marker)
          yield* (yield* ThreadSupervisor).awaitQuiet("parent")
          expect(yield* fileText(db), "after boot").not.toContain(marker)
        }).pipe(Effect.provide(layer))
      }),
    ),
  )
})

describe("bootstrap confidentiality", () => {
  it.live("never promotes a posted value into a display field and leaves none in the database or WAL", () =>
    withDatabaseFile((db) => {
      const leaf = defineAgent({ name: "leaf", sideA: { prompt: "notes" }, sideB: { human: true } })
      const immediate = { nameEnv: "PIN", descriptionEnv: "TOKEN", scopedEnv: ["PIN", "TOKEN"] }
      const mid = defineAgent({ ...worker, sideA: { prompt: "notes", subagents: [{ agent: "leaf", immediate }] } })
      const model = defineModel({ name: "notes", model: "notes", provider: new ScriptedProvider([]).factory })
      const layer = makeLayer(
        {
          provider: new ScriptedProvider([]),
          agents: [mid, leaf],
          prompts: [notes],
          models: [model],
          side: { subagents: [{ ...relation, scopedEnv: ["PIN", "TOKEN"] }] },
        },
        { filename: db },
      )
      return Effect.gen(function* () {
        const app = yield* open()
        const { headers } = yield* credential
        const sql = yield* SqlClient
        const create = Effect.map(invoke(app.id, "subagent_create", payload()), (r) => requestId(r, ["PIN", "TOKEN"]))
        const pin = "4821"
        const token = crypto.randomUUID()
        const boot = yield* app.call(`variables/${yield* create}`, posted(headers, { PIN: pin, TOKEN: token }))
        const [middle] = yield* children(app.id)
        expect.assert(middle, "the POST booted no child")
        expect(boot.status).toBe(201)
        const [grandchild] = yield* children(middle.id)
        expect.assert(grandchild)
        expect((yield* ThreadStore.use((s) => s.getEnv(grandchild.id, "PIN")))?.value).toBe(pin)
        expect(yield* sql`SELECT thread_name, description FROM subagents WHERE reference = ${grandchild.id}`).toEqual([
          { thread_name: "leaf", description: "" },
        ])
        expect(yield* fileText(db)).not.toContain(token)
        // A refused POST seals its values in a transaction that rolls back, and expiry ends the request.
        const ended = yield* create
        const late = crypto.randomUUID()
        const refused = yield* app.call(`variables/${ended}`, posted(headers, { PIN: late, TOKEN: late, EXTRA: late }))
        expect(refused.status).toBe(400)
        yield* sql`UPDATE env_requests SET expires_at = 0 WHERE id = ${ended}`
        yield* SubagentStore.use((s) => s.expireRequests())
        expect(yield* sql`SELECT status FROM env_requests WHERE id = ${ended}`).toEqual([{ status: "expired" }])
        const after = yield* fileText(db)
        expect([after.includes(token), after.includes(late)]).toStrictEqual([false, false])
      }).pipe(Effect.provide(layer))
    }),
  )
})

const SHORT_TOKEN = /(?<![\p{L}\p{N}_])us(?![\p{L}\p{N}_])/u

describe("bootstrap deeper values", () => {
  // M7-3b fix round 1, finding 2: a posted value is redacted by its name, so a short one is redacted from the direct
  // child too. Only the long one is distinctive enough to search the whole file for.
  for (const short of [false, true]) {
    it.live(
      `redacts a deeper edge's posted value from the direct child's rows and transfers it at that edge alone${short ? ", for a short value" : ""}`,
      () =>
        withDatabaseFile((db) => {
          const leaf = defineAgent({ name: "leaf", sideA: { prompt: "notes" }, sideB: { human: true } })
          const deep = { agent: "leaf", as: "deep", immediate: { scopedEnv: ["DEEP"] } }
          const layer = makeLayer(
            {
              provider: new ScriptedProvider([]),
              agents: [defineAgent({ ...worker, sideA: { prompt: "notes", subagents: [deep] } }), leaf],
              prompts: [notes],
              side: { subagents: [{ ...relation, scopedEnv: [] }] },
            },
            { filename: db },
          )
          return Effect.gen(function* () {
            const app = yield* open()
            const { headers } = yield* credential
            const sql = yield* SqlClient
            const value = short ? "us" : crypto.randomUUID()
            // The create quotes a value that becomes a credential only when the POST supplies it for the deeper edge.
            // Force dirty pages to spill if a dry run ever writes the proposed child under a savepoint again.
            yield* sql`PRAGMA cache_size = 2`
            const padding = short ? "" : "x".repeat(32_768)
            const r = yield* invoke(app.id, "subagent_create", {
              ...payload(`use ${value}${padding}`),
              name: `named ${value}`,
            })
            const id = requestId(r, ["DEEP"])
            if (!short) {
              expect(yield* fileText(db), "pending request on disk").not.toContain(value)
              expect((yield* app.call(`variables/${id}`, { headers })).status).toBe(200)
              const rejected = yield* app.call(`variables/${id}`, posted(headers, { DEEP: "other", EXTRA: "x" }))
              expect(rejected.status).toBe(400)
              expect(yield* fileText(db), "after GET and rejected POST").not.toContain(value)
            }
            const boot = yield* app.call(`variables/${id}`, posted(headers, { DEEP: value }))
            const [middle] = yield* children(app.id)
            expect.assert(middle, "the POST booted no child")
            expect(boot.status).toBe(201)
            const [grandchild] = yield* children(middle.id)
            expect.assert(grandchild, "the POST booted no immediate child")
            const env = (id: string) =>
              Effect.map(
                ThreadStore.use((s) => s.getEnv(id, "DEEP")),
                (row) => row?.value,
              )
            expect([yield* env(middle.id), yield* env(grandchild.id)]).toStrictEqual([undefined, value])
            const rows = yield* sql<{
              text: string
            }>`SELECT thread_name AS text FROM subagents WHERE reference = ${middle.id}
          UNION ALL SELECT creation_arguments FROM threads WHERE id = ${middle.id}
          UNION ALL SELECT payload FROM queue WHERE thread_id = ${middle.id}
          UNION ALL SELECT content FROM messages WHERE thread_id = ${middle.id} AND role = 'user'`
            expect(rows.slice(0, 2).map((row) => row.text)).toStrictEqual([
              "named [redacted]",
              JSON.stringify({ topic: `use [redacted]${padding}` }),
            ])
            expect(rows.map((row) => row.text).join("\n")).toContain("use [redacted]")
            expect(JSON.stringify(rows)).not.toMatch(short ? SHORT_TOKEN : value)
            yield* (yield* ThreadSupervisor).awaitQuiet(app.id)
            if (short) {
              return
            }
            expect(yield* fileText(db), "consumed request on disk").not.toContain(value)
          }).pipe(Effect.provide(layer))
        }),
    )
  }
})

describe("temporary bootstrap endpoint", () => {
  it.live("the refusal ID opens GET under the runtime prefix until a successful POST consumes it", () => {
    const s = scenario(["launch"])
    return Effect.gen(function* () {
      const app = yield* open({ prefix: "/runtime/v1" })
      const { headers } = yield* credential
      yield* s.run(app.id)
      const id = requestId(s.results[0], ["BOOT_PIN"])
      const path = `variables/${id}`
      const get = yield* app.call(path, { headers })
      const fields = z
        .object({ required: z.array(z.string()), missing: z.array(z.string()) })
        .strict()
        .parse(yield* json(get))
      expect([get.status, fields.required.toSorted(), fields.missing]).toStrictEqual([
        200,
        ["BOOT_PIN", "REGION"],
        ["BOOT_PIN"],
      ])
      const data = posted(headers, { BOOT_PIN: crypto.randomUUID() })
      const accepted = yield* app.call(path, data)
      const [child] = yield* children(app.id)
      expect.assert(child)
      expect([accepted.status, yield* json(accepted)]).toStrictEqual([201, { reference: child.id }])
      const after = yield* app.call(path, { headers })
      const replay = yield* app.call(path, data)
      expect([after.status, yield* json(after), replay.status, yield* json(replay)]).toStrictEqual([
        404,
        missing,
        409,
        conflict,
      ])
      expect(yield* children(app.id)).toStrictEqual([child])
    }).pipe(Effect.provide(s.layer))
  })
})
