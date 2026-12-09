import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { PlatformLive } from "#platform"
import { Registry } from "#runtime/registry/Registry.ts"
import { validate } from "#runtime/registry/validate.ts"
import { appLayer, json, missing, open } from "#runtime/test/server/app.ts"

const sample = decodeURIComponent(new URL("../../../conformance/fixtures/client-api", import.meta.url).pathname)
const conflicts = decodeURIComponent(
  new URL("../../../conformance/fixtures/endpoint-conflicts", import.meta.url).pathname,
)

describe("client route reservations", () => {
  it.effect("stop/x and stream/x validate, load, and serve their package handlers", () =>
    Effect.gen(function* () {
      expect((yield* validate).issues).toEqual([])
      const app = yield* open({ prefix: "/service" }, "sample/labeled")
      for (const [path, result] of [
        ["stop/x", "stop child"],
        ["stream/x", "stream child"],
      ] as const) {
        const r = yield* app.call(path)
        expect([r.status, yield* json(r)]).toEqual([200, result])
      }
    }).pipe(Effect.provide(appLayer([], sample))),
  )

  it.effect("messages, messages/x, fs, fs/x, stop, and stream each produce a package definition error", () =>
    Effect.gen(function* () {
      const { issues } = yield* validate
      const paths = issues.filter((issue) => issue.severity === "error").map((issue) => issue.path)
      for (const path of ["messages", "messages/x", "fs", "fs/x", "stop", "stream"]) {
        expect.soft(paths).toContain(`threadEndpoints.${path}.put`)
      }
    }).pipe(Effect.provide(Registry.layer(conflicts).pipe(Layer.provide(PlatformLive)))),
  )

  it.effect("a package catch-all serves adjacent paths and yields 404 on unimplemented reserved methods", () =>
    Effect.gen(function* () {
      const app = yield* open({}, "sample/labeled")
      for (const method of ["POST", "PUT"]) {
        const r = yield* app.call("ordinary/path", { method })
        expect([r.status, yield* json(r)]).toEqual([200, "catch-all"])
      }
      for (const [method, path] of [
        ["POST", "fs/a"],
        ["PUT", "fs"],
        ["PUT", "fs/a/b"],
        ["PUT", "messages"],
        ["PUT", "messages/a/b"],
        ["PUT", "stop"],
        ["PUT", "stream"],
      ] as const) {
        const r = yield* app.call(path, { method })
        expect.soft([r.status, yield* json(r)], `${method} ${path}`).toEqual([404, missing])
      }
    }).pipe(Effect.provide(appLayer([], sample))),
  )
})
