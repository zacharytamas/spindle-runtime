import { describe, expect, it } from "@effect/vitest"
import type { ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import * as runtime from "#runtime/index.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { seedChild } from "#runtime/test/execution/tree-fixtures.ts"
import { appLayer, credential, failed, identified, json, open, text } from "#runtime/test/server/app.ts"

describe("packed controllers", () => {
  it.effect("loads a controller under the thread prefix with the request, bindings and available names", () =>
    Effect.gen(function* () {
      const app = yield* open({ prefix: "/service" })
      const { headers } = yield* credential
      const path = "packed/context?hello=there"
      const r = yield* app.call(path, { headers })
      const url = `http://test/service/threads/${app.id}/${path}`
      expect([r.status, yield* json(r)]).toStrictEqual([
        200,
        {
          url,
          request: url,
          caller: identified.caller,
          params: { form: "context" },
          id: app.id,
          state: app.id,
          execution: null,
          agentNames: ["assistant", "bootstrap_parent", "bootstrap_worker", "slow_birth"],
          promptNames: ["assistant", "bootstrap_worker"],
          modelNames: ["gated"],
          handlerNames: [],
        },
      ])
    }).pipe(Effect.provide(appLayer())),
  )
})

// M4-4 fix round 1, F4: a packed controller schedules in its own package's namespace, on a global thread and through a
// handle on its child, and each row stores the package's qualified target.
describe("packed controller effects", () => {
  it.effect("resolve the controller's local and qualified names in its own package", () =>
    Effect.gen(function* () {
      const app = yield* open()
      const child = yield* seedChild(app.id, "assistant")
      const own = yield* json(yield* app.call("packed/schedule"))
      const relayed = yield* json(yield* app.call(`packed/schedule?child=${child.id}`))
      const targets = yield* SqlClient.use((sql) => sql`SELECT thread_id, name, target FROM effects ORDER BY name`)
      expect({ own, relayed }).toStrictEqual({
        own: { local: "scheduled", qualified: "scheduled" },
        relayed: { local: "scheduled", qualified: "scheduled" },
      })
      expect(new Set(targets.map((row) => row.target))).toStrictEqual(new Set(["replies/alarm"]))
      expect(targets.map((row) => row.thread_id).toSorted()).toStrictEqual(
        [app.id, app.id, child.id, child.id].toSorted(),
      )
    }).pipe(Effect.provide(appLayer())),
  )
})

describe("controller return values", () => {
  for (const [form, status, type, contents] of [
    ["text", 200, "text/plain; charset=utf-8", "café"],
    ["object", 200, "application/json", '{"answer":42}'],
    ["void", 204, null, ""],
    ["null", 204, null, ""],
  ] as const) {
    it.effect(`converts ${form} with its status, content type and bytes`, () =>
      Effect.gen(function* () {
        const app = yield* open()
        const r = yield* app.call(`packed/${form}`)
        expect([r.status, r.headers.get("content-type"), yield* text(r)]).toStrictEqual([status, type, contents])
      }).pipe(Effect.provide(appLayer())),
    )
  }

  it.effect("preserves the status, headers and body of a returned Response", () =>
    Effect.gen(function* () {
      const app = yield* open()
      const r = yield* app.call("packed/response")
      expect([r.status, r.headers.get("x-owner"), yield* text(r)]).toStrictEqual([409, "package", "own"])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("streams binary bytes as application/octet-stream", () =>
    Effect.gen(function* () {
      const app = yield* open()
      const r = yield* app.call("packed/stream")
      const bytes = yield* Effect.promise(() => r.arrayBuffer())
      expect([r.status, r.headers.get("content-type"), [...new Uint8Array(bytes)]]).toStrictEqual([
        200,
        "application/octet-stream",
        [0, 255],
      ])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("returns endpoint_failed for an object with no JSON representation", () =>
    Effect.gen(function* () {
      const app = yield* open()
      const r = yield* app.call("packed/cycle")
      expect([r.status, yield* json(r)]).toStrictEqual([500, failed])
    }).pipe(Effect.provide(appLayer())),
  )
})

const historyFields = (marker: string) => ({
  name: `author ${marker}`,
  prompt: `prompt ${marker}`,
  reasoning_content: `thought ${marker}`,
  reasoning_details: JSON.stringify({ text: marker }),
  tool_calls: JSON.stringify([{ id: marker }]),
  tool_call_id: `call ${marker}`,
})

const history = (id: string) =>
  Effect.gen(function* () {
    const state = yield* stateAtRest(id)
    const marker = crypto.randomUUID()
    yield* Effect.promise(() => state.injectMessage({ role: "user", content: "first" }))
    const last = yield* Effect.promise(() =>
      state.injectMessage({ role: "assistant", content: `echo ${marker}`, metadata: { outer: { [marker]: marker } } }),
    )
    // A stored record may predate classification. Seed the provider fields that injectMessage cannot supply.
    yield* SqlClient.use((sql) => sql`UPDATE messages SET ${sql.update(historyFields(marker))} WHERE id=${last.id}`)
    yield* Effect.promise(() => state.setEnv("CURRENT_MARKER", marker, { type: "secret" }))
    const page = yield* Effect.promise(() => state.getMessages({ order: "asc" }))
    expect(page.messages.at(-1)).toMatchObject({ id: last.id, content: `echo ${marker}` })
    return { state, marker, last: { ...last, ...historyFields(marker) }, page }
  })

describe("endpoint output", () => {
  it.effect("serves the spec export with the canonical message bytes after classification", () =>
    Effect.gen(function* () {
      const app = yield* open()
      const { state, page } = yield* history(app.id)
      const r = yield* app.call("export")
      expect([r.status, yield* json(r)]).toStrictEqual([
        200,
        {
          thread: { id: app.id, agent: "assistant", user: state.userId, createdAt: state.createdAt },
          exportedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/u),
          messages: page.messages,
        },
      ])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("publicMessages projects a page with current classifications and preserves its canonical records", () =>
    Effect.gen(function* () {
      const { id } = yield* ThreadStore.use((s) => s.createThread({ agentId: "assistant" }))
      const { state, last, page } = yield* history(id)
      const project: ThreadState["getMessages"] = (options) => runtime.publicMessages(state, options)
      const result = yield* Effect.promise(() => project({ order: "desc", limit: 1 }))
      expect(result).toStrictEqual({
        total: 2,
        hasMore: true,
        messages: [
          {
            ...last,
            ...historyFields("[redacted]"),
            content: "echo [redacted]",
            metadata: { outer: { "[redacted]": "[redacted]" } },
          },
        ],
      })
      expect(yield* Effect.promise(() => state.getMessages({ order: "asc" }))).toStrictEqual(page)
    }).pipe(Effect.provide(appLayer())),
  )

  // M4-3b fix round 1, F3: the store joins a lifecycle record's subagent labels from the registry row on every read.
  // Each label here predates the classification, and the projection redacts every one of them.
  it.effect("publicMessages projects the subagent labels of a lifecycle record classified after it was stored", () =>
    Effect.gen(function* () {
      const { id } = yield* ThreadStore.use((s) => s.createThread({ agentId: "assistant" }))
      const state = yield* stateAtRest(id)
      const marker = crypto.randomUUID()
      const child = yield* ThreadStore.use((s) => s.createThread({ agentId: "assistant", parentId: id }))
      const labels = {
        relationship: `relationship ${marker}`,
        agent: `agent ${marker}`,
        title: `title ${marker}`,
        description: `description ${marker}`,
        thread_name: `thread ${marker}`,
        status_text: `status ${marker}`,
      }
      yield* SqlClient.use(
        (sql) =>
          sql`INSERT INTO subagents ${sql.insert({
            reference: child.id,
            side: "a",
            blocking: 0,
            parent_communication: "implicit",
            ...labels,
          })}`,
      )
      const lifecycle = yield* Effect.promise(() => state.injectMessage({ role: "assistant", content: "child update" }))
      yield* SqlClient.use((sql) => sql`UPDATE messages SET subagent_id=${child.id} WHERE id=${lifecycle.id}`)
      const canonical = {
        subagent_id: child.id,
        subagent_relationship: labels.relationship,
        subagent_name: labels.agent,
        subagent_title: labels.title,
        subagent_description: labels.description,
        subagent_status: labels.status_text,
        subagent_thread_name: labels.thread_name,
      }
      expect((yield* Effect.promise(() => state.getMessage(lifecycle.id))) ?? {}).toMatchObject(canonical)
      yield* Effect.promise(() => state.setEnv("LABEL_MARKER", marker, { type: "secret" }))
      const { messages } = yield* Effect.promise(() => runtime.publicMessages(state, { order: "asc" }))
      const projected = messages.find((m) => m.id === lifecycle.id)
      expect({ projected, leaked: JSON.stringify(messages).includes(marker) }).toMatchObject({
        projected: {
          subagent_id: child.id,
          subagent_relationship: "relationship [redacted]",
          subagent_name: "agent [redacted]",
          subagent_title: "title [redacted]",
          subagent_description: "description [redacted]",
          subagent_status: "status [redacted]",
          subagent_thread_name: "thread [redacted]",
        },
        leaked: false,
      })
      expect((yield* Effect.promise(() => state.getMessage(lifecycle.id))) ?? {}).toMatchObject(canonical)
    }).pipe(Effect.provide(appLayer())),
  )

  // M4-3b fix round 2, F3: a hook chose a message's id, and a nested record's parent_id copies it, before the value the
  // id holds was classified. The projection keeps ids canonical, so it refuses a page that holds such an id with fixed
  // text rather than publish the value or a changed id, and the canonical records keep their ids.
  it.effect(
    "publicMessages refuses a page whose hook-chosen id or nested parent_id holds a value classified later",
    () =>
      Effect.gen(function* () {
        const { id } = yield* ThreadStore.use((s) => s.createThread({ agentId: "assistant" }))
        const state = yield* stateAtRest(id)
        const marker = crypto.randomUUID()
        const chosen = `message ${marker}`
        const parent = yield* Effect.promise(() =>
          state.injectMessage({ role: "assistant", content: `choose id ${chosen}` }),
        )
        const nested = yield* Effect.promise(() => state.injectMessage({ role: "assistant", content: "nested reply" }))
        // A nested prompt's record holds its caller's stored id. Seed the link that a model's prompt call would make.
        yield* SqlClient.use((sql) => sql`UPDATE messages SET parent_id=${chosen}, depth=1 WHERE id=${nested.id}`)
        const links = [
          [chosen, null],
          [nested.id, chosen],
        ]
        const published = yield* Effect.promise(() => runtime.publicMessages(state, { order: "asc" }))
        expect([parent.id, published.messages.map((m) => [m.id, m.parent_id])]).toStrictEqual([chosen, links])
        yield* Effect.promise(() => state.setEnv("ID_MARKER", marker, { type: "secret" }))
        const page = (options: Parameters<typeof runtime.publicMessages>[1]) =>
          Effect.promise(() =>
            runtime.publicMessages(state, options).then(
              (result) => JSON.stringify(result),
              (error: unknown) => (error instanceof Error ? error.message : "not an Error"),
            ),
          )
        const refusal = "publicMessages cannot publish a message id that holds a classified value"
        expect([yield* page({ order: "asc" }), yield* page({ order: "desc", limit: 1 })]).toStrictEqual([
          refusal,
          refusal,
        ])
        const canonical = yield* Effect.promise(() => state.getMessages({ order: "asc" }))
        expect(canonical.messages.map((m) => [m.id, m.parent_id])).toStrictEqual(links)
      }).pipe(Effect.provide(appLayer())),
  )

  it.effect("passes package error status, headers and classified body bytes through unchanged", () =>
    Effect.gen(function* () {
      const app = yield* open()
      const { marker } = yield* history(app.id)
      const bytes = new Uint8Array([0, 255, ...new TextEncoder().encode(marker), 128])
      const r = yield* app.call("receipt", { method: "POST", body: bytes })
      expect([
        r.status,
        r.headers.get("x-package"),
        r.headers.get("content-type"),
        new Uint8Array(yield* Effect.promise(() => r.arrayBuffer())),
      ]).toStrictEqual([422, "receipt", "application/x-fixture", bytes])
    }).pipe(Effect.provide(appLayer())),
  )
})

describe("endpoint state at rest", () => {
  it.effect("uses the same durable values across endpoint requests and direct tool executions at rest", () =>
    Effect.gen(function* () {
      const app = yield* open()
      for (const [input, prior] of [
        ["first", null],
        ["second", "from tool"],
      ] as const) {
        const r = yield* app.call("values", { method: "POST", body: input })
        expect([r.status, yield* json(r)]).toStrictEqual([
          200,
          { execution: null, id: app.id, prior, hook: input, result: input, after: "from tool" },
        ])
      }
    }).pipe(Effect.provide(appLayer())),
  )
})
