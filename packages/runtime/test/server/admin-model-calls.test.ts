import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, FileSystem, Layer } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { SqlClient } from "effect/sql/SqlClient"
import { CurrentTransformer } from "effect/sql/Statement"
import { z } from "zod"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { HttpServerLive, SqliteLive } from "#platform"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { addKey } from "#runtime/store/keys.ts"
import { ModelCallStore } from "#runtime/store/ModelCallStore.ts"
import { conformanceModules } from "#runtime/test/cli/chat-process.ts"
import { setupWithPrefix, spindle, until } from "#runtime/test/cli/processes.ts"
import { appLayer, json, open } from "#runtime/test/server/app.ts"
import { receipt } from "#runtime/test/server/client-send-fixtures.ts"
import { writeBody } from "#runtime/test/server/client-write-fixtures.ts"
import { nextFrame } from "#runtime/test/server/durable-frame-fixtures.ts"
import { servingOrExited } from "#runtime/test/server/lease-fixtures.ts"
import { liveServer } from "#runtime/test/server/live-frame-fixtures.ts"
import { shutdown } from "#runtime/test/server/live.ts"
import { responseBody } from "#runtime/test/server/purge-fixtures.ts"
import { bearer, frame, openStream, prefix, streamTest } from "#runtime/test/server/stream-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

const keyPair = Effect.gen(function* () {
  const sql = yield* SqlClient
  const owner = yield* addKey(sql, "alice", "owner")
  const admin = yield* addKey(sql, "admin", "admin")
  expect.assert(owner && admin)
  return { owner, admin }
})
const privateFields =
  /"(?:cost|costUsd|cost_usd|costSource|cost_source|pricing|model_calls|modelCalls|generation_cost|total_cost)"\s*:/u
const billed = {
  promptTokens: 23,
  completionTokens: 5,
  totalTokens: 28,
  cost: 12.345678,
  pricing: { inputPerMillion: 17 },
}
const billedProvider = () =>
  new ScriptedProvider([{ text: "billed answer", usage: billed }], {
    getResponseMetadata: async () => ({ generation_cost: 7.654321 }),
  })

describe("admin model call history", () => {
  for (const mount of ["", "/v1"]) {
    it.effect(`authenticates before thread lookup at ${mount}/admin`, () =>
      Effect.gen(function* () {
        const reads: string[] = []
        const { id, handle } = yield* open({ prefix: mount }).pipe(
          Effect.provideService(CurrentTransformer, (statement) => {
            reads.push(statement.compile()[0])
            return Effect.succeed(statement)
          }),
        )
        const { owner, admin } = yield* keyPair
        const sql = yield* SqlClient
        yield* sql`UPDATE threads SET owner='key:alice' WHERE id=${id}`
        yield* sql`INSERT INTO threads(id,agent_id,arguments,created_at,purged_at) VALUES ('purged','assistant','{}',1,2)`
        yield* sql`INSERT INTO threads(id,agent_id,arguments,created_at,deleting_at) VALUES ('deleting','assistant','{}',1,2)`
        const rawGet = (url: string, key?: string) =>
          Effect.promise(() => {
            const request = new Request("http://test/placeholder", key ? { headers: bearer(key) } : {})
            const field = (name: string | symbol) => {
              const value: unknown = Reflect.get(request, name, request)
              return typeof value === "function" ? value.bind(request) : value
            }
            return handle(new Proxy(request, { get: (_, name) => (name === "url" ? url : field(name)) }))
          })
        const get = (thread: string, key?: string) =>
          rawGet(`http://test${mount}/admin/threads/${thread}/model-calls`, key)
        reads.length = 0
        expect(yield* responseBody(yield* get(id), 401)).toMatchObject({ error: { code: "unauthenticated" } })
        const denied = yield* responseBody(yield* get(id, owner), 403)
        expect(denied).toMatchObject({ error: { code: "forbidden" } })
        expect(yield* responseBody(yield* get("missing", owner), 403)).toEqual(denied)
        expect(reads.join("\n")).not.toMatch(/\b(?:threads|model_calls)\b/iu)
        for (const absent of ["deleting", "purged", "missing"]) {
          expect(yield* responseBody(yield* get(absent, admin), 404)).toMatchObject({
            error: { code: "thread_not_found" },
          })
        }
        for (const malformed of ["a%2Fb", "%ZZ", ".."]) {
          expect(yield* responseBody(yield* get(malformed, admin), 400)).toMatchObject({
            error: { code: "invalid_path" },
          })
        }
        expect(yield* responseBody(yield* get(id, admin), 200)).toEqual({ calls: [] })
        expect(reads.join("\n")).toMatch(/\bthreads\b/iu)
      }).pipe(Effect.provide(appLayer())),
    )

    it.effect(`returns ordered redacted records with usage and pricing at ${mount}/admin`, () =>
      Effect.gen(function* () {
        const { id, handle } = yield* open({ prefix: mount })
        const { admin } = yield* keyPair
        const calls = yield* ModelCallStore
        const secret = "admin-test-secret"
        const secrets = new Set([secret])
        for (const key of ["b", "a", "z"]) {
          yield* calls.recordAttempt({
            id: key,
            threadId: id,
            flowId: "flow",
            step: 1,
            attempt: 1,
            providerName: "backend",
            modelDefinition: "small",
            modelId: "native",
          })
        }
        yield* calls.settleAttempt("a", { status: "error", error: { message: `failed ${secret}` }, secrets })
        yield* calls.settleAttempt("b", {
          status: "succeeded",
          costUsd: billed.cost,
          costSource: "provider_cost",
          pricing: billed.pricing,
          promptTokens: 23,
          completionTokens: 5,
          totalTokens: 28,
          providerToolsCount: 1,
          providerTools: [{ name: "search", id: "tool", status: "completed", result: { output: secret } }],
          secrets,
        })
        yield* calls.updateMetadata("b", { metadata: { detail: secret }, secrets })
        yield* (yield* SqlClient)`UPDATE model_calls SET created_at=CASE WHEN id='z' THEN 1 ELSE 2 END`
        const response = yield* Effect.promise(() =>
          handle(new Request(`http://test${mount}/admin/threads/${id}/model-calls`, { headers: bearer(admin) })),
        )
        const payload = yield* responseBody(response, 200)
        expect(payload).toMatchObject({
          calls: [
            { id: "z", status: "running" },
            { id: "a", status: "error", error: { message: "failed [redacted]" } },
            {
              id: "b",
              providerName: "backend",
              modelId: "native",
              status: "succeeded",
              costUsd: billed.cost,
              costSource: "provider_cost",
              pricing: billed.pricing,
              promptTokens: 23,
              completionTokens: 5,
              totalTokens: 28,
              metadata: { detail: "[redacted]" },
              providerTools: [{ name: "search", result: { output: "[redacted]" } }],
            },
          ],
        })
        expect(JSON.stringify(payload)).not.toContain(secret)
      }).pipe(Effect.provide(appLayer())),
    )
  }

  it.effect("keeps actual bills out of ThreadState while exposing the trusted static model", () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* sendMessage(id, "go")
      const state = yield* stateAtRest(id)
      const messages = yield* Effect.promise(() => state.getMessages())
      expect(messages.messages).toContainEqual(expect.objectContaining({ content: "billed answer" }))
      expect(JSON.stringify(messages)).not.toMatch(privateFields)
      expect(yield* Effect.promise(() => state.loadModel("scripted"))).toMatchObject({ inputPrice: 42 })
      expect(yield* (yield* ModelCallStore).listByThread(id)).toMatchObject([{ costUsd: billed.cost }])
    }).pipe(Effect.provide(makeLayer({ provider: billedProvider(), model: { inputPrice: 42 } }))),
  )

  streamTest(
    "keeps bills out of client list, detail, messages and raw WebSocket frames",
    Effect.gen(function* () {
      const s = yield* liveServer({ provider: billedProvider() })
      const socket = yield* s.subscribe()
      yield* s.post()
      const frames = []
      while (true) {
        const frame = yield* nextFrame(socket, "billed turn")
        frames.push(frame)
        if (frame.type === "thread_status" && z.object({ state: z.string() }).parse(frame.status).state === "idle") {
          break
        }
      }
      expect(JSON.stringify(frames)).toContain("billed answer")
      expect(JSON.stringify(frames)).not.toMatch(privateFields)
      for (const suffix of ["threads", "threads/mine", "threads/mine/messages"]) {
        const response = yield* s.request(`${prefix}/${suffix}`, { headers: bearer(s.key) })
        expect(response.status).toBe(200)
        const body = JSON.stringify(yield* json(response))
        expect(body).toContain(suffix.endsWith("/messages") ? "billed answer" : "mine")
        expect(body).not.toMatch(privateFields)
      }
      expect(yield* s.sql`SELECT cost_usd FROM model_calls WHERE thread_id='mine'`).toEqual([{ cost_usd: billed.cost }])
    }),
  )
})

const upstream = Effect.fn(function* () {
  const posts: unknown[] = []
  const metadata: string[] = []
  const listener = yield* Layer.build(
    HttpServerLive({ host: "127.0.0.1", port: 0, gracefulShutdownTimeout: "100 millis" }),
  )
  const app = Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    if (req.method === "GET") {
      metadata.push(req.url)
      return HttpServerResponse.jsonUnsafe({ total_cost: 0.125, source: "receipt" })
    }
    const body = yield* req.json
    posts.push(body)
    if (z.object({ model: z.string() }).parse(body).model === "claude-primary") {
      return HttpServerResponse.jsonUnsafe({ error: { message: "primary unavailable" } }, { status: 500 })
    }
    return HttpServerResponse.jsonUnsafe({
      id: "successful-generation",
      type: "message",
      role: "assistant",
      content: [
        { type: "server_tool_use", id: "search-1", name: "web_search", input: { query: "runtime" } },
        { type: "web_search_tool_result", tool_use_id: "search-1", content: [] },
        { type: "text", text: "searched" },
      ],
      stop_reason: "end_turn",
      usage: { input_tokens: 7, output_tokens: 3 },
    })
  })
  yield* HttpServer.serveEffect(app).pipe(Effect.provideContext(listener))
  const { address } = Context.get(listener, HttpServer.HttpServer)
  expect.assert("port" in address)
  return { posts, metadata, url: `http://127.0.0.1:${address.port}` }
})
streamTest(
  "serves a failed HTTP primary and nonstreaming Anthropic web search with an asynchronous receipt",
  Effect.gen(function* () {
    const files = yield* setupWithPrefix("spindle-model-call-server-")
    const backend = yield* upstream()
    const fs = yield* FileSystem.FileSystem
    const root = files.at("project")
    yield* fs.symlink(conformanceModules, files.at("node_modules"))
    for (const dir of ["agents", "models", "prompts"]) {
      yield* fs.makeDirectory(`${root}/agents/${dir}`, { recursive: true })
    }
    yield* fs.writeFileString(
      `${root}/agents/agents/assistant.ts`,
      'export default { name:"assistant", sideA:{prompt:"assistant"}, sideB:{human:true} }',
    )
    yield* fs.writeFileString(
      `${root}/agents/prompts/assistant.ts`,
      'export default { name:"assistant", prompt:"Answer.", toolDescription:"Answer", model:"primary" }',
    )
    yield* fs.writeFileString(
      `${root}/agents/models/primary.ts`,
      `import { anthropic } from "spindle-runtime"
    export default { name: "primary", model:"claude-primary", provider:anthropic, fallbacks:["backup"] }`,
    )
    yield* fs.writeFileString(
      `${root}/agents/models/backup.ts`,
      `import { anthropic } from "spindle-runtime"
    const provider = config => ({ ...anthropic(config), getResponseMetadata: async (summary, signal) => {
      const r = await fetch(${JSON.stringify(backend.url)} + "/receipt", { signal }); return r.json()
    } })
    Object.assign(provider, { configSlots: anthropic.configSlots })
    export default { name:"backup", model:"claude-backup", provider, providerTools:["web_search"], capabilities:{supportsStreaming:false} }`,
    )
    const cli = yield* spindle(files.gate, ["serve", "--db", files.db, "--port", "0", "--prefix", "/v1", root], {
      env: { ANTHROPIC_API_KEY: "local-test-api-key", ANTHROPIC_BASE_URL: backend.url },
    })
    const server = yield* servingOrExited(cli)
    expect.assert(server.kind === "listening", cli.err.join("\n"))
    const keys = yield* keyPair.pipe(Effect.provide(SqliteLive({ filename: files.db })))
    const request = (path: string, init: RequestInit) =>
      Effect.promise((signal) => fetch(`${server.url}/v1/${path}`, { ...init, signal }))
    const post = (path: string, body: unknown) => request(path, writeBody("POST", body, bearer(keys.owner)))
    const { threadId } = z
      .object({ threadId: z.string() })
      .parse(yield* responseBody(yield* post("threads", { agent_id: "assistant" }), 200))
    const path = `threads/${threadId}`
    const peer = yield* openStream(Number(new URL(server.url).port), `/v1/${path}/stream`, keys.owner)
    expect(yield* nextFrame(peer, "initial status")).toMatchObject({ type: "thread_status" })
    yield* receipt(yield* post(`${path}/messages`, { role: "user", content: "search" }))
    let state = "running"
    while (state === "running") {
      const frame = yield* nextFrame(peer, "turn settlement")
      if (frame.type === "thread_status") {
        state = z.object({ state: z.string() }).parse(frame.status).state
      }
    }
    expect(backend.posts).toMatchObject([
      { model: "claude-primary" },
      { model: "claude-primary" },
      { model: "claude-primary" },
      { model: "claude-backup", tools: [{ name: "web_search", type: "web_search_20250305" }] },
    ])
    expect(state).toBe("idle")
    expect(backend.posts.at(-1)).not.toHaveProperty("stream", true)
    const adminPath = `admin/${path}/model-calls`
    const readCalls = Effect.flatMap(request(adminPath, { headers: bearer(keys.admin) }), (r) => responseBody(r, 200))
    // The receipt is asynchronous: the run settles before getResponseMetadata answers and its row is updated.
    yield* until(
      "the backup call's receipt",
      Effect.map(readCalls, (body) => JSON.stringify(body).includes('"source":"receipt"')),
    )
    expect(backend.metadata).toEqual(["/receipt"])
    const calls = yield* readCalls
    const error = { modelId: "claude-primary", status: "error", error: { statusCode: 500 } }
    expect(calls).toMatchObject({
      calls: [
        error,
        error,
        error,
        {
          modelId: "claude-backup",
          status: "succeeded",
          costUsd: 0.125,
          costSource: "metadata",
          metadata: { source: "receipt" },
          providerTools: [{ id: "search-1", name: "web_search", status: "completed" }],
        },
      ],
    })
    expect(yield* responseBody(yield* request(adminPath, { headers: bearer(keys.owner) }), 403)).toMatchObject({
      error: { code: "forbidden" },
    })
    const messages = JSON.stringify(
      yield* responseBody(yield* request(`${path}/messages`, { headers: bearer(keys.owner) }), 200),
    )
    expect(messages).toContain("searched")
    expect(messages).not.toMatch(privateFields)
    yield* peer.write(frame(8, String.fromCodePoint(3, 232)))
    yield* shutdown(cli, files.db)
  }),
)
