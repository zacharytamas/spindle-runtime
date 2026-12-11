import { expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineHook, defineModel, definePrompt, defineTool } from "@standardagents/spec"
import type { PromptDefinition, ToolResult } from "@standardagents/spec"
import { Effect, FileSystem, Result } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import * as Statement from "effect/sql/Statement"
import { z } from "zod"
import { ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { PlatformLive } from "#platform"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { fixture } from "#runtime/test/cli/chat-process.ts"
import { query, setupWithPrefix, spindle } from "#runtime/test/cli/processes.ts"
import { createCall, invoke, results, seedChild, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { calls, delivery, upwardSetup, verifyDelivery } from "#runtime/test/execution/upward-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import type { ExtendedSetup } from "#runtime/test/spindle-driver.ts"
import { storeAt, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { plainSelect, plainSelectAt, sealedFor } from "#runtime/test/store/env-rows.ts"

// Eight code points, exactly at the substring redaction floor.
const token = "vault031"
const textVariable = (name: string, scoped = false) => ({
  name,
  type: "text" as const,
  required: false,
  description: name,
  scoped,
})
const plain = (name: string, prompt = "assistant") =>
  defineAgent({ name, sideA: { prompt, stopOnResponse: true }, sideB: { human: true } })
const prompt = (name: string, options: Partial<PromptDefinition> = {}) =>
  definePrompt({ name, model: "scripted", prompt: "Answer.", toolDescription: name, ...options })

// Seed the durable input independently of the writer that these disclosure and propagation tests exercise.
const seedMarkColumn = SqlClient.use((sql) =>
  Effect.gen(function* () {
    const columns = yield* sql<{ name: string }>`PRAGMA table_info(thread_env)`
    if (!columns.some((c) => c.name === "transfer")) {
      yield* sql`ALTER TABLE thread_env ADD COLUMN transfer INTEGER NOT NULL DEFAULT 0 CHECK (transfer IN (0,1))`
    }
  }),
)
const seedValue = (id: string, name: string, value: string, mark = 1, type = "text") =>
  SqlClient.use((sql) =>
    Effect.flatMap(
      sealedFor(sql, id, name, value),
      (sealed) =>
        sql`INSERT OR REPLACE INTO thread_env(thread_id,name,sealed,type,transfer) VALUES(${id},${name},${sealed},${type},${mark})`,
    ),
  )
const scoped = {
  agent: "notes",
  as: "notebook",
  scopedEnv: ["WORK_ID"],
  initUserMessageProperty: "topic",
  initAgentNameProperty: "label",
}
const storedRows = (db: string, id: string) =>
  plainSelectAt(db, ["name", "value", "type", "transfer"], (r) => r.thread_id === id)

it.effect("a manual create transfers the winning values and display types without copying unrelated parent data", () =>
  withDatabaseFile((filename) => {
    const provider = new ScriptedProvider([calls("launch"), { text: "done" }])
    const names = ["ROW", "AGENT", "ENTRY", "PROMPT", "INSTANCE"]
    let created: ToolResult | undefined
    const launch = defineTool({
      description: "Create from the current tool environment",
      uses: ["subagent_create"],
      execute: async (s) => {
        created = await s.invokeTool("subagent_create", { agent: "notebook", name: "book" })
        return ok("called")
      },
    })
    const defaults = (source: string, keys: string[]) =>
      Object.fromEntries(keys.map((key) => [key, `${source}-${key}`]))
    const setup: ExtendedSetup = {
      provider,
      tools: { launch },
      agent: { env: defaults("agent", names.slice(0, 2)) },
      side: { stopOnResponse: true, subagents: [{ ...scoped, scopedEnv: names }] },
      prompt: {
        variables: names.map((name) => textVariable(name)),
        env: defaults("prompt", names.slice(0, 4)),
        tools: [{ name: "launch", env: defaults("entry", names.slice(0, 3)) }],
      },
      agents: [plain("notes", "worker")],
      prompts: [prompt("worker", { model: "notes" })],
      models: [
        defineModel({ name: "notes", model: "notes", provider: new ScriptedProvider([{ text: "filed" }]).factory }),
      ],
    }
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const state = yield* stateAtRest(id)
      yield* Effect.promise(async () => {
        await state.setEnv("ROW", "stored-ROW", { type: "text" })
        await state.setEnv("UNRELATED", "leave it", { type: "text" })
        await state.setValue("WORK_ID", "only in parent KV")
      })
      yield* sendMessage(id, "open")
      expect(provider.requests.length).toBeGreaterThan(0)
      expect(created, created?.error).toMatchObject({ status: "success" })
      const ref = JSON.parse(created?.result ?? "{}").reference
      expect(yield* storedRows(filename, ref)).toStrictEqual(
        [
          ["AGENT", "agent-AGENT", "text"],
          ["ENTRY", "entry-ENTRY", "text"],
          ["INSTANCE", "instance-INSTANCE", "secret"],
          ["PROMPT", "prompt-PROMPT", "text"],
          ["ROW", "stored-ROW", "text"],
        ].map(([name, value, type]) => ({ name, value, type, transfer: 1 })),
      )
      expect(yield* query(filename, "SELECT key FROM kv WHERE thread_id=?", [ref])).toStrictEqual([])
    }).pipe(Effect.provide(makeLayer(setup, { filename, instanceEnv: defaults("instance", names) })))
  }),
)

it.effect("missing transfers name every absent value and leave the whole subtree empty", () =>
  withDatabaseFile((filename) =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const parent = yield* stateAtRest(id)
      yield* Effect.promise(() => parent.setEnv("HAVE", "ok"))
      const result = yield* invoke(id, "subagent_create", { agent: "notebook", name: "book" })
      expect(yield* query(filename, "SELECT id FROM threads")).toEqual([{ id }])
      for (const table of ["subagents", "queue"]) {
        expect(yield* query(filename, `SELECT * FROM ${table}`)).toStrictEqual([])
      }
      expect(result).toMatchObject({
        status: "error",
        error_code: "subagent_env_required",
        error_data: { missing: ["FIRST", "LAST"] },
      })
    }).pipe(
      Effect.provide(
        makeLayer(
          treeSetup({}, { side: { subagents: [{ ...scoped, scopedEnv: ["FIRST", "HAVE", "LAST", "FIRST"] }] } }).setup,
          { filename },
        ),
      ),
    ),
  ),
)

// M7-3b fix round 1, finding 2: a manual create redacts its transfers by name, so a short one is redacted too.
for (const [value, shortly] of [
  [token, ""],
  ["us", ", for a short value"],
] as const) {
  it.effect(`ordinary create fields redact transferred text while the child keeps its verbatim row${shortly}`, () =>
    withDatabaseFile((filename) => {
      const { setup } = treeSetup(
        {},
        {
          side: { subagents: [{ ...scoped, description: `for ${value}` }] },
          agents: [{ ...plain("notes", "notes"), title: `book ${value}` }],
        },
      )
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const state = yield* stateAtRest(id)
        yield* Effect.promise(() => state.setEnv("WORK_ID", value, { type: "text" }))
        const result = yield* invoke(
          id,
          "subagent_create",
          createCall("notebook", value, { topic: `read ${value}`, label: `label ${value}` }).arguments,
        )
        expect(result, result.error).toMatchObject({ status: "success" })
        const ref = JSON.parse(result.result ?? "{}").reference
        yield* settled(ref)
        expect(
          yield* query(filename, "SELECT title,description,thread_name FROM subagents WHERE reference=?", [ref]),
        ).toEqual([{ title: "book [redacted]", description: "for [redacted]", thread_name: "label [redacted]" }])
        expect((yield* stateAtRest(id)).children).toEqual([
          expect.objectContaining({ title: "book [redacted]", description: "for [redacted]" }),
        ])
        const [thread] = yield* query(filename, "SELECT creation_arguments FROM threads WHERE id=?", [ref])
        expect(JSON.parse(String(thread?.creation_arguments))).toStrictEqual({
          topic: "read [redacted]",
          label: "label [redacted]",
        })
        expect(yield* query(filename, "SELECT content FROM messages WHERE thread_id=? AND role='user'", [ref])).toEqual(
          [{ content: "read [redacted]" }],
        )
        expect(yield* storedRows(filename, ref)).toStrictEqual([{ name: "WORK_ID", value, type: "text", transfer: 1 }])
      }).pipe(Effect.provide(makeLayer(setup, { filename })))
    }),
  )
}

it.effect("a create's first message and copied attachment redact a transferred text value", () =>
  withDatabaseFile((filename) => {
    const shade = "violet-colored"
    const setup: ExtendedSetup = {
      provider: new ScriptedProvider([]),
      side: {
        stopOnResponse: true,
        subagents: [
          {
            agent: "worker",
            scopedEnv: ["COLOR"],
            initUserMessageProperty: "topic",
            initAttachmentsProperty: "files",
          },
        ],
      },
      agents: [plain("worker", "page")],
      prompts: [prompt("page")],
    }
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* ThreadSupervisor.use((s) => s.stopAll)
      const parent = yield* stateAtRest(id)
      yield* Effect.promise(async () => {
        await parent.setEnv("COLOR", shade, { type: "text" })
        await parent.writeFile("/report.txt", "data", "text/plain", { metadata: { category: `shade ${shade}` } })
      })
      const [file] = yield* query(filename, "SELECT content_id FROM files WHERE thread_id=? AND path=?", [
        id,
        "/report.txt",
      ])
      const ref = {
        type: "file",
        id: String(file?.content_id),
        path: "/report.txt",
        name: `notes ${shade}`,
        mimeType: "text/plain",
        size: 4,
      }
      const created = yield* invoke(id, "subagent_create", {
        agent: "worker",
        name: "filer",
        arguments: { topic: "file it", files: [ref] },
      })
      expect(created, created.error).toMatchObject({ status: "success" })
      const child = JSON.parse(created.result ?? "{}").reference
      // The child can admit its first message before this read, so take it from the queue or the child's messages in one
      // statement, which reads one snapshot.
      const first = yield* query(
        filename,
        `SELECT json_extract(payload, '$.attachments') AS attachments, payload AS stored FROM queue WHERE thread_id=?
         UNION ALL SELECT attachments, json_object('content', content, 'attachments', json(attachments)) AS stored
         FROM messages WHERE thread_id=? AND role='user'`,
        [child, child],
      )
      const copies = yield* query(filename, "SELECT name,metadata FROM files WHERE thread_id=? AND is_directory=0", [
        child,
      ])
      expect(first).toHaveLength(1)
      expect(copies).toHaveLength(1)
      expect(JSON.parse(String(first[0]?.attachments))).toMatchObject([{ name: "notes [redacted]" }])
      expect(JSON.stringify([first, copies])).not.toContain(shade)
    }).pipe(Effect.provide(makeLayer(setup, { filename })))
  }),
)

for (const mode of ["immediate", "by-name caller"] as const) {
  it.effect(`${mode} creation keeps the declared text type of a transferred value`, () => {
    const color = textVariable("COLOR")
    const launch = defineTool({
      description: "Create a worker",
      variables: [color],
      uses: ["subagent_create"],
      execute: async (s) => s.invokeTool("subagent_create", { agent: "worker", name: "chart" }),
    })
    const forward = defineTool({
      description: "Dispatch the launcher by name",
      uses: ["launch"],
      execute: async (s) => s.invokeTool("launch", {}),
    })
    const setup: ExtendedSetup = {
      provider: new ScriptedProvider([calls("forward"), { text: "done" }, { text: "done" }]),
      tools: { launch, forward },
      agents: [plain("worker", "page")],
      prompts: [prompt("page")],
      prompt: {
        env: { COLOR: "blue" },
        variables: mode === "immediate" ? [color] : [],
        tools: mode === "immediate" ? [] : ["forward"],
      },
      side: {
        stopOnResponse: true,
        subagents: [{ agent: "worker", scopedEnv: ["COLOR"], immediate: mode === "immediate" }],
      },
    }
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      if (mode !== "immediate") {
        yield* sendMessage(id, "work")
      }
      const rows = yield* SqlClient.use((sql) =>
        plainSelect(sql, ["value", "type", "transfer"], (r) => r.thread_id !== id),
      )
      expect(rows).toStrictEqual([{ value: "blue", type: "text", transfer: 1 }])
    }).pipe(Effect.provide(makeLayer(setup)))
  })
}

const pageSetup = (
  requiredSchema: NonNullable<PromptDefinition["requiredSchema"]>,
  relationship: object,
): ExtendedSetup => ({
  provider: new ScriptedProvider(Array.from({ length: 4 }, () => ({ text: "done" }))),
  side: { stopOnResponse: true, subagents: [{ agent: "worker", ...relationship }] },
  agents: [plain("worker", "page")],
  prompts: [prompt("page", { requiredSchema })],
})

it.effect("a manual create transfers a value the parent committed while the child's validator ran", () =>
  withDatabaseFile((filename) => {
    let reached = () => {}
    let resume = () => {}
    const validating = new Promise<void>((resolve) => {
      reached = resolve
    })
    const released = new Promise<void>((resolve) => {
      resume = resolve
    })
    let armed = false
    const schema = z.object({}).superRefine(async () => {
      // Startup checks {} with this schema once, before the test arms its gate (Client API design note rule 15).
      if (!armed) {
        return
      }
      reached()
      await released
    })
    return Effect.gen(function* () {
      armed = true
      const { id } = yield* createThread("assistant")
      const caller = yield* stateAtRest(id)
      const writer = yield* stateAtRest(id)
      const result = yield* Effect.promise(async () => {
        await caller.setEnv("COLOR", "blue", { type: "text" })
        const created = caller.invokeTool("subagent_create", { agent: "worker", name: "chart" })
        const early = await Promise.race([validating.then(() => undefined), created])
        if (early) {
          return early
        }
        await writer.setEnv("COLOR", "green", { type: "text" })
        resume()
        return created
      })
      expect(result, result.error).toMatchObject({ status: "success" })
      const ref = JSON.parse(result.result ?? "{}").reference
      expect(yield* storedRows(filename, ref)).toStrictEqual([
        { name: "COLOR", value: "green", type: "text", transfer: 1 },
      ])
    }).pipe(Effect.provide(makeLayer(pageSetup(schema, { scopedEnv: ["COLOR"] }), { filename })))
  }),
)

it.effect("a create refuses an argument that a transferred value redacts before the child's schema reads it", () =>
  withDatabaseFile((filename) =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const caller = yield* stateAtRest(id)
      yield* Effect.promise(() => caller.setEnv("LABEL", "storybook", { type: "text" }))
      const result = yield* invoke(id, "subagent_create", {
        agent: "worker",
        name: "chart",
        arguments: { label: "storybook" },
      })
      expect(result).toMatchObject({
        status: "error",
        error_code: "subagent_arguments_required",
        error_data: { invalid: ["label"] },
      })
      expect(yield* query(filename, "SELECT id FROM threads")).toEqual([{ id }])
      for (const table of ["subagents", "queue"]) {
        expect(yield* query(filename, `SELECT * FROM ${table}`)).toStrictEqual([])
      }
    }).pipe(
      Effect.provide(
        makeLayer(pageSetup(z.object({ label: z.literal("storybook") }), { scopedEnv: ["LABEL"] }), { filename }),
      ),
    ),
  ),
)

it.effect("a blocking singleton continues at rest without the value its launcher transferred", () =>
  withDatabaseFile((filename) => {
    const first = { agent: "worker", name: "blue", arguments: { topic: "first" } }
    let launched: ToolResult | undefined
    const launch = defineTool({
      description: "Start a worker",
      uses: ["subagent_create"],
      execute: async (s) => {
        launched = await s.invokeTool("subagent_create", first)
        return ok("launched")
      },
    })
    const answer = defineHandler({
      execute: async (s, m) => {
        await s.stopSession({ result: m.content ?? "" })
      },
    })
    const setup: ExtendedSetup = {
      provider: new ScriptedProvider([calls("launch"), { text: "done" }]),
      tools: { launch },
      handlers: { answer },
      prompt: { tools: [{ name: "launch", env: { COLOR: "blue" } }] },
      side: {
        stopOnResponse: true,
        subagents: [
          {
            agent: "worker",
            scopedEnv: ["COLOR"],
            maxInstances: 1,
            blocking: true,
            parentCommunication: "explicit",
            initUserMessageProperty: "topic",
          },
        ],
      },
      agents: [defineAgent({ name: "worker", sideA: { handler: "answer" }, sideB: { human: true } })],
    }
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* sendMessage(id, "start")
      expect(launched, launched?.error).toMatchObject({ status: "success", result: "first" })
      const second = yield* invoke(id, "subagent_create", { ...first, arguments: { topic: "second" } })
      expect(second, second.error).toMatchObject({ status: "success", result: "second" })
      const [worker] = yield* query(filename, "SELECT reference FROM subagents")
      expect(yield* query(filename, "SELECT reference FROM subagents")).toHaveLength(1)
      expect(yield* storedRows(filename, String(worker?.reference))).toStrictEqual([
        { name: "COLOR", value: "blue", type: "secret", transfer: 1 },
      ])
    }).pipe(Effect.provide(makeLayer(setup, { filename })))
  }),
)

it.effect("a blocking singleton continues with an argument equal to the parent's rotated scoped value", () =>
  withDatabaseFile((filename) => {
    const finish = defineTool({
      description: "Finish",
      execute: async (s) => {
        await s.stopSession({ result: "done" })
        return ok("done")
      },
    })
    const provider = new ScriptedProvider([calls("finish"), calls("finish")])
    const setup: ExtendedSetup = {
      provider,
      tools: { finish },
      agents: [plain("worker", "page")],
      prompts: [
        prompt("page", {
          requiredSchema: z.object({ topic: z.enum(["first", "storybook"]) }),
          variables: [textVariable("COLOR", true)],
          tools: ["finish"],
        }),
      ],
      side: {
        stopOnResponse: true,
        subagents: [
          { agent: "worker", scopedEnv: ["COLOR"], maxInstances: 1, blocking: true, parentCommunication: "explicit" },
        ],
      },
    }
    const create = (topic: string) => ({ agent: "worker", name: "chart", arguments: { topic } })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const root = yield* stateAtRest(id)
      const [first, second] = yield* Effect.promise(async () => {
        await root.setEnv("COLOR", "blue", { type: "text" })
        const first = await root.invokeTool("subagent_create", create("first"))
        await root.setEnv("COLOR", "storybook", { type: "text" })
        return [first, await root.invokeTool("subagent_create", create("storybook"))]
      })
      expect(first, first?.error).toMatchObject({ status: "success" })
      expect(second, second?.error).toMatchObject({ status: "success" })
      expect(provider.requests).toHaveLength(2)
      const [worker] = yield* query(filename, "SELECT reference FROM subagents")
      expect(yield* query(filename, "SELECT reference FROM subagents")).toHaveLength(1)
      expect(yield* storedRows(filename, String(worker?.reference))).toStrictEqual([
        { name: "COLOR", value: "blue", type: "text", transfer: 1 },
      ])
    }).pipe(Effect.provide(makeLayer(setup, { filename })))
  }),
)

it.effect("a create whose transfers hid an argument refuses a singleton another call made while it validated", () =>
  withDatabaseFile((filename) => {
    const finish = defineTool({
      description: "Finish",
      execute: async (s) => {
        await s.stopSession({ result: "done" })
        return ok("done")
      },
    })
    let paused = false
    let reached = () => {}
    let resume = () => {}
    const validating = new Promise<void>((resolve) => {
      reached = resolve
    })
    const released = new Promise<void>((resolve) => {
      resume = resolve
    })
    const schema = z.object({ topic: z.string() }).superRefine(async () => {
      if (paused) {
        return
      }
      paused = true
      reached()
      await released
    })
    const create = (topic: string) => ({ agent: "worker", name: "chart", arguments: { topic } })
    let hidden: ToolResult | undefined
    let made: ToolResult | undefined
    // Two creates of one execution: the second makes the singleton while the first is validated for a fresh child.
    const launch = defineTool({
      description: "Create two workers",
      uses: ["subagent_create"],
      execute: async (s) => {
        const first = s.invokeTool("subagent_create", create("storybook"))
        await validating
        made = await s.invokeTool("subagent_create", create("first"))
        resume()
        hidden = await first
        return ok("launched")
      },
    })
    const setup: ExtendedSetup = {
      provider: new ScriptedProvider([calls("launch"), calls("finish"), { text: "done" }]),
      tools: { finish, launch },
      agents: [plain("worker", "page")],
      prompt: { tools: ["launch"] },
      prompts: [prompt("page", { requiredSchema: schema, tools: ["finish"] })],
      side: {
        stopOnResponse: true,
        subagents: [
          { agent: "worker", scopedEnv: ["COLOR"], maxInstances: 1, blocking: true, parentCommunication: "explicit" },
        ],
      },
    }
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const caller = yield* stateAtRest(id)
      yield* Effect.promise(() => caller.setEnv("COLOR", "storybook", { type: "text" }))
      yield* sendMessage(id, "start")
      expect(made, made?.error).toMatchObject({ status: "success" })
      expect(hidden).toMatchObject({ status: "error", error: expect.stringContaining("Call subagent_create again") })
      const [worker] = yield* query(filename, "SELECT reference FROM subagents")
      expect(yield* query(filename, "SELECT reference FROM subagents")).toHaveLength(1)
      expect(yield* query(filename, "SELECT payload FROM queue WHERE thread_id=?", [worker?.reference])).toStrictEqual(
        [],
      )
      expect(
        yield* query(filename, "SELECT content FROM messages WHERE thread_id=? AND role='user'", [worker?.reference]),
      ).toEqual([{ content: JSON.stringify({ topic: "first" }) }])
    }).pipe(Effect.provide(makeLayer(setup, { filename })))
  }),
)

// M4-6, defect 17: the child's schema runs before a missing transfer refuses, so a create that would fail anyway records
// no bootstrap request.
it.effect(
  "a fresh create missing scoped values and a required argument reports the argument and records no request",
  () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const result = yield* invoke(id, "subagent_create", { agent: "worker", name: "chart", arguments: {} })
        expect(result).toMatchObject({
          status: "error",
          error_code: "subagent_arguments_required",
          error_data: { missing: ["topic"], invalid: [] },
        })
        expect(yield* query(filename, "SELECT id FROM threads")).toEqual([{ id }])
        for (const table of ["subagents", "queue", "env_requests"]) {
          expect(yield* query(filename, `SELECT * FROM ${table}`)).toStrictEqual([])
        }
      }).pipe(
        Effect.provide(
          makeLayer(pageSetup(z.object({ topic: z.string() }), { scopedEnv: ["COLOR", "REGION"] }), { filename }),
        ),
      ),
    ),
)

const interpolation: Partial<PromptDefinition> = {
  variables: [textVariable("WORK_ID")],
  prompt: [{ type: "env", property: "WORK_ID" }],
}
for (const [variant, value] of [
  ["long", token],
  ["short", "us"],
  ["empty", ""],
  ["whitespace", "          "],
  ["argument", "arg"],
  ["include", "include"],
] as const) {
  it.effect(`${variant} transferred interpolation refuses before dispatch`, () => {
    const provider = new ScriptedProvider([{ text: "public value accepted" }, { text: "marked value dispatched" }])
    const top =
      variant === "include"
        ? { variables: [textVariable("WORK_ID")], prompt: [{ type: "include" as const, prompt: "inside" }] }
        : { ...interpolation, ...(variant === "argument" && { requiredSchema: z.object({ WORK_ID: z.string() }) }) }
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant", {
        arguments: variant === "argument" ? { WORK_ID: "public argument" } : {},
      })
      yield* seedMarkColumn
      yield* seedValue(id, "WORK_ID", value, 0)
      const control = yield* sendMessage(id, "ordinary text")
      expect(control.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
      expect(provider.requests).toHaveLength(1)
      yield* seedValue(id, "WORK_ID", value)
      const run = yield* sendMessage(id, "go")
      expect(provider.requests).toHaveLength(1)
      expect(run.outcome).toMatchObject({ status: "failed", error: { message: expect.stringContaining("WORK_ID") } })
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          prompt: top,
          prompts: [prompt("inside", interpolation)],
          side: { stopOnResponse: true },
        }),
      ),
    )
  })
}

for (const kind of ["nested", "handoff"] as const) {
  it.effect(`${kind} preflight remembers a transferred name before accepting a colliding argument`, () =>
    withDatabaseFile((filename) => {
      const entry = kind === "nested" ? "inside" : "target"
      let threadId = ""
      const provider = new ScriptedProvider([
        async () => {
          // Isolate the execution's learned name from a fresh lookup. The target has only its public argument.
          await Effect.runPromise(
            query(filename, "DELETE FROM thread_env WHERE thread_id=? AND name='WORK_ID'", [threadId]),
          )
          return calls(entry, { WORK_ID: "public argument" })
        },
        { text: "recovered" },
      ])
      const target = new ScriptedProvider([{ text: "dispatched" }])
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        threadId = id
        yield* seedMarkColumn
        yield* seedValue(id, "WORK_ID", token)
        yield* sendMessage(id, "go")
        expect(provider.requests.length).toBeGreaterThan(0)
        expect(target.requests).toHaveLength(0)
        expect(yield* results(id)).toMatchObject([
          { tool_status: "error", content: expect.stringContaining("WORK_ID") },
        ])
        expect((yield* (yield* ThreadStore).getThread(id)).agentId).toBe("assistant")
      }).pipe(
        Effect.provide(
          makeLayer(
            {
              provider,
              side: { stopOnResponse: true },
              prompt: { tools: [entry] },
              prompts: [
                prompt("inside", {
                  ...interpolation,
                  model: "other",
                  requiredSchema: z.object({ WORK_ID: z.string() }),
                }),
              ],
              models: [defineModel({ name: "other", model: "other", provider: target.factory })],
              agents: [{ ...plain("target", "inside"), exposeAsTool: true, toolDescription: "Take over" }],
            },
            { filename },
          ),
        ),
      )
    }),
  )
}

const publicSuffix = "us 1 🪶🪶🪶🪶         end"
// M7 design note rule 19: the transferred us and the four feathers are redacted as tokens. The 1 no row transfers and the
// blank row's spaces stay.
const redactedSuffix = "[redacted] 1 [redacted]         end"
const history = defineHook({
  id: "history",
  hook: "prefilter_llm_history",
  execute: async (_s, messages) =>
    messages.map((m) => (m.role === "user" ? { ...m, content: `history ${token} ${publicSuffix}` } : m)),
})
const after = defineHook({
  id: "decorate",
  hook: "after_tool_call_success",
  execute: async (_s, _c, res) => ({ ...res, result: `${res.result} hook ${token}` }),
})

it.effect("stored results, final provider requests and observed requests redact marked text after hooks", () => {
  const raw: unknown[] = []
  const observed: unknown[] = []
  const probe = defineTool({
    description: "Read notebook",
    execute: async (state) => {
      const value = await state.env("WORK_ID")
      raw.push([value, await state.envType("WORK_ID")])
      return ok(`tool ${value} ${publicSuffix}`)
    },
  })
  const provider = new ScriptedProvider([calls("probe"), { text: "done" }])
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    yield* seedMarkColumn
    for (const [name, value] of [
      ["WORK_ID", token],
      ["SHORT", "us"],
      ["UNICODE", "🪶🪶🪶🪶"],
      ["EMPTY", ""],
      ["BLANK", "         "],
    ] as const) {
      yield* seedValue(id, name, value)
    }
    yield* sendMessage(id, "go", {
      observe: (event) =>
        Effect.sync(() => {
          if (event.type === "request") {
            observed.push(event.request)
          }
        }),
    })
    expect(raw).toStrictEqual([[token, "text"]])
    expect.soft(provider.requests).toHaveLength(2)
    expect.soft(observed).toHaveLength(2)
    expect.soft((yield* results(id))[0]?.content).toBe(`tool [redacted] ${redactedSuffix} hook [redacted]`)
    for (const data of [provider.requests, observed]) {
      expect.soft(JSON.stringify(data[1])).toContain(`tool [redacted] ${redactedSuffix} hook [redacted]`)
      expect.soft(JSON.stringify(data[1])).toContain(`history [redacted] ${redactedSuffix}`)
      expect.soft(JSON.stringify(data)).not.toContain(token)
    }
  }).pipe(
    Effect.provide(
      makeLayer({
        provider,
        tools: { probe },
        side: { stopOnResponse: true },
        hooks: [after, history],
        agent: { hooks: ["decorate", "history"] },
      }),
    ),
  )
})

it.effect("logger warnings and provider errors redact the transferred value", () => {
  const logs: string[] = []
  const hook = defineHook({
    id: token,
    hook: "after_create_message",
    execute: async () => {
      throw new Error("broken observer")
    },
  })
  const provider = new ScriptedProvider([{ reject: new Error(`provider detail ${token}`) }])
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    yield* seedMarkColumn
    yield* seedValue(id, "WORK_ID", token)
    const run = yield* sendMessage(id, "go", { retries: 0 })
    expect(provider.requests).toHaveLength(1)
    expect(logs.join("\n")).toContain("after_create_message")
    expect.soft(logs.join("\n")).not.toContain(token)
    expect.soft(run.outcome?.error?.message).toContain("provider detail [redacted]")
  }).pipe(Effect.provide(makeLayer({ provider, hooks: [hook], agent: { hooks: [token] } }, { logs })))
})

it.effect("a running child's stored result and next request redact values its parent rotated during the run", () => {
  const [first, second, third] = ["blue-color-0042", "green-color-0042", "violet-color-0042"]
  const observed: unknown[] = []
  let rotate: (value: string) => Promise<void> = async () => {}
  const probe = defineTool({ description: "Read the outside record", execute: async () => ok(`tool ${second}`) })
  // The second rotation lands after the tool result is stored, so only the final request check can learn it.
  const late = defineHook({
    id: "late",
    hook: "prefilter_llm_history",
    execute: async (_s, messages) => {
      if (!messages.some((m) => m.role === "tool")) {
        return messages
      }
      await rotate(third)
      return messages.map((m) => (m.role === "user" ? { ...m, content: `check ${third}` } : m))
    },
  })
  const provider = new ScriptedProvider([
    async () => {
      await rotate(second)
      return calls("probe")
    },
    { text: "done" },
  ])
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const root = yield* stateAtRest(id)
    const child = String(root.children[0]?.reference)
    rotate = (value) => root.setEnv("COLOR", value, { type: "text" })
    yield* ThreadSupervisor.use((s) => s.awaitQuiet(id))
    yield* sendMessage(child, "check", {
      observe: (event) =>
        Effect.sync(() => {
          if (event.type === "request") {
            observed.push(event.request)
          }
        }),
    })
    expect(provider.requests).toHaveLength(2)
    expect(observed).toHaveLength(2)
    expect((yield* results(child))[0]?.content).toBe("tool [redacted]")
    for (const data of [provider.requests, observed]) {
      expect(JSON.stringify(data[1])).toContain("check [redacted]")
      for (const value of [first, second, third]) {
        expect(JSON.stringify(data)).not.toContain(value)
      }
    }
  }).pipe(
    Effect.provide(
      makeLayer({
        provider,
        tools: { probe },
        hooks: [late],
        agent: { env: { COLOR: first } },
        prompt: { tools: ["probe"] },
        side: { subagents: [{ agent: "worker", immediate: true, scopedEnv: ["COLOR"] }] },
        agents: [{ ...plain("worker"), hooks: ["late"] }],
      }),
    ),
  )
})

it.effect("a tool result stores and reports a value its parent rotated during before_create_message redacted", () => {
  const [first, next] = ["blue-color-0042", "green-color-0042"]
  const seen: unknown[] = []
  let rotate: () => Promise<void> = async () => {}
  const probe = defineTool({ description: "Return a constant", execute: async () => ok("OK") })
  const rotation = defineHook({
    id: "rotation",
    hook: "before_create_message",
    execute: async (_s, message) => {
      if (message.role !== "tool") {
        return message
      }
      await rotate()
      return { ...message, content: `${message.content} ${next}` }
    },
  })
  const done = defineHook({
    id: "done",
    hook: "tool_call_done",
    execute: async (_s, _call, result) => {
      seen.push(result)
    },
  })
  const stored = defineHook({
    id: "stored",
    hook: "after_create_message",
    execute: async (_s, message) => {
      if (message.role === "tool") {
        seen.push(message)
      }
    },
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const root = yield* stateAtRest(id)
    const child = String(root.children[0]?.reference)
    rotate = () => root.setEnv("COLOR", next, { type: "text" })
    yield* ThreadSupervisor.use((s) => s.awaitQuiet(id))
    yield* sendMessage(child, "check")
    expect((yield* results(child))[0]?.content).toBe("OK [redacted]")
    expect(seen).toHaveLength(2)
    expect(JSON.stringify(seen)).toContain("OK [redacted]")
    expect(JSON.stringify(seen)).not.toContain(next)
  }).pipe(
    Effect.provide(
      makeLayer({
        provider: new ScriptedProvider([calls("probe"), { text: "done" }]),
        tools: { probe },
        hooks: [rotation, done, stored],
        agent: { env: { COLOR: first } },
        prompt: { tools: ["probe"] },
        side: { subagents: [{ agent: "worker", immediate: true, scopedEnv: ["COLOR"] }] },
        agents: [{ ...plain("worker"), hooks: ["rotation", "done", "stored"] }],
      }),
    ),
  )
})

it.effect("an at-rest hook warning redacts the thread's transferred value", () => {
  const logs: string[] = []
  const hook = defineHook({
    id: token,
    hook: "after_create_message",
    execute: async () => {
      throw new Error(`broken ${token}`)
    },
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    yield* seedValue(id, "WORK_ID", token)
    const state = yield* stateAtRest(id)
    logs.length = 0
    yield* Effect.promise(() => state.injectMessage({ role: "user", content: "checked" }))
    expect(logs.join("\n")).toContain("after_create_message")
    expect(logs.join("\n")).not.toContain(token)
  }).pipe(
    Effect.provide(
      makeLayer({ provider: new ScriptedProvider([]), hooks: [hook], agent: { hooks: [token] } }, { logs }),
    ),
  )
})

it.effect("a fresh relayed read learns rotated marked text in the caller's live disclosure set", () => {
  const current = "rotated-notation-8421"
  let child = ""
  let rotate: () => Promise<void>
  const read = defineTool({
    description: "Read the current child value",
    execute: async (s) => {
      const relay = await s.getChildThread(child)
      if (!relay) {
        throw new Error("missing child")
      }
      await rotate()
      const value = await relay.env("WORK_ID")
      return ok(`read ${value}`)
    },
  })
  const provider = new ScriptedProvider([calls("read"), { text: "done" }])
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    child = (yield* seedChild(id)).id
    yield* seedMarkColumn
    yield* seedValue(child, "WORK_ID", token)
    const writer = yield* stateAtRest(child)
    rotate = () => writer.setEnv("WORK_ID", current, { type: "text" })
    yield* sendMessage(id, "read")
    expect((yield* results(id))[0]?.content).toBe("read [redacted]")
    expect.soft(provider.requests).toHaveLength(2)
    expect(JSON.stringify(provider.requests[1])).not.toContain(current)
  }).pipe(Effect.provide(makeLayer(treeSetup({}, { provider, tools: { read }, side: { stopOnResponse: true } }).setup)))
})

// M7-3b fix round 1, finding 1: a short transferred value keeps its name in the transaction's classification.
for (const [value, shortly] of [
  [token, ""],
  ["us", ", for a short value"],
] as const) {
  it.effect(`upward writes classify a marked text row added after the sending handle opened${shortly}`, () => {
    const env = upwardSetup([])
    return Effect.gen(function* () {
      const parent = yield* env.park
      const { id } = yield* seedChild(parent.id)
      const child = yield* stateAtRest(id)
      yield* seedMarkColumn
      yield* seedValue(id, "WORK_ID", value)
      yield* Effect.promise(async () => {
        await child.setStatus(`status ${value}`)
        await child.notifyParent(`note ${value}`)
      })
      const sql = yield* SqlClient
      expect
        .soft(yield* sql`SELECT status_text FROM subagents WHERE reference=${id}`)
        .toEqual([{ status_text: "status [redacted]" }])
      yield* verifyDelivery(parent, [delivery(id, "note [redacted]")])
    }).pipe(Effect.provide(env.layer))
  })
}

for (const [value, shortly] of [
  [token, ""],
  ["us", ", for a short value"],
] as const) {
  it.effect(`a fresh connection repairing a wait treats the parent's transferred text as secret${shortly}`, () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const parent = yield* Effect.gen(function* () {
          const sql = yield* SqlClient
          const store = yield* ThreadStore
          const { id } = yield* store.createThread({ agentId: "assistant" })
          const child = yield* store.createThread({ agentId: "notes", parentId: id })
          yield* seedMarkColumn
          yield* seedValue(id, "WORK_ID", value)
          yield* sql`UPDATE threads SET run_state='running',flow_id='lost' WHERE id=${id}`
          const calls = JSON.stringify([
            { id: "call", type: "function", function: { name: "subagent_create", arguments: "{}" } },
          ])
          const [caller] = yield* sql<{
            seq: number
          }>`INSERT INTO messages(id,thread_id,role,created_at,flow_id,tool_calls)
        VALUES ('wire',${id},'assistant',0,'lost',${calls}) RETURNING seq`
          expect.assert(caller)
          yield* sql`INSERT INTO subagent_waits(wait_id,child,origin_flow,origin_seq,origin_call,entry_seq,secret_names,outcome,result)
        VALUES('w',${child.id},'lost',${caller.seq},'call',1,'[]','success',${`answer ${value}`})`
          return id
        }).pipe(Effect.provide(storeAt(filename)))
        yield* RunStore.use((s) => s.recoverThread(parent, true)).pipe(Effect.provide(storeAt(filename)))
        expect(yield* query(filename, "SELECT tool_status,content FROM messages WHERE tool_call_id='call'")).toEqual([
          { tool_status: "success", content: "answer [redacted]" },
        ])
      }),
    ),
  )
}

it.live(
  "CLI request dumps and traces omit marked text while printing the dispatched step",
  () =>
    Effect.gen(function* () {
      const { db, gate, at } = yield* setupWithPrefix("spindle-transferred-dump-")
      const id = yield* Effect.gen(function* () {
        const { id } = yield* (yield* ThreadStore).createThread({ agentId: "lead" })
        yield* seedMarkColumn
        yield* seedValue(id, "WORK_ID", token)
        return id
      }).pipe(Effect.provide(storeAt(db)))
      const fs = yield* FileSystem.FileSystem
      const step = {
        text: "accepted request",
        toolCalls: [{ id: `wire_${token}`, name: "end_session", arguments: {} }],
      }
      yield* fs.writeFileString(at("steps.json"), JSON.stringify({ responses: [step] }))
      const cmd = yield* spindle(gate, [
        "send",
        id,
        "-m",
        `incoming ${token}`,
        "--db",
        db,
        "--dir",
        fixture("subagents"),
        "--script",
        at("steps.json"),
        "--trace",
        "--dump-requests",
      ])
      expect(yield* cmd.exit, cmd.err.join("\n")).toBe(0)
      const printed = [...cmd.out, ...cmd.err].join("\n")
      expect(printed).toContain("accepted request")
      expect(printed).toMatch(/step 1\s+call/u)
      expect(printed).toContain("incoming ")
      expect(printed).toMatch(/step 1\s+tools\s+end_session wire_/u)
      expect.soft(printed).toContain("end_session wire_[redacted]")
      expect.soft(printed).toContain("incoming [redacted]")
      expect.soft(printed).not.toContain(token)
    }).pipe(Effect.timeout("30 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  35_000,
)

const treeNode = (parentId: string, agentId: string) =>
  ThreadStore.use((s) => Effect.map(s.createThread({ agentId, parentId }), (t) => t.id))
const scopedTool = defineTool({
  description: "Owns the notebook",
  variables: [textVariable("WORK_ID", true)],
  execute: async () => ok("owned"),
})
const uses = (...names: string[]) =>
  defineTool({ description: "Delegates", uses: names, execute: async () => ok("done") })
const graphSetup: ExtendedSetup = {
  provider: new ScriptedProvider([]),
  prompt: { variables: [textVariable("WORK_ID", true)], tools: [] },
  tools: { unlisted: scopedTool },
  agents: [
    plain("ordinary", "ordinary_prompt"),
    { ...plain("declarer", "declares"), exposeAsTool: true, toolDescription: "Scoped agent" },
    {
      ...plain("boundary", "boundary_prompt"),
      sideA: { prompt: "boundary_prompt", subagents: [{ agent: "declarer" }] },
    },
  ],
  prompts: [
    prompt("ordinary_prompt"),
    prompt("declares", { variables: [textVariable("WORK_ID", true)] }),
    prompt("boundary_prompt", { tools: ["declarer"] }),
  ],
  packages: [
    {
      packageId: "standardagent-notes",
      entryAgents: ["owner"],
      models: [defineModel({ name: "scripted", model: "local", provider: new ScriptedProvider([]).factory })],
      agents: [defineAgent({ name: "owner", sideA: { human: true }, sideB: { prompt: "entry" } })],
      prompts: [
        prompt("entry", { prompt: [{ type: "include", prompt: "shared" }] }),
        prompt("shared", { tools: ["nested"] }),
        prompt("nested", { tools: ["forward"] }),
        prompt("inner", { tools: ["local_scope"] }),
      ],
      tools: { forward: uses("hop", "subagents"), hop: uses("inner", "forward"), local_scope: scopedTool },
    },
  ],
}

it.effect(
  "setEnv walks live branches, prunes scoped and terminated subtrees, and propagates sticky marks and types",
  () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const plain = yield* treeNode(id, "boundary")
        const grand = yield* treeNode(plain, "ordinary")
        const scoped = yield* treeNode(id, "standardagent-notes/owner")
        const underScoped = yield* treeNode(scoped, "ordinary")
        const dead = yield* treeNode(id, "ordinary")
        const underDead = yield* treeNode(dead, "ordinary")
        const sql = yield* SqlClient
        yield* sql`UPDATE threads SET terminated_at=1 WHERE id=${dead}`
        yield* seedMarkColumn
        for (const thread of [id, plain, grand, scoped, underScoped, dead, underDead]) {
          yield* seedValue(
            thread,
            "WORK_ID",
            `old-${thread}`,
            thread === id ? 1 : 0,
            thread === grand ? "secret" : "text",
          )
          yield* seedValue(thread, "MODE", "slow", thread === plain ? 1 : 0, "secret")
        }
        const root = yield* stateAtRest(id)
        yield* Effect.promise(async () => {
          await root.setEnv("WORK_ID", "new-work")
          await root.setEnv("MODE", "fast", { type: "text" })
        })
        for (const thread of [id, plain, grand, scoped, underScoped, dead, underDead]) {
          const live = thread !== dead && thread !== underDead
          const inherits = live && thread !== scoped && thread !== underScoped
          expect(yield* storedRows(filename, thread), thread).toStrictEqual([
            {
              name: "MODE",
              value: live ? "fast" : "slow",
              type: live ? "text" : "secret",
              transfer: thread === plain ? 1 : 0,
            },
            {
              name: "WORK_ID",
              value: inherits ? "new-work" : `old-${thread}`,
              type: "text",
              transfer: inherits ? 1 : 0,
            },
          ])
        }
      }).pipe(Effect.provide(makeLayer(graphSetup, { filename }))),
    ),
)

it.effect("setEnv switches the scoped boundary when the child hands off to a new agent", () =>
  withDatabaseFile((filename) =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const child = yield* treeNode(id, "ordinary")
      const grand = yield* treeNode(child, "ordinary")
      const sql = yield* SqlClient
      yield* sql`INSERT INTO subagents(reference,side,relationship,agent,description,blocking,thread_name,parent_communication)
        VALUES(${child},'a','notebook','ordinary','',0,'book','explicit')`
      const parent = yield* stateAtRest(id)
      yield* Effect.promise(() => parent.setEnv("WORK_ID", "first", { type: "text" }))
      const before = yield* plainSelectAt(filename, ["thread_id"], (r) => r.name === "WORK_ID" && r.value === "first")
      const handoff = yield* invoke(child, "declarer")
      expect(handoff, handoff.error).toMatchObject({ status: "success" })
      expect((yield* (yield* ThreadStore).getThread(child)).agentId).toBe("declarer")
      yield* Effect.promise(() => parent.setEnv("WORK_ID", "second", { type: "text" }))
      expect(before.map((r) => r.thread_id)).toStrictEqual([id, child, grand].toSorted())
      expect(
        yield* plainSelectAt(filename, ["value"], (r) => [child, grand].includes(r.thread_id) && r.name === "WORK_ID"),
      ).toStrictEqual([{ value: "first" }, { value: "first" }])
    }).pipe(Effect.provide(makeLayer(graphSetup, { filename }))),
  ),
)

for (const bad of ["missing_agent", "missing_tool"] as const) {
  it.effect(`setEnv rolls back all writes at a reached ${bad}`, () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const eligible = yield* treeNode(id, "ordinary")
        yield* treeNode(eligible, bad === "missing_agent" ? bad : "broken")
        yield* seedMarkColumn
        yield* seedValue(id, "MODE", "before", 0)
        const parent = yield* stateAtRest(id)
        const result = yield* Effect.promise(() => parent.setEnv("MODE", "after").then(() => "", String))
        expect(yield* plainSelectAt(filename, ["thread_id", "value"], (r) => r.name === "MODE")).toStrictEqual([
          { thread_id: id, value: "before" },
        ])
        expect(result).toContain(bad)
      }).pipe(
        Effect.provide(
          makeLayer(
            {
              ...graphSetup,
              agents: [...(graphSetup.agents ?? []), plain("broken", "broken_prompt")],
              prompts: [...(graphSetup.prompts ?? []), prompt("broken_prompt", { tools: ["missing_tool"] })],
            },
            { filename },
          ),
        ),
      ),
    ),
  )
}

it.effect("setEnv rechecks an origin that expires during the write and rolls back the whole tree", () =>
  withDatabaseFile((filename) =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* treeNode(id, "ordinary")
      let expired = false
      const expireOnWrite: Statement.Transformer = (statement) => {
        if (/\b(?:insert\s+into|update)\s+["`]?thread_env\b/iu.test(statement.compile()[0])) {
          expired = true
        }
        return Effect.succeed(statement)
      }
      const store = yield* ThreadStore
      const write = yield* Effect.result(
        store
          .setEnv(id, "MODE", "after", "text", {
            kind: "handle",
            flowId: null,
            terminated: null,
            expired: () => expired,
          })
          .pipe(Effect.provideService(Statement.CurrentTransformer, expireOnWrite)),
      )
      expect(expired).toBe(true)
      expect(yield* query(filename, "SELECT * FROM thread_env")).toStrictEqual([])
      expect(Result.isFailure(write) && write.failure._tag).toBe("HandleExpired")
    }).pipe(Effect.provide(makeLayer(graphSetup, { filename }))),
  ),
)

it.effect("already prepared prompts recheck a freshly marked variable before using a validated argument", () =>
  withDatabaseFile((filename) => {
    let id = ""
    const provider = new ScriptedProvider([
      async () => {
        await Effect.runPromise(
          query(filename, "UPDATE thread_env SET transfer=1 WHERE thread_id=? AND name='WORK_ID'", [id]),
        )
        return calls("noop")
      },
      { text: "incorrect second dispatch" },
    ])
    return Effect.gen(function* () {
      id = (yield* createThread("assistant", { arguments: { WORK_ID: "public argument" } })).id
      yield* seedMarkColumn
      yield* seedValue(id, "WORK_ID", token, 0)
      const run = yield* sendMessage(id, "start")
      expect(JSON.stringify(provider.requests[0]?.messages)).toContain("public argument")
      expect(provider.requests).toHaveLength(1)
      expect(run.outcome).toMatchObject({ status: "failed", error: { message: expect.stringContaining("WORK_ID") } })
    }).pipe(
      Effect.provide(
        makeLayer(
          {
            provider,
            side: { stopOnResponse: true },
            tools: { noop: defineTool({ description: "Go to next step", execute: async () => ok("ok") }) },
            prompt: { ...interpolation, requiredSchema: z.object({ WORK_ID: z.string() }) },
          },
          { filename },
        ),
      ),
    )
  }),
)

it.effect("trusted code can store and hand off raw values while the target request redacts them", () =>
  withDatabaseFile((filename) => {
    const saved = defineTool({
      description: "Save the notebook locally and pass it to the next agent",
      uses: ["reader"],
      execute: async (s) => {
        const value = await s.env("WORK_ID")
        await s.setValue("notebook", value)
        await s.writeFile("/notebook", value, "text/plain")
        await s.injectMessage({ role: "user", content: `handoff history ${value}` })
        return s.invokeTool("reader", { notebook: value })
      },
    })
    const provider = new ScriptedProvider([calls("save"), { text: "read" }])
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* seedMarkColumn
      yield* seedValue(id, "WORK_ID", token)
      yield* sendMessage(id, "go")
      const thread = yield* (yield* ThreadStore).getThread(id)
      expect(thread).toMatchObject({ agentId: "reader", arguments: { notebook: token } })
      const rest = yield* stateAtRest(id)
      expect(yield* Effect.promise(() => rest.getValue("notebook"))).toBe(token)
      const file = yield* Effect.promise(() => rest.readFile("/notebook"))
      expect(new TextDecoder().decode(file)).toBe(token)
      expect(provider.requests).toHaveLength(2)
      const sent = JSON.stringify(provider.requests[1]?.messages)
      expect(sent).toContain("handoff history [redacted]")
      expect(sent).not.toContain(token)
    }).pipe(
      Effect.provide(
        makeLayer(
          {
            provider,
            tools: { save: saved },
            side: { stopOnResponse: true },
            agents: [{ ...plain("reader", "read"), exposeAsTool: true, toolDescription: "Read the notebook" }],
            prompts: [prompt("read", { includeChat: true, requiredSchema: z.object({ notebook: z.string() }) })],
          },
          { filename },
        ),
      ),
    )
  }),
)

it.effect("a rejected descendant write rolls back the ancestor and every earlier eligible write", () =>
  withDatabaseFile((filename) =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const first = yield* treeNode(id, "ordinary")
      const last = yield* treeNode(first, "ordinary")
      const sql = yield* SqlClient
      yield* seedMarkColumn
      for (const thread of [id, first, last]) {
        yield* seedValue(thread, "MODE", "before", 0)
      }
      yield* sql`CREATE TABLE blocked_write(id TEXT)`
      yield* sql`INSERT INTO blocked_write VALUES(${last})`
      for (const op of ["INSERT", "UPDATE"]) {
        yield* sql.unsafe(`CREATE TRIGGER reject_${op} BEFORE ${op} ON thread_env
        WHEN NEW.thread_id IN (SELECT id FROM blocked_write) BEGIN SELECT RAISE(ABORT,'descendant write failed'); END`)
      }
      const root = yield* stateAtRest(id)
      const status = yield* Effect.promise(() =>
        root.setEnv("MODE", "after").then(
          () => "committed",
          () => "rejected",
        ),
      )
      expect(status).toBe("rejected")
      expect(yield* plainSelectAt(filename, ["value"], (r) => r.name === "MODE")).toStrictEqual(
        Array.from({ length: 3 }, () => ({ value: "before" })),
      )
    }).pipe(Effect.provide(makeLayer(graphSetup, { filename }))),
  ),
)

it.effect("reopening the same tree with a different registry uses its current scoped declarations", () =>
  withDatabaseFile((filename) => {
    const layer = (scoped: boolean) =>
      makeLayer(
        {
          provider: new ScriptedProvider([]),
          agents: [plain("notebook", "page")],
          prompts: [prompt("page", { variables: [textVariable("WORK_ID", scoped)] })],
        },
        { filename },
      )
    return Effect.gen(function* () {
      const { id, child } = yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const child = yield* treeNode(id, "notebook")
        const owner = yield* stateAtRest(id)
        yield* Effect.promise(() => owner.setEnv("WORK_ID", "first", { type: "text" }))
        expect(yield* plainSelectAt(filename, ["value"], (r) => r.thread_id === child)).toStrictEqual([])
        return { id, child }
      }).pipe(Effect.provide(layer(true)))
      const assign = (value: string) =>
        Effect.gen(function* () {
          const owner = yield* stateAtRest(id)
          yield* Effect.promise(() => owner.setEnv("WORK_ID", value, { type: "text" }))
        })
      yield* assign("second").pipe(Effect.provide(layer(false)))
      yield* assign("third").pipe(Effect.provide(layer(true)))
      expect(yield* plainSelectAt(filename, ["value"], (r) => r.thread_id === child)).toStrictEqual([
        { value: "second" },
      ])
      expect(yield* plainSelectAt(filename, ["value"], (r) => r.thread_id === id)).toStrictEqual([{ value: "third" }])
    })
  }),
)

// Copilot Thread 1 on PR #70: a short variable rendered in renderSystemPrompt that becomes transfer=1 during a request
// hook must still fail before dispatch, even though its value is below the 8-code-point substring redaction floor.
it.effect("refuses dispatch when an interpolated short variable becomes transferred during a request hook", () => {
  let propagate: (() => Promise<void>) | undefined
  const provider = new ScriptedProvider([{ text: "leaked" }])
  const lateMark = defineHook({
    id: "late_mark",
    hook: "prefilter_llm_history",
    execute: async (_s, messages) => {
      await propagate?.()
      return messages
    },
  })
  const leafPrompt = definePrompt({
    name: "leaf_prompt",
    model: "scripted",
    toolDescription: "leaf",
    variables: [{ name: "COLOR", type: "text", required: false, description: "Color" }],
    env: { COLOR: "us" },
    prompt: [
      { type: "text", content: "Region=" },
      { type: "env", property: "COLOR" },
    ],
  })
  const leaf = defineAgent({
    name: "leaf",
    sideA: { prompt: "leaf_prompt", stopOnResponse: true },
    sideB: { human: true },
    hooks: ["late_mark"],
  })
  const mid = defineAgent({
    name: "mid",
    sideA: { prompt: "assistant", stopOnResponse: true, subagents: [{ agent: "leaf", immediate: true }] },
    sideB: { human: true },
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const root = yield* stateAtRest(id)
    const midId = String(root.children[0]?.reference)
    const midState = yield* stateAtRest(midId)
    const leafId = String(midState.children[0]?.reference)
    yield* ThreadSupervisor.use((s) => s.awaitQuiet(id))
    propagate = () => midState.setEnv("COLOR", "us", { type: "text" })
    const run = yield* sendMessage(leafId, "go")
    expect(provider.requests).toHaveLength(0)
    expect(run.outcome).toMatchObject({ status: "failed", error: { message: expect.stringContaining("COLOR") } })
  }).pipe(
    Effect.provide(
      makeLayer({
        provider,
        hooks: [lateMark],
        prompts: [leafPrompt],
        agents: [mid, leaf],
        agent: { env: { COLOR: "us" } },
        side: { subagents: [{ agent: "mid", immediate: true, scopedEnv: ["COLOR"] }] },
      }),
    ),
  )
})
