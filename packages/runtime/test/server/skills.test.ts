import { expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { CurrentTransformer } from "effect/sql/Statement"
import { ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { addKey } from "#runtime/store/keys.ts"
import { pack, systemText } from "#runtime/test/execution/skill-fixtures.ts"
import { appLayer, credential, json, open } from "#runtime/test/server/app.ts"
import { receipt } from "#runtime/test/server/client-send-fixtures.ts"
import { writeBody } from "#runtime/test/server/client-write-fixtures.ts"
import { liveServer, transcript } from "#runtime/test/server/live-frame-fixtures.ts"
import { bearer, idle, openStream, path, prefix, snapshot, streamTest } from "#runtime/test/server/stream-fixtures.ts"

const route = `${prefix}/admin/skills`
const name = "review-guide"
const shared = "Administrator reviewed"
const files = pack(name, shared)
const verbs: [string, RequestInit][] = [
  ["", {}],
  ["", writeBody("POST", { files })],
  [`/${name}`, writeBody("PATCH", { enabled: false })],
  [`/${name}`, { method: "DELETE" }],
]

it.effect("prefixed admin skills routes authenticate every verb before accessing skill rows", () =>
  Effect.gen(function* () {
    const queries: string[] = []
    const { handle } = yield* open({ prefix }).pipe(
      Effect.provideService(CurrentTransformer, (statement) => {
        queries.push(statement.compile()[0])
        return Effect.succeed(statement)
      }),
    )
    const owner = yield* SqlClient.use((sql) => addKey(sql, "alice"))
    expect.assert(owner)
    for (const [suffix, init] of verbs) {
      for (const [headers, status] of [
        [{}, 401],
        [bearer(owner), 403],
      ] as const) {
        queries.length = 0
        const res = yield* Effect.promise(() =>
          handle(
            new Request(`http://test${route}${suffix}`, {
              ...init,
              headers: { ...init.headers, ...headers },
            }),
          ),
        )
        expect.soft(res.status, `${init.method ?? "GET"} as ${status === 401 ? "anonymous" : "owner"}`).toBe(status)
        expect.soft(queries.join("\n")).not.toMatch(/\b(?:threads|skills|skill_files)\b/iu)
      }
    }
  }).pipe(Effect.provide(appLayer())),
)

it.effect("an admin can install, list, disable, enable and remove shared skills under a custom prefix", () =>
  Effect.gen(function* () {
    const { handle } = yield* open({ prefix })
    const { headers } = yield* credential
    const request = Effect.fn(function* (suffix = "", init: RequestInit = {}) {
      const res = yield* Effect.promise(() =>
        handle(new Request(`http://test${route}${suffix}`, { ...init, headers: { ...headers, ...init.headers } })),
      )
      expect(res.ok, `${init.method ?? "GET"} ${route}${suffix} returned ${res.status}`).toBe(true)
      return res
    })
    const listed = Effect.fn(function* (suffix = "") {
      return JSON.stringify(yield* json(yield* request(suffix)))
    })
    yield* request("", writeBody("POST", { files }))
    expect(yield* listed()).toContain(name)
    yield* request(`/${name}`, writeBody("PATCH", { enabled: false }))
    expect(yield* listed()).not.toContain(name)
    expect(yield* listed("?includeDisabled=true")).toContain(name)
    yield* request(`/${name}`, writeBody("PATCH", { enabled: true }))
    expect(yield* listed()).toContain(name)
    yield* request(`/${name}`, { method: "DELETE" })
    expect(yield* listed("?includeDisabled=true")).not.toContain(name)
  }).pipe(Effect.provide(appLayer())),
)

const override = defineTool({
  description: "Install and disable my private copy",
  execute: async (state) => {
    const privateCopy = await state.skills.install(pack(name, "Private revision"))
    const changed = await state.skills.setEnabled(name, false)
    return ok(JSON.stringify({ description: privateCopy.description, changed }))
  },
})

streamTest(
  "serve keeps an owner's disabled tool-installed override out of its prompt and shows the shared skill to the other owner",
  Effect.gen(function* () {
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: "override", arguments: {} }] },
      { text: "changed" },
      { text: "read" },
    ])
    const s = yield* liveServer({ provider, tools: { override } })
    const bob = yield* s.add("bob")
    const admin = yield* addKey(s.sql, "admin", "admin")
    expect.assert(admin)
    const installed = yield* s.request(route, writeBody("POST", { files }, bearer(admin)))
    expect(installed.ok, `shared install returned ${installed.status}`).toBe(true)
    const aliceStream = yield* s.subscribe()
    yield* transcript(aliceStream, yield* s.post())
    expect(systemText(provider, 0)).toContain(shared)
    expect(systemText(provider, 1)).toBeDefined()
    expect(systemText(provider, 1)).not.toContain("<available_skills>")
    const toolMessage = provider.requests[1]?.messages.find((m) => m.role === "tool")
    expect(JSON.stringify(toolMessage?.content)).toContain("Private revision")
    const stored = yield* s.sql`SELECT scope,owner_id,description,enabled FROM skills WHERE name=${name} ORDER BY scope`
    expect(stored).toEqual([
      { scope: "owner", owner_id: "key:alice", description: "Private revision", enabled: 0 },
      { scope: "shared", owner_id: "", description: shared, enabled: 1 },
    ])
    const bobStream = yield* openStream(s.port, path("theirs"), bob)
    yield* snapshot(bobStream, { ...idle, since: 456 })
    const post = yield* s.request(
      `${prefix}/threads/theirs/messages`,
      writeBody("POST", { role: "user", content: "read" }, bearer(bob)),
    )
    yield* transcript(bobStream, yield* receipt(post))
    expect(systemText(provider, 2)).toContain(shared)
    expect(systemText(provider, 2)).toContain(name)
    expect(systemText(provider, 2)).not.toContain("Private revision")
  }),
)
