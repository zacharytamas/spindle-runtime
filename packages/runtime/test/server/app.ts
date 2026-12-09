import type { ThreadUser } from "@standardagents/spec"
import { Effect, Layer, Logger } from "effect"
import type { Scope } from "effect"
import { HttpEffect } from "effect/http"
import type { HttpServerRequest, HttpServerResponse } from "effect/http"
import { SqlClient } from "effect/sql/SqlClient"
import { PlatformLive } from "#platform"
import { layer } from "#runtime/execution/ThreadSupervisor.ts"
import type { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import type { Thread } from "#runtime/store/model.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

export const endpointFixture = decodeURIComponent(
  new URL("../../../conformance/fixtures/endpoints", import.meta.url).pathname,
)
type Services = Registry | ThreadSupervisor | Stores | SqlClient
export interface Options {
  readonly prefix?: string
  readonly maxBody?: number
  readonly endpointTimeoutMs?: number
  readonly policy?: (caller: ThreadUser, thread: Pick<Thread, "id" | "owner">) => boolean
}

export const appLayer = (logs: string[] = [], project: string | ReturnType<typeof Registry.layer> = endpointFixture) =>
  layer({}, { scanScope: "database" }).pipe(
    Layer.provideMerge(Layer.merge(inMemory, typeof project === "string" ? Registry.layer(project) : project)),
    Layer.provideMerge(PlatformLive),
    Layer.provideMerge(Logger.layer([Logger.make((entry) => logs.push(Logger.formatSimple.log(entry)))])),
  )

type Requirements = Services | HttpServerRequest.HttpServerRequest | Scope.Scope
type App = Effect.Effect<HttpServerResponse.HttpServerResponse, never, Requirements>

export const open = Effect.fn(function* (options: Options = {}, agentId = "assistant") {
  const { id } = yield* ThreadStore.use((store) => store.createThread({ agentId }))
  const { requestApp }: { requestApp: (options: Options) => App } = yield* Effect.promise(
    () => import("#runtime/server/request.ts"),
  )
  const handle = HttpEffect.toWebHandlerWith<Services, Requirements>(yield* Effect.context<Services>())(
    requestApp(options),
  )
  const base = `http://test${options.prefix ?? ""}/threads/`
  const send = (path: string, init?: RequestInit) => Effect.promise(() => handle(new Request(base + path, init)))
  // new Request resolves dot segments, which Node's request line keeps, so this one reports the target as written.
  const raw = (path: string, init?: RequestInit) =>
    Effect.promise(() => {
      const url = `${base}${id}/${path}`
      const request = new Request(url, init)
      const field = (key: string | symbol) => {
        const value: unknown = Reflect.get(request, key, request)
        return typeof value === "function" ? value.bind(request) : value
      }
      return handle(new Proxy(request, { get: (_, key) => (key === "url" ? url : field(key)) }))
    })
  return { id, handle, send, raw, call: (path: string, init?: RequestInit) => send(`${id}/${path}`, init) }
})

export const credential = Effect.gen(function* () {
  const key = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("")
  const bytes = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)))
  const hash = [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("")
  // An admin key, since these threads have no owner (Client API decision 2). The scope tests set their own.
  yield* SqlClient.use(
    (sql) => sql`INSERT INTO api_keys(name, hash, created_at, scope) VALUES ('operator', ${hash}, 1, 'admin')`,
  )
  return { key, headers: { authorization: `Bearer ${key}` } }
})

export const json = (response: Response) => Effect.promise(() => response.json())
export const text = (response: Response) => Effect.promise(() => response.text())
export const body = (code: string, message: string) => ({ error: { code, message } })
export const invalid = body("invalid_path", "Invalid thread path.")
export const missing = body("route_not_found", "Route not found.")
export const unauthorized = body("unauthenticated", "Authentication required.")
export const failed = body("endpoint_failed", "Endpoint failed.")
export const anonymous = { caller: null, threadAccess: false }
export const identified = { caller: { id: "key:operator", username: "operator", role: "api" }, threadAccess: true }
