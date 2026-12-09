import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { PlatformLive } from "#platform"
import { Registry } from "#runtime/registry/Registry.ts"
import { validate } from "#runtime/registry/validate.ts"
import { appLayer, body, credential, invalid, json, missing, open, unauthorized } from "#runtime/test/server/app.ts"

describe("endpoint definitions", () => {
  const root = decodeURIComponent(new URL("../../../conformance/fixtures/endpoint-conflicts", import.meta.url).pathname)
  for (const [title, key] of [
    ["dynamic names", "GET /[]"],
    ["directory indexes", "GET /foo"],
    ["local and packed endpoints", "GET /packed/[]"],
    ["reserved runtime routes", "GET /variables/[]"],
  ] as const) {
    it.effect(`rejects a duplicate route key for ${title}`, () =>
      Effect.gen(function* () {
        const { issues } = yield* validate.pipe(Effect.provide(Registry.layer(root)))
        expect(issues.filter((i) => i.message.includes(key))).toStrictEqual([
          expect.objectContaining({ code: "endpoint_route_conflict", severity: "error" }),
        ])
      }).pipe(Effect.provide(PlatformLive)),
    )
  }
})

describe("thread routing", () => {
  for (const [title, path, label, params] of [
    ["static precedence", "pick/fixed", "static", {}],
    ["dynamic precedence", "pick/some%20name", "dynamic", { name: "some name" }],
    ["one decoding pass", "pick/%252F", "dynamic", { name: "%2F" }],
    ["multi-segment capture", "pick/a/b", "catch", { "*": "a/b" }],
    ["empty catch-all capture", "pick", "catch", { "*": "" }],
    ["root index", "", "root", {}],
    ["nested index with trailing slash", "docs/v1/", "nested", {}],
    ["literal parent segment", "other/../pick/fixed", "static", {}],
    ["encoded parent segment", "other/%2e%2e/pick/fixed", "static", {}],
    ["WHATWG backslash", "pick\\fixed", "static", {}],
    ["catch-all beside the runtime route", "variables/a/b", "variables", { "*": "a/b" }],
  ] as const) {
    it.effect(`routes ${title}`, () =>
      Effect.gen(function* () {
        const app = yield* open({ prefix: "/api" })
        const response = yield* app.call(path)
        expect([response.status, yield* json(response)]).toStrictEqual([
          200,
          { label, params, method: "GET", thread: app.id },
        ])
      }).pipe(Effect.provide(appLayer())),
    )
  }
})

describe("reserved runtime routes", () => {
  it.effect("the runtime's exact variables route wins over a public package catch-all", () =>
    Effect.gen(function* () {
      const app = yield* open()
      const r = yield* app.call("variables/one")
      expect([401, 404]).toContain(r.status)
      expect(yield* json(r)).toStrictEqual(r.status === 401 ? unauthorized : missing)
      const sibling = yield* app.call("variables/one/two")
      expect([sibling.status, yield* json(sibling)]).toStrictEqual([
        200,
        { label: "variables", thread: app.id, params: { "*": "one/two" }, method: "GET" },
      ])
    }).pipe(Effect.provide(appLayer())),
  )
})

// M4-3b fix round 1, F5: package static leaves sit inside the reserved pattern for GET and POST, beside public
// catch-alls for both methods. The reservation takes its exact paths, and every adjacent path still runs package code.
describe("reserved runtime routes before package specificity", () => {
  it.effect(
    "the reservation wins GET and POST over an overlapping static leaf, and adjacent paths reach the package",
    () =>
      Effect.gen(function* () {
        const app = yield* open()
        const { headers } = yield* credential
        for (const method of ["GET", "POST"] as const) {
          for (const [given, status, error] of [
            [{}, 401, unauthorized],
            [headers, 404, missing],
          ] as const) {
            const r = yield* app.call("variables/fixed", { method, headers: given })
            expect([method, r.status, yield* json(r)]).toStrictEqual([method, status, error])
          }
          for (const [path, rest] of [
            ["variables", ""],
            ["variables/fixed/more", "fixed/more"],
          ] as const) {
            const r = yield* app.call(path, { method, headers })
            expect([r.status, yield* json(r)]).toStrictEqual([
              200,
              { label: "variables", thread: app.id, params: { "*": rest }, method },
            ])
          }
        }
      }).pipe(Effect.provide(appLayer())),
  )
})

describe("thread request paths", () => {
  for (const [form, path] of [
    ["encoded slash", "pick/a%2Fb"],
    ["encoded backslash", "pick/a%5Cb"],
    ["invalid UTF-8", "pick/%FF"],
    ["incomplete escape", "pick/%"],
    ["interior empty segment", "pick//fixed"],
  ] as const) {
    it.effect(`rejects an invalid path before routing for ${form}`, () =>
      Effect.gen(function* () {
        const app = yield* open()
        const r = yield* app.call(path)
        expect([r.status, yield* json(r)]).toStrictEqual([400, invalid])
      }).pipe(Effect.provide(appLayer())),
    )
  }

  it.effect("matches every case-insensitive method suffix and defaults an unsuffixed file to GET", () =>
    Effect.gen(function* () {
      const app = yield* open()
      for (const [path, method, label] of [
        ["", "GET", "root"],
        ["methods/read", "GET", "read"],
        ["methods/write", "POST", "write"],
        ["methods/replace", "PUT", "replace"],
        ["methods/edit", "PATCH", "edit"],
        ["methods/remove", "DELETE", "remove"],
      ] as const) {
        const r = yield* app.call(path, { method })
        expect([r.status, yield* json(r)]).toStrictEqual([200, { thread: app.id, label, method, params: {} }])
      }
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("returns the specified status and error envelope for missing id, route, method and thread", () =>
    Effect.gen(function* () {
      const app = yield* open()
      for (const [path, method, status, error] of [
        ["/public", "GET", 400, invalid],
        // Client API section 8: the thread read is an authenticated runtime route, and no route takes PUT there.
        [app.id, "GET", 401, unauthorized],
        [app.id, "PUT", 404, missing],
        [`${app.id}/absent`, "GET", 404, missing],
        [`${app.id}/private`, "DELETE", 404, missing],
        [`${app.id}/replies/packed/text`, "GET", 404, missing],
        ["absent/public", "GET", 404, body("thread_not_found", "Thread not found.")],
      ] as const) {
        const r = yield* app.send(path, { method })
        expect([r.status, yield* json(r)], path).toStrictEqual([status, error])
      }
    }).pipe(Effect.provide(appLayer())),
  )
})
